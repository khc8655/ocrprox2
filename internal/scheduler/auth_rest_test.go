package scheduler

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const day = 24 * time.Hour

func TestAuthRestGrowsAndForgets(t *testing.T) {
	m := NewCooldownManager()
	strike := func(status int) int {
		sec, _ := m.ApplyCooldown("p", "model", "k", status, time.Second, time.Second, time.Second, day)
		return sec
	}
	// The rest ran out: move both clocks into the past.
	expire := func() {
		for target, s := range m.auth {
			s.until = time.Now().Add(-time.Second)
			m.auth[target] = s
			m.cooldowns[target] = s.until
		}
	}
	for i, want := range []int{60, 120, 240, 480} {
		if got := strike(401); got != want {
			t.Fatalf("strike %d rested %ds, want %d", i+1, got, want)
		}
		// Requests in flight together are one strike.
		if got := strike(403); got > want {
			t.Fatalf("a second failure during the rest made it %ds", got)
		}
		expire()
	}
	for range 20 {
		strike(401)
		expire()
	}
	if got := strike(401); got != int(day.Seconds()) {
		t.Fatalf("a dead key should reach the ceiling, got %ds", got)
	}
	for name, forget := range map[string]func(){
		"answered": func() { m.keyAnswered("p", "k") },
		"cleared":  func() { m.ClearKey("p", "k") },
		"unbanned": func() { m.Clear(KeyTarget("p", "k")) },
	} {
		strike(401)
		forget()
		delete(m.cooldowns, KeyTarget("p", "k"))
		if got := strike(401); got != 60 {
			t.Fatalf("%s: the next failure rested %ds", name, got)
		}
		m.ClearKey("p", "k")
	}
	if sec, _ := m.ApplyCooldown("p", "model", "off", 401, 0, 0, 0, 0); sec != 0 || m.IsCooledDown("p", "model", "off") {
		t.Fatal("0 must still disable the ban")
	}
	if sec, _ := m.ApplyCooldown("p", "model", "short", 401, 0, 0, 0, 10*time.Second); sec != 10 {
		t.Fatalf("ceiling below the first rung: %ds", sec)
	}
}

func TestRefusalsThatAreNotABadKey(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		body   string
		reason string
		rested bool
		most   time.Duration
	}{
		"concurrent 403": {403, `{"error":{"type":"access_terminated_error","message":"You've reached your concurrent request limit. Please wait."}}`, ReasonRateLimited, true, time.Minute},
		"并发超限 403":       {403, `{"error":{"message":"并发请求过多，请稍后"}}`, ReasonRateLimited, true, time.Minute},
		"missing scope":  {401, `{"error":{"message":"You have insufficient permissions for this operation. Missing scopes: api.model.images.request."}}`, ReasonUnknown, false, 0},
		"weekly cap":     {403, `{"error":{"message":"concurrent request limit reached; weekly usage limit resets Monday"}}`, ReasonAuthInvalid, true, 2 * time.Minute},
		"bad key":        {401, `{"error":{"message":"Incorrect API key provided"}}`, ReasonAuthInvalid, true, 2 * time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") == "Bearer synthetic-01" {
					w.WriteHeader(tc.status)
					_, _ = io.WriteString(w, tc.body)
					return
				}
				_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"backup"}}]}`)
			}))
			defer upstream.Close()
			if reason, _ := ClassifyFailure(tc.status, []byte(tc.body), FailureKindHTTP); reason != tc.reason {
				t.Fatalf("reason = %s", reason)
			}
			cfg := orderedKeyPool(upstream.URL, 2)
			cfg.Settings.CooldownAuthErrorSec = int(day.Seconds())
			sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			rec := httptest.NewRecorder()
			if err := sched.Dispatch(context.Background(), "/v1/chat/completions", []byte(`{"model":"m","messages":[]}`), "m", false, rec, nil); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(rec.Body.String(), "backup") {
				t.Fatalf("no failover: %s", rec.Body.String())
			}
			rest := sched.Cooldowns().RemainingFor("p", "m", "k-01")
			if (rest > 0) != tc.rested || rest > tc.most {
				t.Fatalf("rested %s", rest)
			}
		})
	}
}

type panicReader struct{}

func (panicReader) Read([]byte) (int, error) { panic("zz broken reader") }

func TestBrokenUpstreamReadDoesNotEndTheProcess(t *testing.T) {
	_, err := PeekFirstChunk(context.Background(), panicReader{}, 0, time.Second, nil)
	if err == nil || !strings.Contains(err.Error(), "broke") {
		t.Fatalf("err = %v", err)
	}
}
