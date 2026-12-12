package scheduler

import (
	"github.com/khc8655/llmproxy2/internal/filelock"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestBanWriteLeavesOtherLanesReadable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bans.json")
	cm := NewCooldownManager(path)
	unlock, held := filelock.Lock(path+".lock", time.Second)
	if !held {
		t.Skip("no file lock")
	}
	done := make(chan struct{})
	go func() { defer close(done); cm.ApplyCooldown("p", "m", "zz_key", 410, 0, 0, 0, 0) }()
	read := make(chan bool, 1)
	go func() {
		for !cm.IsCooledDown("p", "m", "zz_key") {
			time.Sleep(time.Millisecond)
		}
		read <- cm.IsCooledDown("p", "m", "zz_other")
	}()
	select {
	case blocked := <-read:
		if blocked {
			t.Error("unrelated lane unavailable")
		}
	case <-time.After(time.Second):
		t.Error("file lock blocked readers")
	}
	unlock()
	<-done
	if !NewCooldownManager(path).IsCooledDown("p", "m", "zz_key") {
		t.Error("permanent ban lost")
	}
}

func TestLargeResponseCompletion(t *testing.T) {
	for _, n := range []int{256 << 10, MaxPeekBufferBytes + 1} {
		tracker := NewStreamUsageTracker(time.Now(), 1)
		c := streamCompletion{usage: tracker}
		raw := "event: response.completed\ndata: " + `{"type":"response.completed","response":{"output":[{"text":"` + strings.Repeat("a", n) + `"}],"usage":{"input_tokens":123,"output_tokens":456}}}` + "\n\n"
		for len(raw) > 0 {
			size := min(2003, len(raw))
			if _, err := c.Write([]byte(raw[:size])); err != nil {
				t.Fatal(err)
			}
			raw = raw[size:]
		}
		if err := c.result(io.EOF); err != nil || !c.terminal {
			t.Fatalf("completion lost %v", err)
		}
		if n < MaxPeekBufferBytes && (tracker.InTokens != 123 || tracker.OutTokens != 456) {
			t.Fatal("lost large usage")
		}
	}
}

func TestGatewayErrorPolicy(t *testing.T) {
	for code, want := range map[string]int{"rate_limit_exceeded": 429, "insufficient_quota": 429, "server_is_overloaded": 529, "context_length_exceeded": 400, "overloaded_error": 529} {
		raw := `{"error":{"code":"` + code + `","message":"test"}}`
		if got, _, _ := errInSuccessBody([]byte(raw)); got != want {
			t.Errorf("%s got %d", code, got)
		}
		f := inspectStreamEvent("response.failed", []byte(`{"response":`+raw+`}`), nil).failure
		if f == nil || f.status != want {
			t.Errorf("nested %s: %v", code, f)
		}
	}
	status, msg, _ := errInSuccessBody([]byte(`{"type":"error","code":"context_length_exceeded","message":"invalid"}`))
	if reason, _ := ClassifyFailure(status, []byte(msg), FailureKindHTTP); reason != ReasonContextTooLong {
		t.Errorf("top-level code lost: %s", reason)
	}
	cfg := orderedKeyPool("https://example.invalid", 1)
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	c := &CandidateKey{Provider: cfg.Providers["p"], TargetModel: "m"}
	for _, tc := range []struct {
		status int
		msg    string
		want   int
	}{{403, "content safety", 0}, {403, "high demand", 30}, {529, "busy", 30}, {429, "retry after", 600}, {401, "invalid key", 86400}} {
		reason, _ := ClassifyFailure(tc.status, []byte(tc.msg), FailureKindHTTP)
		hint := ""
		if tc.status == 429 {
			hint = "86400"
		}
		got := s.applyUpstreamCooldown(cfg.AgentModels["m"], "m", c, "k", tc.status, reason, hint, time.Minute, 30*time.Second, time.Second, 24*time.Hour)
		if got != tc.want {
			t.Errorf("%s: %s %d", tc.msg, reason, got)
		}
	}
}

func TestSyntheticSSEUpdatesAffinity(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"choices":[{"message":{"content":"answer"},"finish_reason":"stop"}]}`)
	}))
	defer server.Close()
	cfg := orderedKeyPool(server.URL, 1)
	cfg.AgentModels["m"].RoutingOptions.Affinity = "session"
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	req := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	req.Header.Set("X-Session-Id", "zz_synth")
	body := []byte(`{"model":"m","stream":true,"messages":[{"role":"user","content":"test"}]}`)
	rec := httptest.NewRecorder()
	if err := s.Dispatch(req.Context(), req.URL.Path, body, "m", true, rec, req); err != nil || !strings.Contains(rec.Body.String(), "data:") {
		t.Fatalf("SSE: %v %s", err, rec.Body.String())
	}
	tag, _ := s.sessionSticky.Get(routeAffinityKey("m", "session"), ExtractSessionKey(req, body), "")
	if _, ok := s.Latency().Get(tag); !ok || tag == "" {
		t.Fatalf("missing latency or affinity: %q", tag)
	}
}

func TestContextOverflowSkipsEquivalentKeys(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		io.WriteString(w, `{"error":{"code":"context_length_exceeded","message":"context length exceeded"}}`)
	}))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 3)
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	req := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	rec := httptest.NewRecorder()
	s.Dispatch(req.Context(), req.URL.Path, []byte(`{"model":"m","messages":[{"role":"user","content":"test"}]}`), "m", false, rec, req)
	if rec.Code != 400 || calls.Load() != 1 || s.Cooldowns().IsCooledDown("p", "m", "k-01") {
		t.Fatalf("status=%d calls=%d", rec.Code, calls.Load())
	}
}
