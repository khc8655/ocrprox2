package scheduler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

const passVendorError = `{"error":{"type":"rate_limit","code":"quota_exhausted","message":"Vendor: this period's free allowance is used up."}}`

// passErrorsUpstream answers key-1 with a vendor 429 and key-2 with success.
func passErrorsUpstream(t *testing.T, hitK1, hitK2 *atomic.Int32) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Authorization"), "key-1") {
			hitK1.Add(1)
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Retry-After", "7")
			w.Header().Set("X-RateLimit-Remaining-Requests", "0")
			w.Header().Set("X-Vendor-Other", "dropped")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(passVendorError))
			return
		}
		hitK2.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/embeddings") {
			_, _ = w.Write([]byte(`{"data":[{"embedding":[0.5]}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"id":"c1","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`))
	}))
}

func passErrorsConfig(base string, pass bool, route string) *types.ProxyConfig {
	return &types.ProxyConfig{
		Settings: types.RuntimeSettings{CooldownRateLimitSec: 60},
		Providers: map[string]*types.ProviderConfig{
			"p1": {
				ID: "p1", BaseURL: base, Enabled: true, PassErrors: pass,
				APIKeys: []*types.KeyEntry{
					{ID: "k1", Label: "k1", Key: "key-1", Enabled: true},
					{ID: "k2", Label: "k2", Key: "key-2", Enabled: true},
				},
			},
		},
		AgentModels: map[string]*types.AgentModelRoute{
			route: {
				Enabled:         true,
				RoutingStrategy: "round_robin",
				Candidates: []*types.RouteCandidate{
					{Provider: "p1", KeyLabel: "k1", TargetModel: "up", Enabled: true},
					{Provider: "p1", KeyLabel: "k2", TargetModel: "up", Enabled: true},
				},
			},
		},
	}
}

func assertPassedError(t *testing.T, rec *httptest.ResponseRecorder, sched *Scheduler, hitK1, hitK2 *atomic.Int32) {
	t.Helper()
	if rec.Code != http.StatusTooManyRequests || rec.Body.String() != passVendorError {
		t.Fatalf("want the vendor 429 as written, got %d %s", rec.Code, rec.Body.String())
	}
	h := rec.Header()
	if h.Get("Retry-After") != "7" || h.Get("X-RateLimit-Remaining-Requests") != "0" || h.Get("X-Vendor-Other") != "" {
		t.Fatalf("passed headers: Retry-After=%q ratelimit=%q other=%q", h.Get("Retry-After"), h.Get("X-RateLimit-Remaining-Requests"), h.Get("X-Vendor-Other"))
	}
	if hitK1.Load() != 1 || hitK2.Load() != 0 {
		t.Fatalf("want one upstream request, got k1=%d k2=%d", hitK1.Load(), hitK2.Load())
	}
	if sched.Cooldowns().IsCooledDown("p1", "up", "k1") {
		t.Fatalf("pass_errors must not cool the key down")
	}
}

func TestPassErrors_Dispatch(t *testing.T) {
	for _, pass := range []bool{true, false} {
		var hitK1, hitK2 atomic.Int32
		up := passErrorsUpstream(t, &hitK1, &hitK2)
		sched := NewScheduler(&mockConfigSource{config: passErrorsConfig(up.URL, pass, "m")}, nil, true)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
		body := []byte(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`)
		if err := sched.Dispatch(context.Background(), "/v1/chat/completions", body, "m", false, rec, req); err != nil && pass {
			t.Fatalf("dispatch: %v", err)
		}
		if pass {
			assertPassedError(t, rec, sched, &hitK1, &hitK2)
		} else if rec.Code != http.StatusOK || hitK2.Load() != 1 || !sched.Cooldowns().IsCooledDown("p1", "up", "k1") {
			t.Fatalf("default handling: want failover to k2 and k1 cooled, got %d k2=%d", rec.Code, hitK2.Load())
		}
		up.Close()
	}
}

func TestPassErrors_ExecuteEndpoint(t *testing.T) {
	for _, pass := range []bool{true, false} {
		var hitK1, hitK2 atomic.Int32
		up := passErrorsUpstream(t, &hitK1, &hitK2)
		sched := NewScheduler(&mockConfigSource{config: passErrorsConfig(up.URL, pass, "embedding")}, nil, true)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/embeddings", nil)
		err := sched.ExecuteEndpoint(context.Background(), EndpointRequestSpec{
			Endpoint: "/v1/embeddings", Category: "embedding", ReqModel: "embedding", TraceMode: "kb",
			ForceStrategy: "round_robin", RawBody: []byte(`{"model":"embedding","input":"hello"}`),
		}, rec, req)
		if err != nil && pass {
			t.Fatalf("execute: %v", err)
		}
		if pass {
			assertPassedError(t, rec, sched, &hitK1, &hitK2)
		} else if rec.Code != http.StatusOK || hitK2.Load() != 1 || !sched.Cooldowns().IsCooledDown("p1", "up", "k1") {
			t.Fatalf("default handling: want failover to k2 and k1 cooled, got %d k2=%d", rec.Code, hitK2.Load())
		}
		up.Close()
	}
}
