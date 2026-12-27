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
func burst(t *testing.T, strategy, distribution string, limits map[string]int, n int, failing string) map[string]int {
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
	if distribution != "" {
		route.RoutingOptions = &types.RouteOptions{Distribution: distribution}
	}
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

func TestBatchDistribution(t *testing.T) {
	for _, tc := range []struct {
		name, distribution string
		limits             map[string]int
		n                  int
		failing            string
		want               map[string]int
	}{
		{"ordered fits in the first", "ordered", map[string]int{"a": 10}, 10, "", map[string]int{"a": 10}},
		{"ordered fills each in turn", "ordered", map[string]int{"a": 4, "b": 4, "c": 4}, 10, "", map[string]int{"a": 4, "b": 4, "c": 2}},
		{"ordered without a value stays on the first", "ordered", nil, 9, "", map[string]int{"a": 9}},
		{"ordered moves past a failure", "ordered", map[string]int{"a": 4, "b": 4, "c": 4}, 4, "a", map[string]int{"b": 4}},
		{"rotation shares even when the first has room", "", map[string]int{"a": 10}, 9, "", map[string]int{"a": 3, "b": 3, "c": 3}},
		{"rotation without a value", "", nil, 9, "", map[string]int{"a": 3, "b": 3, "c": 3}},
	} {
		if got := burst(t, "batch", tc.distribution, tc.limits, tc.n, tc.failing); !maps.Equal(got, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

// The value caps a source while the others rotate. Where each overflow request
// lands depends on arrival timing, so only the cap and the total are fixed.
func TestRotationStaysUnderTheModelConcurrency(t *testing.T) {
	got := burst(t, "batch", "", map[string]int{"a": 2}, 12, "")
	if got["a"] != 2 || got["b"]+got["c"] != 10 {
		t.Errorf("got %v", got)
	}
}

// Outside high concurrency neither the value nor the distribution applies.
func TestModelConcurrencyLeavesOrderedRoutesAlone(t *testing.T) {
	if got := burst(t, "ordered", "", map[string]int{"a": 2}, 6, ""); !maps.Equal(got, map[string]int{"a": 6}) {
		t.Errorf("ordered route: %v", got)
	}
}
