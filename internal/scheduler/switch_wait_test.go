package scheduler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

// Provider "slow" answers after 1.6s, "fast" at once. It reports the Keys asked,
// in order. Route order puts both slow Keys ahead of the fast provider.
func switchWaitCall(t *testing.T, category string, options types.RouteOptions, providers ...string) []string {
	t.Helper()
	var mu sync.Mutex
	var asked []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Authorization")[len("Bearer "):]
		mu.Lock()
		asked = append(asked, key)
		mu.Unlock()
		if key != "fast1" {
			select {
			case <-time.After(1600 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"embedding":[0]}],"results":[{"index":0,"relevance_score":1}],"choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer up.Close()

	cfg := &types.ProxyConfig{Providers: map[string]*types.ProviderConfig{}, AgentModels: map[string]*types.AgentModelRoute{}}
	route := &types.AgentModelRoute{Enabled: true, RoutingStrategy: "ordered", RoutingOptions: &options}
	for _, id := range providers {
		keys := []string{id + "1"}
		if id == "slow" {
			keys = append(keys, id+"2")
		}
		p := &types.ProviderConfig{ID: id, BaseURL: up.URL, Enabled: true}
		for _, key := range keys {
			p.APIKeys = append(p.APIKeys, &types.KeyEntry{ID: key, Label: key, Key: key, Enabled: true})
			route.Candidates = append(route.Candidates, &types.RouteCandidate{Provider: id, KeyLabel: key, TargetModel: "m", Enabled: true})
		}
		cfg.Providers[id] = p
	}
	cfg.AgentModels[category] = route
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/"+category, nil)
	err := sched.ExecuteEndpoint(context.Background(), EndpointRequestSpec{Endpoint: "/v1/rerank", Category: category,
		ReqModel: category, TimeoutSec: 20, RawBody: []byte(`{"model":"` + category + `"}`)}, rec, req)
	if err != nil || rec.Code != http.StatusOK {
		t.Fatalf("%s: %d %v %s", category, rec.Code, err, rec.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	return slices.Clone(asked)
}

func TestVectorSwitchWaitMovesToAnotherProvider(t *testing.T) {
	wait := types.RouteOptions{Affinity: "off", FirstByteTimeoutSec: 1}
	noFailover := wait
	noFailover.DisableFailover = true
	for _, tc := range []struct {
		name, category string
		options        types.RouteOptions
		providers      []string
		want           []string
	}{
		{"rerank skips the slow sibling", "reranker", wait, []string{"slow", "fast"}, []string{"slow1", "fast1"}},
		{"embedding too", "embedding", wait, []string{"slow", "fast"}, []string{"slow1", "fast1"}},
		{"unset keeps waiting", "reranker", types.RouteOptions{Affinity: "off"}, []string{"slow", "fast"}, []string{"slow1"}},
		{"nowhere else to go", "reranker", wait, []string{"slow"}, []string{"slow1"}},
		{"failover off", "reranker", noFailover, []string{"slow", "fast"}, []string{"slow1"}},
		{"other categories keep their limit", "ocr", wait, []string{"slow", "fast"}, []string{"slow1"}},
	} {
		if got := switchWaitCall(t, tc.category, tc.options, tc.providers...); !slices.Equal(got, tc.want) {
			t.Errorf("%s: asked %v, want %v", tc.name, got, tc.want)
		}
	}
}
