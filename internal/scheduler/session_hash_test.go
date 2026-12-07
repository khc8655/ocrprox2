package scheduler

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestStickySessionDistributionAcrossRestarts(t *testing.T) {
	const model = "gpt-4o"
	cfg := prefixTestConfig("", 0)
	route := cfg.AgentModels[model]
	route.Candidates = route.Candidates[:2]
	first := NewScheduler(&mockConfigSource{config: cfg}, nil, false)
	restarted := NewScheduler(&mockConfigSource{config: cfg}, nil, false)
	reversed := *route
	reversed.Candidates = slices.Clone(route.Candidates)
	slices.Reverse(reversed.Candidates)
	const sessions = 100
	hits := make(map[string]int)
	homes := make([]string, sessions)
	for i := range sessions {
		id := SessionIdentity{Key: fmt.Sprintf("hdr:fixture-%d", i), PrefixKey: "shared-prefix"}
		home := first.orderCandidates(route, cfg.Providers, model, "", id, false).List[0]
		first.updateStickyKey(model, id, route, "", home, routeCandidateID(home))
		hits[home.KeyTag]++
		homes[i] = home.KeyTag
		id.AgentID = "test-subagent"
		after := restarted.orderCandidates(&reversed, cfg.Providers, model, "", id, false).List[0]
		if after.KeyTag != home.KeyTag {
			t.Errorf("session %d: %s became %s after restart and reordering", i, home.KeyTag, after.KeyTag)
		}
	}
	if hits["p1:k1"] < 35 || hits["p1:k2"] < 35 {
		t.Errorf("independent sessions with shared prefix: got %v", hits)
	}
	t.Logf("100 independent sessions with a shared prefix: %v", hits)
	idle := time.Now().Add(30 * time.Minute)
	first.sessionSticky.nowFunc = func() time.Time { return idle }
	for i, want := range homes {
		id := SessionIdentity{Key: fmt.Sprintf("hdr:fixture-%d", i)}
		if got := first.orderCandidates(&reversed, cfg.Providers, model, "", id, false).List[0].KeyTag; got != want {
			t.Errorf("session %d after cache expiry: got %s, want %s", i, got, want)
		}
	}
}

func TestStickySessionWithSourceRemovalAndActiveKey(t *testing.T) {
	const model = "gpt-4o"
	cfg := prefixTestConfig("", 0)
	route := cfg.AgentModels[model]
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, false)
	withoutFirst := *route
	withoutFirst.Candidates = route.Candidates[1:]
	moved := 0
	for i := range 100 {
		id := SessionIdentity{Key: fmt.Sprintf("hdr:fixture-%d", i)}
		before := sched.orderCandidates(route, cfg.Providers, model, "", id, false).List[0]
		after := sched.orderCandidates(&withoutFirst, cfg.Providers, model, "", id, false).List[0]
		if before.KeyTag != after.KeyTag {
			moved++
			if before.KeyTag != "p1:k1" {
				t.Errorf("removing k1 also moved session %d from %s to %s", i, before.KeyTag, after.KeyTag)
			}
		}
	}
	if moved == 0 {
		t.Fatal("removing a source did not move any sessions")
	}

	route.RoutingOptions = &types.RouteOptions{Affinity: "session"}
	id := SessionIdentity{Key: "hdr:pinned"}
	sched.SessionSticky().Set(routeAffinityKey(model, "session"), id.Key, "", "p1:k1\x00gpt-4o")
	route.ActiveKey = "p1:k3"
	if got := sched.orderCandidates(route, cfg.Providers, model, "", id, false).List[0].KeyTag; got != route.ActiveKey {
		t.Errorf("configured ActiveKey should override a learned binding, got %s", got)
	}
}

func TestExtractSessionKeyDoesNotConflateUsersAndSessions(t *testing.T) {
	body := func(user, task string) []byte {
		return []byte(fmt.Sprintf(`{"metadata":{"user_id":%q},"messages":[{"role":"system","content":"shared"},{"role":"developer","content":"shared"},{"role":"user","content":%q}]}`, user, task))
	}
	if ExtractSessionKey(nil, body("fixture-user", "first")) == ExtractSessionKey(nil, body("fixture-user", "second")) {
		t.Error("two conversations from one user got the same session key")
	}
	for _, user := range []string{"user_fixture_session_same", `{"session_id":"same","account_uuid":"fixture"}`} {
		a := ExtractSessionKey(nil, body(user, "first"))
		b := ExtractSessionKey(nil, body(user, "second"))
		if a == "" || a != b {
			t.Errorf("explicit session in metadata did not take precedence: %q, %q", a, b)
		}
	}
}

func TestOrderedRoutesKeepConfiguredPriority(t *testing.T) {
	const model = "gpt-4o"
	for _, strategy := range []string{"ordered", "sticky_failover"} {
		cfg := prefixTestConfig("", 0)
		route := cfg.AgentModels[model]
		route.RoutingStrategy = strategy
		route.RoutingOptions = &types.RouteOptions{Affinity: "off"}
		sched := NewScheduler(&mockConfigSource{config: cfg}, nil, false)
		first := sched.orderCandidates(route, cfg.Providers, model, "", SessionIdentity{Key: "hdr:fixture"}, false).List[0]
		if first.KeyTag != "p1:k1" {
			t.Errorf("%s with affinity off: got %s", strategy, first.KeyTag)
		}
	}
}
