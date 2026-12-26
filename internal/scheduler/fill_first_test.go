package scheduler

import (
	"context"
	"maps"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

// burst sends n simultaneous requests through a three-source batch route and
// reports how many each source served. Upstreams answer only once all n have
// arrived, so no slot is reused inside a burst.
func burst(t *testing.T, strategy string, limits map[string]int, n int, failing string) map[string]int {
	t.Helper()
	var mu sync.Mutex
	hits := map[string]int{}
	arrived, release := 0, make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("Authorization")[len("Bearer "):]
		if id == failing {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		mu.Lock()
		hits[id]++
		if arrived++; arrived == n {
			close(release)
		}
		mu.Unlock()
		select {
		case <-release:
		case <-time.After(5 * time.Second):
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer up.Close()

	cfg := &types.ProxyConfig{Providers: map[string]*types.ProviderConfig{}, AgentModels: map[string]*types.AgentModelRoute{}}
	route := &types.AgentModelRoute{Enabled: true, RoutingStrategy: strategy}
	for _, id := range []string{"a", "b", "c"} {
		p := &types.ProviderConfig{ID: id, BaseURL: up.URL, Enabled: true,
			APIKeys: []*types.KeyEntry{{ID: "k", Label: "k", Key: id, Enabled: true}}}
		if limits[id] > 0 {
			p.ModelConcurrency = map[string]int{"m": limits[id]}
		}
		cfg.Providers[id] = p
		route.Candidates = append(route.Candidates, &types.RouteCandidate{Provider: id, KeyLabel: "k", TargetModel: "m", Enabled: true})
	}
	cfg.AgentModels["chat"] = route
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)

	var wg sync.WaitGroup
	for range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
			_ = sched.Dispatch(context.Background(), "/v1/chat/completions",
				[]byte(`{"model":"chat","messages":[{"role":"user","content":"hi"}]}`), "chat", false, rec, req)
			if rec.Code != http.StatusOK {
				t.Errorf("status %d: %s", rec.Code, rec.Body.String())
			}
		}()
	}
	wg.Wait()
	return hits
}

func TestModelConcurrencyFillsSourcesInOrder(t *testing.T) {
	for _, tc := range []struct {
		name    string
		limits  map[string]int
		n       int
		failing string
		want    map[string]int
	}{
		{"fits in the first", map[string]int{"a": 10}, 10, "", map[string]int{"a": 10}},
		{"each fills in turn", map[string]int{"a": 4, "b": 4, "c": 4}, 10, "", map[string]int{"a": 4, "b": 4, "c": 2}},
		{"failure moves to a free slot", map[string]int{"a": 4, "b": 4, "c": 4}, 4, "a", map[string]int{"b": 4}},
	} {
		if got := burst(t, "batch", tc.limits, tc.n, tc.failing); !maps.Equal(got, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

// Requests past the first source's value go to the others. Which of them each
// one lands on depends on arrival timing, so only the total is fixed.
func TestModelConcurrencyOverflowsAfterTheValue(t *testing.T) {
	got := burst(t, "batch", map[string]int{"a": 10}, 16, "")
	if got["a"] != 10 || got["b"]+got["c"] != 6 {
		t.Errorf("got %v", got)
	}
}

// Without a value, and outside high concurrency, routes behave as before.
func TestModelConcurrencyLeavesOtherRoutesAlone(t *testing.T) {
	if got := burst(t, "batch", nil, 9, ""); !maps.Equal(got, map[string]int{"a": 3, "b": 3, "c": 3}) {
		t.Errorf("batch without a value: %v", got)
	}
	if got := burst(t, "ordered", map[string]int{"a": 2}, 6, ""); !maps.Equal(got, map[string]int{"a": 6}) {
		t.Errorf("ordered ignores the value: %v", got)
	}
}
