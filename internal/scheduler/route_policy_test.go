package scheduler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/modelcatalog"
	"github.com/khc8655/llmproxy2/internal/types"
)

func TestRoutePolicyTurnAffinityRotatesSources(t *testing.T) {
	hits := make(chan string, 4)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct{ Model string }
		_ = json.NewDecoder(r.Body).Decode(&payload)
		hits <- payload.Model
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok"}}]}`))
	}))
	defer up.Close()
	provider := &types.ProviderConfig{
		ID: "p", Enabled: true, BaseURL: up.URL, APIType: "openai-completions",
		APIKeys: []*types.KeyEntry{
			{ID: "k1", Label: "k1", Key: "synthetic-1", Enabled: true},
			{ID: "k2", Label: "k2", Key: "synthetic-2", Enabled: true},
		},
	}
	route := &types.AgentModelRoute{
		Enabled: true, RoutingStrategy: "round_robin", RoutingOptions: &types.RouteOptions{Affinity: "turn"},
		Candidates: []*types.RouteCandidate{
			{Provider: "p", KeyLabel: "k1", TargetModel: "first", Enabled: true},
			{Provider: "p", TargetModel: "second", KeyLabel: "k1", Enabled: true},
		},
	}
	s := NewScheduler(&mockConfigSource{config: &types.ProxyConfig{
		Providers:   map[string]*types.ProviderConfig{"p": provider},
		AgentModels: map[string]*types.AgentModelRoute{"test-route": route},
	}}, nil, true)
	request := func(turn string) {
		t.Helper()
		body := `{"model":"test-route","messages":[{"role":"user","content":"test"}]}`
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
		req.Header.Set("X-Session-Id", "session")
		req.Header.Set("X-Turn-Id", turn)
		rec := httptest.NewRecorder()
		if err := s.Dispatch(req.Context(), req.URL.Path, []byte(body), "test-route", false, rec, req); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("dispatch: %d %s (%v)", rec.Code, rec.Body.String(), err)
		}
	}
	request("turn-one")
	request("turn-one")
	request("turn-two")
	request("turn-two")
	got := []string{<-hits, <-hits, <-hits, <-hits}
	if want := []string{"first", "first", "second", "second"}; !slices.Equal(got, want) {
		t.Fatalf("sources %v, want %v", got, want)
	}
}

func TestTurnIdentityIgnoresToolResults(t *testing.T) {
	first := `{"messages":[{"role":"user","content":"read it"}]}`
	continued := `{"messages":[{"role":"user","content":"read it"},{"role":"assistant","content":[{"type":"tool_use"}]},{"role":"user","content":[{"type":"tool_result","content":"done"}]}]}`
	next := `{"messages":[{"role":"user","content":"read it"},{"role":"assistant","content":"done"},{"role":"user","content":"read it"}]}`
	id := turnIdentity(nil, []byte(first), "session")
	if id == "" || id != turnIdentity(nil, []byte(continued), "session") || id == turnIdentity(nil, []byte(next), "session") {
		t.Fatal("tool results must keep the turn; a new user message must start another")
	}
}

func TestRoutePolicyFailoverAndRateLimitOrder(t *testing.T) {
	var firstHits, secondHits atomic.Int32
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		firstHits.Add(1)
		w.Header().Set("Retry-After", "120")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"message":"Rate limit reached"}}`))
	}))
	defer first.Close()
	second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secondHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok"}}]}`))
	}))
	defer second.Close()
	provider := func(id, url string) *types.ProviderConfig {
		return &types.ProviderConfig{ID: id, Enabled: true, BaseURL: url, APIType: "openai-completions",
			APIKeys: []*types.KeyEntry{{ID: "key", Label: "key", Key: "synthetic", Enabled: true}}}
	}
	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{"p1": provider("p1", first.URL), "p2": provider("p2", second.URL)},
	}
	for _, tc := range []struct {
		name    string
		policy  string
		disable bool
		want    int
	}{
		{"failover enabled", "keep", false, http.StatusOK},
		{"failover disabled", "keep", true, http.StatusTooManyRequests},
		{"rate limited source moves to back", "last", false, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			route := &types.AgentModelRoute{
				Enabled: true, RoutingStrategy: "ordered",
				RoutingOptions: &types.RouteOptions{Affinity: "off", RateLimitPolicy: tc.policy, DisableFailover: tc.disable},
				Candidates: []*types.RouteCandidate{
					{Provider: "p1", KeyLabel: "key", TargetModel: "first", Enabled: true},
					{Provider: "p2", KeyLabel: "key", TargetModel: "second", Enabled: true},
				},
			}
			cfg.AgentModels = map[string]*types.AgentModelRoute{"m": route}
			s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			body := `{"model":"m","messages":[{"role":"user","content":"test"}]}`
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
			rec := httptest.NewRecorder()
			firstHits.Store(0)
			secondHits.Store(0)
			_ = s.Dispatch(req.Context(), req.URL.Path, []byte(body), "m", false, rec, req)
			wantSecond := int32(1)
			if tc.disable {
				wantSecond = 0
			}
			if rec.Code != tc.want || firstHits.Load() != 1 || secondHits.Load() != wantSecond {
				t.Fatalf("status %d, upstream hits first %d second %d", rec.Code, firstHits.Load(), secondHits.Load())
			}
			if remaining := s.cooldowns.RemainingFor("p1", "first", "key"); remaining < 118*time.Second {
				t.Fatalf("Retry-After not honored: %v", remaining)
			}
			s.cooldowns.ClearKey("p1", "key")
			wantFirst := "p1"
			if tc.policy == "last" {
				wantFirst = "p2"
			}
			if ordered := s.OrderCandidatesForSession(route, cfg.Providers, "m", "", ""); ordered[0].Provider.ID != wantFirst {
				t.Fatalf("after cooldown first source = %s, want %s", ordered[0].Provider.ID, wantFirst)
			}
		})
	}
}

func TestMinimumVisionEffortUsesKnownMinimumOnly(t *testing.T) {
	cat, err := modelcatalog.Bundled()
	if err != nil {
		t.Fatal(err)
	}
	candidate := &CandidateKey{Provider: &types.ProviderConfig{ID: "deepseek"}, TargetModel: "deepseek-v4-pro"}
	body := []byte(`{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,eA=="}}]}],"reasoning_effort":"high"}`)
	route := &types.AgentModelRoute{RoutingOptions: &types.RouteOptions{MinimumVisionEffort: true}}
	got := applyBatchThinking(body, candidate, "/v1/chat/completions", route, cat)
	var payload struct {
		Effort string `json:"reasoning_effort"`
	}
	if err := json.Unmarshal(got, &payload); err != nil || payload.Effort != "low" {
		t.Fatalf("minimum effort payload: %s (%v)", got, err)
	}
	candidate.TargetModel = "not-in-the-model-catalog"
	if got := applyBatchThinking(body, candidate, "/v1/chat/completions", route, cat); string(got) != string(body) {
		t.Fatal("unknown model should keep its default instead of receiving an invented effort")
	}
}

func TestBatchThinkingTurnsOffOnlyIfModelAcceptsNone(t *testing.T) {
	cat, err := modelcatalog.ParseCatalog([]byte(`{"schema":1,"providers":{"p":{"vision":{
		"reasoning":true,"reasoning_options":[{"type":"effort","values":["none","low","high"]}]
	}}}}`))
	if err != nil {
		t.Fatal(err)
	}
	candidate := &CandidateKey{Provider: &types.ProviderConfig{ID: "p"}, TargetModel: "vision"}
	route := &types.AgentModelRoute{NoReasoning: true}
	body := []byte(`{"messages":[{"role":"user","content":"copy text"}]}`)
	got := applyBatchThinking(body, candidate, "/v1/chat/completions", route, cat)
	if !strings.Contains(string(got), `"reasoning_effort":"none"`) {
		t.Fatalf("known disable level not applied: %s", got)
	}
}

func TestRoutePolicyFirstByteTimeoutFailsOver(t *testing.T) {
	started := make(chan struct{}, 1)
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		started <- struct{}{}
		<-r.Context().Done()
	}))
	defer slow.Close()
	fast := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"fast winner\"}}]}\n\ndata: [DONE]\n\n"))
	}))
	defer fast.Close()
	cfg := &types.ProxyConfig{Providers: make(map[string]*types.ProviderConfig)}
	route := &types.AgentModelRoute{
		Enabled: true, RoutingStrategy: "ordered", RoutingOptions: &types.RouteOptions{FirstByteTimeoutSec: 1},
	}
	for _, provider := range []struct{ id, url string }{{"slow", slow.URL}, {"fast", fast.URL}} {
		cfg.Providers[provider.id] = &types.ProviderConfig{
			ID: provider.id, BaseURL: provider.url, Enabled: true, APIType: "openai-completions",
			APIKeys: []*types.KeyEntry{{ID: "k", Label: "k", Key: "synthetic", Enabled: true}},
		}
		route.Candidates = append(route.Candidates, &types.RouteCandidate{Provider: provider.id, KeyLabel: "k", Enabled: true})
	}
	cfg.AgentModels = map[string]*types.AgentModelRoute{"m": route}
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	body := `{"model":"m","stream":true,"messages":[{"role":"user","content":"test"}]}`
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	ctx, cancel := context.WithTimeout(req.Context(), 4*time.Second)
	defer cancel()
	rec := httptest.NewRecorder()
	if err := s.Dispatch(ctx, req.URL.Path, []byte(body), "m", true, rec, req); err != nil || !strings.Contains(rec.Body.String(), "fast winner") {
		t.Fatalf("expected response from fallback after first-byte timeout: %d %s (%v)", rec.Code, rec.Body.String(), err)
	}
	select {
	case <-started:
	default:
		t.Fatal("did not try the first source")
	}
}
