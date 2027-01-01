package scheduler

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

// hang keeps a request open until the gateway gives up on it. stage says how far
// the upstream gets first: no reply at all, or headers and then silence.
func hang(w http.ResponseWriter, r *http.Request, stage string) {
	if stage != "no reply" {
		if stage == "stream headers" {
			w.Header().Set("Content-Type", "text/event-stream")
		}
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
	}
	_, _ = io.Copy(io.Discard, r.Body)
	select {
	case <-r.Context().Done():
	case <-time.After(15 * time.Second):
	}
}

type limitRun struct {
	sched *Scheduler
	rec   *httptest.ResponseRecorder
	hits  atomic.Int32
	took  time.Duration
}

func runLimited(t *testing.T, keys, switchSec, totalSec int, stream bool, serve http.HandlerFunc, tune func(*types.ProxyConfig)) *limitRun {
	t.Helper()
	run := &limitRun{rec: httptest.NewRecorder()}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		run.hits.Add(1)
		serve(w, r)
	}))
	t.Cleanup(upstream.Close)
	cfg := orderedKeyPool(upstream.URL, keys)
	options := cfg.AgentModels["m"].RoutingOptions
	options.FirstByteTimeoutSec, options.TotalTimeoutSec = switchSec, totalSec
	if tune != nil {
		tune(cfg)
	}
	run.sched = NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	body := []byte(`{"model":"m","messages":[]}`)
	if stream {
		body = []byte(`{"model":"m","stream":true,"messages":[]}`)
	}
	start := time.Now()
	_ = run.sched.Dispatch(context.Background(), "/v1/chat/completions", body, "m", stream, run.rec, nil)
	run.took = time.Since(start)
	return run
}

func (run *limitRun) rested(key string) bool {
	return run.sched.Cooldowns().RemainingFor("p", "m", key) > 0
}

func (run *limitRun) wantTimeout(t *testing.T, seconds time.Duration, hits int32) {
	t.Helper()
	body := run.rec.Body.String()
	if run.rec.Code != http.StatusGatewayTimeout || !strings.Contains(body, "total time limit") {
		t.Fatalf("status %d, body %s", run.rec.Code, body)
	}
	if run.took < seconds || run.took > seconds+700*time.Millisecond {
		t.Fatalf("took %s, limit %s", run.took, seconds)
	}
	if run.hits.Load() != hits {
		t.Fatalf("upstream asked %d times, want %d", run.hits.Load(), hits)
	}
}

// The limit holds wherever the upstream goes quiet, including on the last source,
// which the switch wait does not cut. An attempt cut before it had the switch wait
// leaves its key alone.
func TestTotalLimitCutsEveryKindOfWait(t *testing.T) {
	for _, tc := range []struct {
		stage  string
		stream bool
	}{{"no reply", false}, {"headers", false}, {"stream headers", true}, {"no reply", true}} {
		t.Run(tc.stage+map[bool]string{true: " streaming", false: ""}[tc.stream], func(t *testing.T) {
			t.Parallel()
			run := runLimited(t, 1, 120, 1, tc.stream, func(w http.ResponseWriter, r *http.Request) { hang(w, r, tc.stage) }, nil)
			run.wantTimeout(t, time.Second, 1)
			if run.rested("k-01") {
				t.Fatal("a key cut before its switch wait was rested")
			}
		})
	}
	t.Run("stream-only upstream for a non-streaming client", func(t *testing.T) {
		t.Parallel()
		run := runLimited(t, 1, 120, 1, false, func(w http.ResponseWriter, r *http.Request) { hang(w, r, "stream headers") },
			func(cfg *types.ProxyConfig) { cfg.Providers["p"].AdapterRules = &types.AdapterRules{StreamOnly: true} })
		run.wantTimeout(t, time.Second, 1)
	})
}

func TestTotalLimitSpansSources(t *testing.T) {
	t.Parallel()
	run := runLimited(t, 3, 2, 3, false, func(w http.ResponseWriter, r *http.Request) { hang(w, r, "no reply") }, nil)
	run.wantTimeout(t, 3*time.Second, 2)
	if !run.rested("k-01") || run.rested("k-02") || run.rested("k-03") {
		t.Fatalf("rested k-01=%v k-02=%v k-03=%v", run.rested("k-01"), run.rested("k-02"), run.rested("k-03"))
	}
}

// The last source is allowed past the switch wait; if the limit then ends it, it
// has had its full chance and rests like any other timeout.
func TestTotalLimitRestsASourceThatHadItsWait(t *testing.T) {
	t.Parallel()
	run := runLimited(t, 1, 1, 2, false, func(w http.ResponseWriter, r *http.Request) { hang(w, r, "no reply") }, nil)
	run.wantTimeout(t, 2*time.Second, 1)
	if !run.rested("k-01") {
		t.Fatal("the key was not rested")
	}
}

func TestTotalLimitLeavesAReplyThatStarted(t *testing.T) {
	t.Parallel()
	run := runLimited(t, 2, 120, 1, true, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"early\"}}]}\n\n")
		w.(http.Flusher).Flush()
		time.Sleep(1500 * time.Millisecond)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"late\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}, nil)
	body := run.rec.Body.String()
	if run.rec.Code != http.StatusOK || !strings.Contains(body, "late") || strings.Contains(body, "time limit") {
		t.Fatalf("status %d, body %s", run.rec.Code, body)
	}
}

// Time spent waiting for a free source counts.
func TestTotalLimitIncludesQueueing(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		<-release
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 1)
	cfg.Providers["p"].ModelConcurrency = map[string]int{"m": 1}
	limited := cfg.AgentModels["m"]
	limited.Candidates[0].TargetModel = "m"
	limited.RoutingStrategy = "batch"
	limited.RoutingOptions = &types.RouteOptions{TotalTimeoutSec: 1}
	holder := *limited
	holder.RoutingOptions = nil
	cfg.AgentModels["holder"] = &holder
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)

	send := func(model string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		_ = sched.Dispatch(context.Background(), "/v1/chat/completions", []byte(`{"model":"`+model+`","messages":[]}`), model, false, rec, nil)
		return rec
	}
	first := make(chan *httptest.ResponseRecorder, 1)
	go func() { first <- send("holder") }()
	for hits.Load() == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	start := time.Now()
	rec := send("m")
	took := time.Since(start)
	close(release)
	<-first
	if rec.Code != http.StatusGatewayTimeout || !strings.Contains(rec.Body.String(), "waiting for a source") || took > 1700*time.Millisecond {
		t.Fatalf("%d after %s: %s", rec.Code, took, rec.Body.String())
	}
	if hits.Load() != 1 {
		t.Fatalf("upstream asked %d times", hits.Load())
	}
}

func TestClientLeavingIsNotATotalTimeout(t *testing.T) {
	t.Parallel()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hang(w, r, "no reply") }))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 2)
	cfg.AgentModels["m"].RoutingOptions.TotalTimeoutSec = 30
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	rec := httptest.NewRecorder()
	_ = sched.Dispatch(ctx, "/v1/chat/completions", []byte(`{"model":"m","messages":[]}`), "m", false, rec, nil)
	if strings.Contains(rec.Body.String(), "time limit") || sched.Cooldowns().RemainingFor("p", "m", "k-01") > 0 {
		t.Fatalf("treated as a timeout: %d %s", rec.Code, rec.Body.String())
	}
}

// A streaming client that already has keepalive comments holds a 200, so the
// timeout arrives as an event in the stream.
func TestTotalLimitAfterKeepaliveEndsTheStream(t *testing.T) {
	t.Parallel()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hang(w, r, "no reply") }))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 1)
	cfg.AgentModels["m"].RoutingOptions.TotalTimeoutSec = 1
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	sched.keepaliveInterval = 100 * time.Millisecond
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	_ = sched.Dispatch(req.Context(), req.URL.Path, []byte(`{"model":"m","stream":true,"messages":[]}`), "m", true, rec, req)
	body := rec.Body.String()
	if rec.Code != http.StatusOK || !strings.Contains(body, ": keep-alive") || !strings.Contains(body, "total time limit") || !strings.Contains(body, `"error"`) {
		t.Fatalf("status %d, body %q", rec.Code, body)
	}
}
