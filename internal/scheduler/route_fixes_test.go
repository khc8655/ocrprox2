package scheduler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestRateLimitHintShortensPerSecondLimits(t *testing.T) {
	s := NewScheduler(&mockConfigSource{config: &types.ProxyConfig{}}, nil, true)
	route := &types.AgentModelRoute{}
	cand := &CandidateKey{Provider: &types.ProviderConfig{ID: "p"}, KeyTag: "p:k"}
	for _, tc := range []struct {
		retryAfter, body string
		want             time.Duration
	}{
		{"", `{"error":{"code":11202,"message":"requests per second limit exceeded"}}`, perSecondCooldown},
		{"", `{"error":{"message":"QPS limit reached"}}`, perSecondCooldown},
		{"", `{"error":{"message":"每秒请求数超限"}}`, perSecondCooldown},
		{"", `{"error":{"message":"rate limit exceeded"}}`, time.Minute},
		{"120", `{"error":{"message":"requests per second limit exceeded"}}`, 2 * time.Minute},
	} {
		got := s.rateLimitCooldown(route, "m", cand, rateLimitHint(tc.retryAfter, tc.body), time.Minute)
		if got != tc.want {
			t.Errorf("hint(%q, %q): cooldown %v, want %v", tc.retryAfter, tc.body, got, tc.want)
		}
	}
}

const unboundKeyError = `{"error":{"message":"ResourcePoolNoMatchingBinding","type":"failed_precondition_error","code":"9"}}`

// p1's two keys both answer the same 400; p2 answers normally.
func alikeUpstream(t *testing.T, hits map[string]*atomic.Int32) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		for k, c := range hits {
			if strings.Contains(auth, k) {
				c.Add(1)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(auth, "p1-") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(unboundKeyError))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/embeddings") {
			_, _ = w.Write([]byte(`{"data":[{"embedding":[0.1]}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"id":"c","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`))
	}))
}

func alikeConfig(base, route string, withP2 bool) *types.ProxyConfig {
	providers := map[string]*types.ProviderConfig{
		"p1": {ID: "p1", BaseURL: base, Enabled: true, APIKeys: []*types.KeyEntry{
			{ID: "a", Label: "a", Key: "p1-a", Enabled: true}, {ID: "b", Label: "b", Key: "p1-b", Enabled: true}}},
	}
	cands := []*types.RouteCandidate{
		{Provider: "p1", KeyLabel: "a", TargetModel: "m1", Enabled: true},
		{Provider: "p1", KeyLabel: "b", TargetModel: "m1", Enabled: true},
	}
	if withP2 {
		providers["p2"] = &types.ProviderConfig{ID: "p2", BaseURL: base, Enabled: true, APIKeys: []*types.KeyEntry{{ID: "c", Label: "c", Key: "p2-c", Enabled: true}}}
		cands = append(cands, &types.RouteCandidate{Provider: "p2", KeyLabel: "c", TargetModel: "m2", Enabled: true})
	}
	return &types.ProxyConfig{Providers: providers, AgentModels: map[string]*types.AgentModelRoute{
		route: {Enabled: true, RoutingStrategy: "ordered", Candidates: cands}}}
}

func TestAlikeClientErrorsMoveToAnotherProvider(t *testing.T) {
	for _, path := range []string{"dispatch", "endpoint"} {
		for _, withP2 := range []bool{true, false} {
			hits := map[string]*atomic.Int32{"p1-a": {}, "p1-b": {}, "p2-c": {}}
			up := alikeUpstream(t, hits)
			route := "chat"
			if path == "endpoint" {
				route = "embedding"
			}
			sched := NewScheduler(&mockConfigSource{config: alikeConfig(up.URL, route, withP2)}, nil, true)
			rec := httptest.NewRecorder()
			var err error
			if path == "dispatch" {
				req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
				err = sched.Dispatch(context.Background(), "/v1/chat/completions", []byte(`{"model":"chat","messages":[{"role":"user","content":"hi"}]}`), "chat", false, rec, req)
			} else {
				req := httptest.NewRequest(http.MethodPost, "/v1/embeddings", nil)
				err = sched.ExecuteEndpoint(context.Background(), EndpointRequestSpec{Endpoint: "/v1/embeddings", Category: "embedding", ReqModel: "embedding",
					TraceMode: "kb", RawBody: []byte(`{"model":"embedding","input":"x"}`)}, rec, req)
			}
			up.Close()
			if withP2 {
				if err != nil || rec.Code != http.StatusOK || hits["p2-c"].Load() != 1 {
					t.Fatalf("%s: want failover to p2 after p1's alike 400s, got %d err=%v p2=%d body=%s", path, rec.Code, err, hits["p2-c"].Load(), rec.Body.String())
				}
			} else if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "ResourcePoolNoMatchingBinding") {
				t.Fatalf("%s: single provider must still return the alike 400, got %d %s", path, rec.Code, rec.Body.String())
			}
			if hits["p1-a"].Load() != 1 || hits["p1-b"].Load() != 1 {
				t.Fatalf("%s: each p1 key asked once, got a=%d b=%d", path, hits["p1-a"].Load(), hits["p1-b"].Load())
			}
		}
	}
}

// An address that refuses connections costs one attempt, not one per key.
func TestUnreachableProviderIsSkippedWhole(t *testing.T) {
	for _, path := range []string{"dispatch", "endpoint"} {
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"}}],"data":[{"embedding":[0]}]}`))
		}))
		down := httptest.NewServer(http.NotFoundHandler())
		down.Close()

		route := "chat"
		if path == "endpoint" {
			route = "embedding"
		}
		cfg := alikeConfig(up.URL, route, true)
		cfg.Providers["p1"].BaseURL = down.URL
		sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
		rec := httptest.NewRecorder()
		var err error
		if path == "dispatch" {
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
			err = sched.Dispatch(context.Background(), "/v1/chat/completions", []byte(`{"model":"chat","messages":[{"role":"user","content":"hi"}]}`), "chat", false, rec, req)
		} else {
			req := httptest.NewRequest(http.MethodPost, "/v1/embeddings", nil)
			err = sched.ExecuteEndpoint(context.Background(), EndpointRequestSpec{Endpoint: "/v1/embeddings", Category: "embedding", ReqModel: "embedding",
				TraceMode: "kb", RawBody: []byte(`{"model":"embedding","input":"x"}`)}, rec, req)
		}
		up.Close()
		if err != nil || rec.Code != http.StatusOK {
			t.Fatalf("%s: want the second provider to answer, got %d err=%v body=%s", path, rec.Code, err, rec.Body.String())
		}
		// Key b was never dialled, yet it cools with a, so the next request
		// goes straight to p2.
		for _, key := range []string{"a", "b"} {
			if !sched.cooldowns.IsCooledDown("p1", "m1", key) {
				t.Fatalf("%s: key %s of the unreachable provider is not cooling", path, key)
			}
		}
	}
}
