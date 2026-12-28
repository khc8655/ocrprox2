package scheduler

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/obs"
	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/usagecount"
)

type reportTestSink struct {
	*obs.Manager
	lite *usagecount.Counter
}

func (s *reportTestSink) RecordRequest(trace types.RequestTrace) {
	s.Manager.RecordRequest(trace)
	s.lite.RecordRequest(trace)
}

func newReportTestSink(t *testing.T, cfg *types.ProxyConfig) *reportTestSink {
	t.Helper()
	for _, p := range cfg.Providers {
		p.Origin = "vault"
		for _, k := range p.APIKeys {
			k.Origin = "vault"
		}
	}
	full, err := obs.NewManager(types.RoleFull, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = full.Close() })
	return &reportTestSink{Manager: full, lite: usagecount.New()}
}

func (s *reportTestSink) reports(t *testing.T, cfg *types.ProxyConfig) map[string]usagecount.Report {
	t.Helper()
	day := usagecount.DayStart(time.Now())
	lite, ok := s.lite.DailyUsage(day)
	if !ok {
		t.Fatal("Lite has no daily report")
	}
	return map[string]usagecount.Report{"Full": s.Manager.DailyUsage(day, cfg), "Lite": lite}
}

func assertKeyAttempts(t *testing.T, name string, report usagecount.Report, want map[string]usagecount.AttemptStat) {
	t.Helper()
	if len(report.Keys) != len(want) {
		t.Fatalf("%s has %d Keys, want %d", name, len(report.Keys), len(want))
	}
	for _, key := range report.Keys {
		if key.AttemptStat != want[key.Provider+"/"+key.Label] {
			t.Fatalf("%s key %+v, want %v", name, key, want)
		}
	}
}

func TestOCRWaitsForRPMWithTenConcurrentRequests(t *testing.T) {
	var dialed atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dialed.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"text":"ocr result","usage":{"prompt_tokens":3,"completion_tokens":2}}`)
	}))
	defer upstream.Close()

	cfg := orderedKeyPool(upstream.URL, 2)
	first := cfg.Providers["p"]
	first.RPMPerKey = 5
	first.APIKeys[0].MaxRPM = 2
	first.APIKeys[1].MaxRPM = 3
	second := &types.ProviderConfig{
		ID: "p2", BaseURL: upstream.URL, Enabled: true, RPMPerKey: 5,
		APIKeys: []*types.KeyEntry{{ID: "k", Label: "k", Key: "synthetic-03", Enabled: true}},
	}
	cfg.Providers[second.ID] = second
	cfg.AgentModels["m"].RoutingStrategy = "batch"
	cfg.AgentModels["m"].Candidates = append(cfg.AgentModels["m"].Candidates, &types.RouteCandidate{Provider: second.ID, KeyLabel: "k", Enabled: true})
	sink := newReportTestSink(t, cfg)
	sched := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
	sched.providerRPMLimiter = NewRPMLimiter(time.Second)
	sched.rpmLimiter = NewRPMLimiter(time.Second)
	// Start with every source capped. Use the same release time for both
	// provider windows and the two per-Key windows to exercise a ten-way wake.
	recent := time.Now().Add(-750 * time.Millisecond)
	for _, provider := range []*types.ProviderConfig{first, second} {
		for range provider.RPMPerKey {
			bucket := providerRPMKey(provider.ID)
			sched.providerRPMLimiter.requests[bucket] = append(sched.providerRPMLimiter.requests[bucket], recent)
		}
		for _, key := range provider.APIKeys {
			for range key.MaxRPM {
				bucket := provider.ID + ":" + key.Label
				sched.rpmLimiter.requests[bucket] = append(sched.rpmLimiter.requests[bucket], recent)
			}
		}
	}
	run := func(ctx context.Context, wait time.Duration) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/ocr", nil).WithContext(ctx)
		rec := httptest.NewRecorder()
		_ = sched.ExecuteEndpoint(ctx, EndpointRequestSpec{
			Endpoint: "/v1/ocr", Category: "ocr", ReqModel: "m", TraceMode: "kb", QueueWait: wait,
			RawBody: []byte(`{"model":"m","image_base64":"eA=="}`),
		}, rec, req)
		return rec
	}

	// A request beyond its wait budget is rejected locally and consumes no slot.
	rejected := run(context.Background(), time.Nanosecond)
	if rejected.Code != http.StatusTooManyRequests || rejected.Header().Get("Retry-After") != "1" || dialed.Load() != 0 {
		t.Fatalf("local admission: status %d, Retry-After %q, %d upstream calls",
			rejected.Code, rejected.Header().Get("Retry-After"), dialed.Load())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	start := make(chan struct{})
	var active sync.WaitGroup
	active.Add(10)
	for range 10 {
		go func() {
			defer active.Done()
			<-start
			rec := run(ctx, 2*time.Second)
			if rec.Code != http.StatusOK {
				t.Errorf("OCR request: status %d, body %s", rec.Code, rec.Body.String())
			}
		}()
	}
	close(start)
	active.Wait()
	if dialed.Load() != 10 {
		t.Fatalf("upstream calls = %d, want 10", dialed.Load())
	}
	for name, report := range sink.reports(t, cfg) {
		if report.Requests != 11 || report.Successes != 10 || report.Failed != 1 || report.InTokens != 30 || report.OutTokens != 20 {
			t.Fatalf("%s daily report = %+v", name, report)
		}
		if len(report.Providers) != 2 || report.Providers["p"] != (usagecount.AttemptStat{Successes: 5}) ||
			report.Providers["p2"] != (usagecount.AttemptStat{Successes: 5}) {
			t.Fatalf("%s provider breakdown = %+v", name, report.Providers)
		}
		assertKeyAttempts(t, name, report, map[string]usagecount.AttemptStat{
			"p/k-01": {Successes: 2}, "p/k-02": {Successes: 3}, "p2/k": {Successes: 5},
		})
	}
	var queued int
	for _, trace := range sink.RecentTraces(false) {
		if trace.Status == http.StatusOK && trace.QueuedMillis >= 100 {
			queued++
		}
	}
	if queued != 10 {
		t.Fatalf("%d successful requests recorded an RPM wait, want 10", queued)
	}
	t.Log("10 concurrent OCR calls succeeded after queueing; Full and Lite excluded the local 429 from provider and Key counts")
}

func TestStreamFailuresAndDailyReports(t *testing.T) {
	const lead = "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n"
	const partial = "data: {\"choices\":[{\"delta\":{\"content\":\"partial answer\"}}]}\n\n"
	const limit = "data: {\"error\":{\"code\":429,\"message\":\"too many requests\"}}\n\n"
	const done = "data: [DONE]\n\n"
	const hidden = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hidden fixture\"}}]}\n\n"
	const tagged = "data: {\"choices\":[{\"delta\":{\"content\":\"<think\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"ing>hidden fixture</thinking>\"},\"finish_reason\":\"stop\"}]}\n\n"
	const backup = "data: {\"choices\":[{\"delta\":{\"content\":\"backup answer\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n"
	for _, tc := range []struct {
		name, first string
		upStatus    int
		wantSwitch  bool
		cutSocket   bool
		thoughtOnly bool // forwarded as it came, so there is no switching
	}{
		{"empty", lead + done, http.StatusBadGateway, true, false, false},
		{"empty EOF", lead, http.StatusBadGateway, true, false, false},
		{"thinking only", hidden + done, http.StatusBadGateway, false, false, true},
		{"tagged thinking only", tagged + done, http.StatusBadGateway, false, false, true},
		{"thinking with blank text", hidden + "data: {\"choices\":[{\"delta\":{\"content\":\" \\n\"}}]}\n\n" + done, http.StatusBadGateway, false, false, true},
		{"empty tool placeholder", "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\"}}]}}]}\n\n" + done, http.StatusBadGateway, true, false, false},
		{"symbolic limit before content", lead + "data: " + `{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}` + "\n\n", 429, true, false, false},
		{"symbolic limit after content", partial + "data: " + `{"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded"}}}` + "\n\n", 429, false, false, false},
		{"429 before content", lead + limit, http.StatusTooManyRequests, true, false, false},
		{"upstream HTTP 429", "", http.StatusTooManyRequests, true, false, false},
		{"error finish reason", lead + "data: {\"choices\":[{\"finish_reason\":\"error\"}]}\n\n", http.StatusBadGateway, true, false, false},
		{"missing completion after content", partial, http.StatusBadGateway, false, false, false},
		{"connection cut after content", partial, http.StatusBadGateway, false, true, false},
		{"429 after content", partial + limit, http.StatusTooManyRequests, false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var primaryHits, backupHits atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				if r.Header.Get("Authorization") == "Bearer synthetic-01" {
					primaryHits.Add(1)
					if tc.cutSocket {
						w.Header().Set("Content-Length", "4096")
					}
					if tc.first == "" {
						w.WriteHeader(http.StatusTooManyRequests)
						_, _ = io.WriteString(w, `{"error":{"message":"rate limit reached"}}`)
						return
					}
					_, _ = io.WriteString(w, tc.first)
					return
				}
				backupHits.Add(1)
				_, _ = io.WriteString(w, backup)
			}))
			defer upstream.Close()
			cfg := orderedKeyPool(upstream.URL, 2)
			cfg.Providers["p"].AdapterRules = &types.AdapterRules{ThoughtTagMarker: "thinking"}
			cfg.AgentModels["m"].RoutingOptions.Affinity = "session"
			sink := newReportTestSink(t, cfg)
			sched := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
			body := []byte(`{"model":"m","stream":true,"messages":[{"role":"user","content":"test"}]}`)
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
			req.Header.Set("X-Session-Id", "zz-test")
			binding := routeAffinityKey("m", "session")
			session := ExtractSessionKey(req, body)
			sched.sessionSticky.Set(binding, session, "", "p:k-01\x00m")
			rec := httptest.NewRecorder()
			err := sched.Dispatch(req.Context(), req.URL.Path, body, "m", true, rec, req)
			var successes, failures, in, out int64
			wantKeys := map[string]usagecount.AttemptStat{"p/k-01": {Failed: 1}}
			if got := rec.Code; got != http.StatusOK {
				t.Fatalf("client status = %d, body %s", got, rec.Body.String())
			}
			if tc.wantSwitch {
				successes, in, out = 1, 5, 3
				wantKeys["p/k-02"] = usagecount.AttemptStat{Successes: 1}
				if err != nil || backupHits.Load() != 1 || !strings.Contains(rec.Body.String(), "backup answer") {
					t.Fatalf("fallback = %d, body %s, error %v", backupHits.Load(), rec.Body.String(), err)
				}
				if strings.Contains(rec.Body.String(), "hidden fixture") {
					t.Fatal("failed source's reasoning leaked into the selected answer")
				}
			} else {
				failures = 1
				forwarded := "partial answer"
				if tc.thoughtOnly {
					forwarded = "hidden fixture"
					if strings.Contains(rec.Body.String(), "upstream_error") {
						t.Fatalf("a finished reply got an error appended: %s", rec.Body.String())
					}
				}
				if err == nil || backupHits.Load() != 0 || !strings.Contains(rec.Body.String(), forwarded) {
					t.Fatalf("late failure: fallback = %d, body %s, error %v", backupHits.Load(), rec.Body.String(), err)
				}
				if tag, _ := sched.sessionSticky.Get(binding, session, ""); tag != "" {
					t.Fatalf("stale session binding %q", tag)
				}
			}
			if primaryHits.Load() != 1 {
				t.Fatalf("primary calls = %d", primaryHits.Load())
			}
			var limits int64
			if tc.upStatus == http.StatusTooManyRequests {
				limits = 1
				wantKeys["p/k-01"] = usagecount.AttemptStat{Failed: 1, RateLimited: 1}
			}
			for name, report := range sink.reports(t, cfg) {
				if report.Requests != 1 || report.Successes != successes || report.Failed != failures ||
					report.InTokens != in || report.OutTokens != out {
					t.Fatalf("%s: %+v", name, report)
				}
				if got := report.Providers["p"]; got != (usagecount.AttemptStat{Successes: successes, Failed: 1, RateLimited: limits}) {
					t.Fatalf("%s provider counts = %+v", name, got)
				}
				assertKeyAttempts(t, name, report, wantKeys)
			}
			trace := sink.RecentTraces(false)[0]
			if trace.Tries[0].Status != tc.upStatus {
				t.Fatalf("first attempt was recorded as %d, want %d", trace.Tries[0].Status, tc.upStatus)
			}
			if tc.cutSocket && trace.Tries[0].Reason != ReasonNetwork {
				t.Fatalf("connection cut was recorded as %q", trace.Tries[0].Reason)
			}
		})
	}
}

func TestPeekStreamWaitsForVisibleOutput(t *testing.T) {
	for name, body := range map[string]string{
		"Gemini thought part": "data: {\"choices\":[{\"delta\":{\"content\":\"thinking\",\"extra_content\":{\"google\":{\"thought\":true}}}}]}\n\ndata: [DONE]\n\n",
		"Anthropic": "data: {\"type\":\"content_block_start\",\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"hidden\"}}\n\n" +
			"data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"thinking\"}}\n\n" +
			"data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig\"}}\n\n" +
			"data: {\"type\":\"message_stop\"}\n\n",
		"Responses": "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"thinking\"}\n\n" +
			"data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"reasoning\",\"content\":[{\"type\":\"reasoning_text\",\"text\":\"thinking\"}]}]}}\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := PeekFirstChunk(context.Background(), strings.NewReader(body), 0, 0, nil); !errors.Is(err, ErrEmptyStream) {
				t.Fatalf("reasoning-only stream: %v", err)
			}
		})
	}
	const body = "data: {\"choices\":[{\"index\":0,\"finish_reason\":\"stop\"}]}\n\n" +
		"data: {\"choices\":[{\"index\":1,\"delta\":{\"content\":\"visible answer\"}}]}\n\n" +
		"data: [DONE]\n\n"
	peek, err := PeekFirstChunk(context.Background(), strings.NewReader(body), 0, 0, nil)
	if err != nil || !strings.Contains(string(peek.FirstChunk), "visible answer") {
		t.Fatalf("another choice can still answer after the first one stops: %v", err)
	}
}

func TestStreamCompletionAcceptsToolCalls(t *testing.T) {
	for name, body := range map[string]string{
		"Chat Completions": "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"id\":\"call-1\"}]}}]}\n\n" +
			"data: {\"choices\":[{\"finish_reason\":\"tool_calls\"}]}\n\n",
		"Anthropic Messages": "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"content_block\":{\"type\":\"tool_use\",\"id\":\"call-1\"}}\n\n" +
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
		"OpenAI Responses": "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"id\":\"call-1\"}}\n\n" +
			"data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			peek, err := PeekFirstChunk(context.Background(), strings.NewReader(body), 0, 0, nil)
			if err != nil {
				t.Fatal(err)
			}
			var completion streamCompletion
			if _, err := io.Copy(&completion, peek.CombinedBody); err != nil {
				t.Fatal(err)
			}
			if err := completion.result(io.EOF); err != nil {
				t.Fatal(err)
			}
		})
	}
}
