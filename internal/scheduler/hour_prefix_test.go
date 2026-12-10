package scheduler

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestHourPrefixRouting(t *testing.T) {
	cfg := orderedKeyPool("https://example.invalid", 2)
	route := cfg.AgentModels["m"]
	route.RoutingStrategy, route.RoutingOptions = "sticky_failover", nil
	scope := routeAffinityKey("m", "auto")
	start := time.Now()
	clock := start
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	s.sessionSticky.nowFunc = func() time.Time { return clock }
	id := SessionIdentity{Key: "hdr:conversation", stage: stickyNextTurn, hourEligible: true, started: start}
	order := s.orderCandidates(route, cfg.Providers, "m", "", id, false)
	a, b := order.List[0], order.List[1]
	key := makeStickyCompositeKey(scope, id.Key, "")
	hour := &StreamUsageTracker{hourRead: 256, hourReadReported: true, hourWrite: 2048}
	save := func(id SessionIdentity, usage *StreamUsageTracker) {
		s.updateStickyWithUsage("m", id, route, "", b, order.Home, usage)
	}
	pick := func(id SessionIdentity) string {
		return s.orderCandidates(route, cfg.Providers, "m", "", id, false).List[0].KeyTag
	}
	want := func(id SessionIdentity, c *CandidateKey) {
		t.Helper()
		if got := pick(id); got != c.KeyTag {
			t.Fatalf("got %s want %s", got, c.KeyTag)
		}
	}
	restart := func() {
		clock = start
		s.sessionSticky.overflow.forget(key, "", start.Add(6*time.Hour))
		save(id, hour)
		clock = start.Add(20 * time.Minute)
	}
	t.Run("expiry and exact read renewal", func(t *testing.T) {
		restart()
		want(id, b)
		clock = start.Add(61 * time.Minute)
		want(id, a)
		restart()
		save(id, &StreamUsageTracker{hourRead: 2304, hourReadReported: true})
		clock = start.Add(61 * time.Minute)
		want(id, b)
		clock = start.Add(81 * time.Minute)
		want(id, a)
	})
	t.Run("missing usage does not extend, explicit smaller read invalidates", func(t *testing.T) {
		restart()
		save(id, &StreamUsageTracker{})
		clock = start.Add(40 * time.Minute)
		want(id, b)
		clock = start.Add(62 * time.Minute)
		want(id, a)
		for _, n := range []int{0, 2303} {
			restart()
			save(id, &StreamUsageTracker{hourRead: n, hourReadReported: true})
			clock = start.Add(26 * time.Minute)
			want(id, a)
		}
		for _, u := range []*StreamUsageTracker{{}, {CacheWriteTokens: 12000}, {hourWrite: 128}} {
			clock = start
			s.sessionSticky.overflow.forget(key, "", start.Add(6*time.Hour))
			save(id, u)
			clock = start.Add(20 * time.Minute)
			want(id, a)
		}
	})
	t.Run("scope, source identity, limits and manual pin", func(t *testing.T) {
		restart()
		child := id
		child.AgentID = "sub"
		want(child, a)
		other := id
		other.Key = "hdr:another"
		expected := s.orderCandidates(route, cfg.Providers, "m", "", other, false).Home
		if pick(other)+"\x00m" != expected {
			t.Fatal("other conversation inherited the long cache")
		}
		old := b.KeyEntry.Key
		b.KeyEntry.Key = "synthetic-replacement"
		want(id, a)
		b.KeyEntry.Key = old
		p := b.Provider
		orig := p.BaseURL
		p.BaseURL = orig + "/changed"
		want(id, a)
		p.BaseURL = orig
		keyID := b.KeyEntry.ID
		b.KeyEntry.ID = "replacement"
		want(id, a)
		b.KeyEntry.ID = keyID
		oldModel := route.Candidates[0].TargetModel
		for _, c := range route.Candidates {
			if c.KeyLabel == b.KeyEntry.Label {
				c.TargetModel = "other-model"
				plan := s.orderCandidates(route, cfg.Providers, "m", "", id, false)
				if routeCandidateID(plan.List[0]) != plan.Home {
					t.Fatal("new model inherited old warm preference")
				}
				c.TargetModel = oldModel
			}
		}
		noProtocol := id
		noProtocol.hourEligible = false
		want(noProtocol, a)
		route.ActiveKey = a.KeyTag
		want(id, a)
		route.ActiveKey = ""
		b.KeyEntry.Enabled = false
		want(id, a)
		b.KeyEntry.Enabled = true
		s.cooldowns.applyKeyCooldown(b.Provider.ID, b.KeyEntry.ID, time.Minute)
		want(id, a)
		s.cooldowns.ClearKey(b.Provider.ID, b.KeyEntry.ID)
		for _, c := range route.Candidates {
			if c.KeyLabel == b.KeyEntry.Label {
				c.MaxConc = 1
				release := s.lanes.Acquire(b.KeyTag, 1)
				want(id, a)
				release()
				c.MaxConc = 0
			}
		}
		want(id, b)
	})
	t.Run("older completion or stream failure cannot erase newer confirmed source", func(t *testing.T) {
		restart()
		newer := id
		newer.started = start.Add(10 * time.Minute)
		save(newer, hour)
		save(id, &StreamUsageTracker{hourReadReported: true})
		s.updateStickyKey("m", id, route, "", a, order.Home)
		s.forgetStreamAffinity("m", id, route, "sticky_failover", b, id.started)
		clock = start.Add(35 * time.Minute)
		want(id, b)
	})
	for _, k := range []string{"pfx:common", "pck:shared-prefix", ""} {
		if explicitHourSession(SessionIdentity{Key: k}) {
			t.Fatal("non-session identity eligible", k)
		}
	}
}

func TestHourPrefixViaMessages(t *testing.T) {
	for _, sse := range []bool{false, true} {
		for _, observed := range []bool{false, true} {
			t.Run(fmt.Sprintf("sse=%t/obs=%t", sse, observed), func(t *testing.T) {
				const stats = `{"input_tokens":4,"cache_read_input_tokens":0,"cache_creation_input_tokens":2048,"cache_creation":{"ephemeral_1h_input_tokens":2048}}`
				hits := make(chan string, 4)
				up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path != "/v1/messages" {
						t.Errorf("unexpected path: %s", r.URL.Path)
					}
					hits <- r.Header.Get("x-api-key")
					if !sse {
						w.Header().Set("Content-Type", "application/json")
						fmt.Fprintf(w, `{"id":"msg_X","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"usage":%s}`, stats)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintf(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_X\",\"role\":\"assistant\",\"usage\":%s}}\n\n", stats)
					io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
				}))
				defer up.Close()
				cfg := orderedKeyPool(up.URL, 2)
				cfg.Providers["p"].APIType = "anthropic-messages"
				route := cfg.AgentModels["m"]
				route.RoutingStrategy, route.RoutingOptions = "sticky_failover", nil
				var sink types.ObservabilitySink
				if observed {
					sink = &mockObsSink{}
				}
				s := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
				clock := time.Now()
				s.sessionSticky.nowFunc = func() time.Time { return clock }
				id := SessionIdentity{Key: "hdr:case", stage: stickyNextTurn, hourEligible: true}
				ord := s.orderCandidates(route, cfg.Providers, "m", "", id, false)
				a, b := ord.List[0], ord.List[1]
				for _, c := range route.Candidates {
					c.MaxConc = 1
				}
				release := s.lanes.Acquire(a.KeyTag, 1)
				send := func(first bool) string {
					t.Helper()
					body := fmt.Sprintf(`{"model":"m","stream":%t,"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"},{"role":"user","content":"next"}]}`, sse)
					if first {
						body = fmt.Sprintf(`{"model":"m","stream":%t,"messages":[{"role":"user","content":"hi"}]}`, sse)
					}
					req := httptest.NewRequest("POST", "/v1/messages", strings.NewReader(body))
					req.Header.Set("X-Session-Id", "case")
					rec := httptest.NewRecorder()
					if err := s.Dispatch(req.Context(), req.URL.Path, []byte(body), "m", sse, rec, req); err != nil || rec.Code != 200 {
						t.Fatalf("%d %s %v", rec.Code, rec.Body.String(), err)
					}
					select {
					case hit := <-hits:
						return hit
					default:
						t.Fatal("gateway did not reach upstream")
						return ""
					}
				}
				if hit := send(true); hit != b.KeyEntry.Key {
					t.Fatalf("initial key %q want backup", hit)
				}
				release()
				clock = clock.Add(20 * time.Minute)
				if hit := send(false); hit != b.KeyEntry.Key {
					t.Fatalf("20-minute key %q want backup", hit)
				}
			})
		}
	}
}

func BenchmarkHourPrefixFrame(b *testing.B) {
	for _, tc := range []struct{ name, data string }{{"text", `{"type":"content_block_delta","delta":{"text":"the next token"}}`}, {"usage", `{"type":"message_start","message":{"usage":{"cache_read_input_tokens":42,"cache_creation":{"ephemeral_1h_input_tokens":2048}}}}`}} {
		b.Run(tc.name, func(b *testing.B) {
			u := StreamUsageTracker{}
			data := []byte(tc.data)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				u.parseHourUsage(data)
			}
		})
	}
}

func TestHourEvidenceParser(t *testing.T) {
	for _, p := range []string{`{"type":"message","content":[{"text":"cache_read_input_tokens and cache_creation"}]}`, `{"type":"content_block_delta","usage":{"cache_creation":{"ephemeral_1h_input_tokens":2048}}}`, `{"type":"message","usage":{"cache_creation_input_tokens":6000}}`, `{"type":"message","usage":{"cache_creation_1h_input_tokens":4000}}`, `{"type":"message","usage":{"cache_creation":{"ephemeral_1h_input_tokens":2048.5}}}`} {
		var u StreamUsageTracker
		u.parseHourUsage([]byte(p))
		if u.hourWrite != 0 {
			t.Fatal("non-evidence counted")
		}
	}
	raw := `{"type":"message","usage":{"cache_read_input_tokens":123,"cache_creation":{"ephemeral_1h_input_tokens":4096}}}`
	var m map[string]any
	if json.Unmarshal([]byte(raw), &m) != nil {
		t.Fatal("fixture")
	}
	var full, small StreamUsageTracker
	full.ParseJSON(m)
	small.parseHourUsage([]byte(raw))
	if small.hourWrite != 4096 || small.hourRead != 123 || !small.hourReadReported || small.CacheWrite1hTokens != 4096 || small.CacheReadTokens != 123 || !small.CacheReadReported ||
		small.CacheWrite1hTokens != full.CacheWrite1hTokens || small.CacheReadTokens != full.CacheReadTokens {
		t.Fatal("usage paths disagree")
	}
}
