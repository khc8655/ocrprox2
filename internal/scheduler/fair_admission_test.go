package scheduler

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAdmissionFIFOWithLateArrival(t *testing.T) {
	for _, tc := range []struct {
		name, strategy string
		ocr            bool
	}{
		{"batch chat", "batch", false},
		{"batch OCR", "batch", true},
		{"least busy chat", "least_busy", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const count = 12
			var received atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":"fixture-%02d"}}]}`, received.Add(1))
			}))
			defer upstream.Close()
			cfg := newBatchTestRoute(upstream.URL, 1)
			cfg.AgentModels["m"].RoutingStrategy = tc.strategy
			s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			lane := "p:k-01"
			if tc.strategy == "batch" {
				lane += "|model:target-1"
			}
			hold, ok := s.Lanes().TryAcquireOne(lane, 1)
			if !ok {
				t.Fatal("could not hold lane")
			}
			defer hold()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			type result struct {
				index int
				rec   *httptest.ResponseRecorder
			}
			done := make(chan result, count)
			launch := func(index int) {
				go func() { done <- result{index, runAdmissionRequest(ctx, s, tc.ocr, 4*time.Second)} }()
			}
			for i := 1; i < count; i++ {
				launch(i)
				waitForWaiters(t, s.Lanes(), i)
			}
			// The last request races the release while eleven older clients wait.
			launch(count)
			hold()
			for range count {
				select {
				case result := <-done:
					want := fmt.Sprintf("fixture-%02d", result.index)
					if result.rec.Code != http.StatusOK || !strings.Contains(result.rec.Body.String(), want) {
						t.Errorf("request %d: HTTP %d, %s, want %s", result.index, result.rec.Code, result.rec.Body, want)
					}
				case <-ctx.Done():
					t.Fatal("queued request stalled")
				}
			}
			if n := received.Load(); n != count || len(s.Lanes().Snapshot()) != 0 {
				t.Fatalf("upstream calls %d, want %d; lanes %v", n, count, s.Lanes().Snapshot())
			}
			t.Logf("%d overlapping requests reached the upstream in arrival order", count)
		})
	}
}

func TestBatchRateLimitWaitsForBackupWithoutBeingOvertaken(t *testing.T) {
	for _, tc := range []struct {
		name string
		ocr  bool
	}{
		{"Chat", false},
		{"OCR", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const count = 12
			var primary, backup atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") == "Bearer synthetic-01" {
					primary.Add(1)
					http.Error(w, "too many requests", http.StatusTooManyRequests)
					return
				}
				_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":"backup-%02d"}}]}`, backup.Add(1))
			}))
			defer upstream.Close()

			cfg := newBatchTestRoute(upstream.URL, 2)
			sink := newReportTestSink(t, cfg)
			sched := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
			release, ok := sched.Lanes().TryAcquireOne("p:k-02|model:target-2", 1)
			if !ok {
				t.Fatal("could not hold the backup lane")
			}
			defer release()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			done := make([]chan *httptest.ResponseRecorder, count)
			for i := range done {
				done[i] = make(chan *httptest.ResponseRecorder, 1)
				go func() { done[i] <- runAdmissionRequest(ctx, sched, tc.ocr, 4*time.Second) }()
				waitForWaiters(t, sched.Lanes(), i+1)
			}
			if primary.Load() != 1 || backup.Load() != 0 {
				t.Fatalf("calls before releasing backup: primary=%d backup=%d", primary.Load(), backup.Load())
			}
			release()
			for i, result := range done {
				select {
				case rec := <-result:
					want := fmt.Sprintf("backup-%02d", i+1)
					if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), want) {
						t.Fatalf("call %d: HTTP %d, body %s, want %s", i+1, rec.Code, rec.Body.String(), want)
					}
				case <-ctx.Done():
					t.Fatal("queued retry stalled")
				}
			}
			for name, report := range sink.reports(t, cfg) {
				if report.Requests != count || report.Successes != count || report.Failed != 0 {
					t.Fatalf("%s request counts: %+v", name, report)
				}
				if stat := report.Providers["p"]; stat.Successes != count || stat.Failed != 1 || stat.RateLimited != 1 {
					t.Fatalf("%s provider attempt counts: %+v", name, stat)
				}
			}
			if primary.Load() != 1 || backup.Load() != count || len(sched.Lanes().Snapshot()) != 0 {
				t.Fatalf("primary=%d backup=%d lanes=%v", primary.Load(), backup.Load(), sched.Lanes().Snapshot())
			}
		})
	}
}

func TestBatchRateLimitBackupWaitExpires(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer synthetic-01" {
			t.Error("dialed a backup whose lane was held")
		}
		http.Error(w, "too many requests", http.StatusTooManyRequests)
	}))
	defer upstream.Close()
	cfg := newBatchTestRoute(upstream.URL, 2)
	sink := newReportTestSink(t, cfg)
	sched := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
	release, ok := sched.Lanes().TryAcquireOne("p:k-02|model:target-2", 1)
	if !ok {
		t.Fatal("could not hold the backup lane")
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	const wait = 40 * time.Millisecond
	rec := runAdmissionRequest(ctx, sched, true, wait)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("HTTP %d, headers %v, body %s", rec.Code, rec.Header(), rec.Body.String())
	}
	trace := sink.RecentTraces(false)[0]
	if trace.QueuedMillis < (wait/2).Milliseconds() || len(trace.Tries) != 1 || trace.Tries[0].Status != http.StatusTooManyRequests {
		t.Fatalf("expected one real 429 and a queue wait: %+v", trace)
	}
	if lane := sched.Lanes().Snapshot()["p:k-02|model:target-2"]; lane.Waiting != 0 {
		t.Fatalf("queue entry leaked: %+v", lane)
	}
}

func TestAdmissionProtectsQueuedLaneFromUncappedArrivals(t *testing.T) {
	lanes := NewLaneTracker()
	hold, _ := lanes.TryAcquireOne("shared", 1)
	defer hold()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	first, second := make(chan func(), 1), make(chan func(), 1)
	go func() {
		release, _ := lanes.WaitAcquire(ctx, "shared", 1, time.Second)
		first <- release
	}()
	waitForWaiters(t, lanes, 1)
	if release, ok := lanes.TryAcquireOne("shared", 0); ok {
		release()
		t.Fatal("an uncapped caller bypassed the capped queue")
	}
	go func() {
		release, _ := lanes.WaitAcquire(ctx, "shared", 0, time.Second)
		second <- release
	}()
	waitForWaiters(t, lanes, 2)
	hold()
	old := <-first
	if old == nil {
		t.Fatal("oldest waiter did not receive its slot")
	}
	defer old()
	if busy := lanes.BusyCount("shared"); busy != 1 {
		t.Errorf("expected only the oldest waiter to be admitted, got %d", busy)
	}
	old()
	late := <-second
	if late == nil {
		t.Fatal("newer waiter did not receive the next slot")
	}
	late()
}

func stickyFixture(cfgURL string) *Scheduler {
	cfg := orderedKeyPool(cfgURL, 2)
	route := cfg.AgentModels["m"]
	route.RoutingStrategy = "sticky_failover"
	route.RoutingOptions.Affinity = "session"
	route.ActiveKey = "p:k-01"
	backup := *cfg.Providers["p"]
	backup.ID = "p2"
	backup.APIKeys = backup.APIKeys[1:]
	cfg.Providers["p"].APIKeys = cfg.Providers["p"].APIKeys[:1]
	cfg.Providers[backup.ID] = &backup
	route.Candidates[1].Provider = backup.ID
	for _, candidate := range route.Candidates {
		candidate.MaxConc = 1
	}
	return NewScheduler(&mockConfigSource{config: cfg}, nil, true)
}

func runStickyFixture(ctx context.Context, sched *Scheduler, index int, stage stickyStage, stream bool) *httptest.ResponseRecorder {
	history := ""
	role := "user"
	if stage != stickyNew {
		history = `{"role":"user","content":"start"},{"role":"assistant","content":"working"},`
	}
	if stage == stickyToolTurn {
		role = "tool"
	}
	raw := fmt.Sprintf(`{"model":"m","stream":%t,"messages":[%s{"role":"%s","content":"case-%02d"}]}`, stream, history, role, index)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil).WithContext(ctx)
	req.Header.Set("X-Session-Id", fmt.Sprintf("session-%02d", index))
	rec := httptest.NewRecorder()
	_ = sched.Dispatch(ctx, req.URL.Path, []byte(raw), "m", stream, rec, req)
	return rec
}

func TestStickyInTurnWaitAndRetryWithTwelveRequests(t *testing.T) {
	const count = 12
	hits := make(map[string]int)
	var mu sync.Mutex
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		text := string(body)
		start := strings.Index(text, "case-")
		if start < 0 || len(text) < start+7 {
			t.Error("request lost fixture marker")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Header.Get("Authorization") != "Bearer synthetic-01" {
			t.Error("an established conversation switched away from its preferred key")
		}
		marker := text[start : start+7]
		mu.Lock()
		hits[marker]++
		attempt := hits[marker]
		mu.Unlock()
		if attempt == 1 {
			w.Header().Set("Retry-After", "0")
			http.Error(w, "temporarily unavailable", 503)
			return
		}
		_, _ = io.WriteString(w, admissionAnswer)
	}))
	defer upstream.Close()
	s := stickyFixture(upstream.URL)
	sink := &mockObsSink{}
	s.obsSink = sink
	hold, ok := s.Lanes().TryAcquireOne("p:k-01", 1)
	if !ok {
		t.Fatal("could not hold preferred lane")
	}
	defer hold()
	ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
	defer cancel()
	results := make(chan *httptest.ResponseRecorder, count)
	for i := range count {
		go func(index int) { results <- runStickyFixture(ctx, s, index, stickyToolTurn, false) }(i)
	}
	waitForWaiters(t, s.Lanes(), count)
	hold()
	for range count {
		select {
		case rec := <-results:
			if rec.Code != 200 || !strings.Contains(rec.Body.String(), "fixture answer") {
				t.Errorf("status %d, body %s", rec.Code, rec.Body)
			}
		case <-ctx.Done():
			t.Fatal("sticky requests stalled")
		}
	}
	mu.Lock()
	for i := range count {
		if attempts := hits[fmt.Sprintf("case-%02d", i)]; attempts != 2 {
			t.Errorf("session %d used %d attempts, want 2", i, attempts)
		}
	}
	mu.Unlock()
	traces := sink.RecentTraces(false)
	if len(traces) != count {
		t.Fatalf("received %d traces, want %d", len(traces), count)
	}
	for _, trace := range traces {
		tries := trace.Tries
		if len(tries) != 2 || tries[0].Attempt != 1 || tries[0].Status != 503 || tries[0].CooldownAppliedSec != 0 ||
			tries[1].Attempt != 2 || tries[1].Status != 200 || tries[0].KeyID != tries[1].KeyID {
			t.Errorf("unexpected retry trace: %+v", tries)
		}
	}
	if s.cooldowns.IsCooledDown("p", "m", "k-01") || len(s.Lanes().Snapshot()) != 0 {
		t.Fatal("successful retries left cooldown or lane state")
	}
	t.Logf("%d established sessions queued and retried once on the preferred key", count)
}

func TestStickyRetryBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name, hint string
		status     int
		want       []string
	}{
		{"twice unavailable", "0", 503, []string{"01", "01", "02"}},
		{"long retry hint", "30", 529, []string{"01", "02"}},
		{"upstream limits", "0", 429, []string{"01", "02"}},
		{"account quota", "0", 402, []string{"01", "02"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hits []string
			var mu sync.Mutex
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer synthetic-")
				mu.Lock()
				hits = append(hits, key)
				mu.Unlock()
				if key == "01" {
					w.Header().Set("Retry-After", tc.hint)
					http.Error(w, tc.name, tc.status)
					return
				}
				_, _ = io.WriteString(w, admissionAnswer)
			}))
			defer upstream.Close()
			s := stickyFixture(upstream.URL)
			rec := runStickyFixture(context.Background(), s, 1, stickyNextTurn, false)
			mu.Lock()
			defer mu.Unlock()
			if rec.Code != 200 || !reflect.DeepEqual(hits, tc.want) {
				t.Fatalf("status %d, attempted keys %v, want %v", rec.Code, hits, tc.want)
			}
		})
	}
}

func TestStickyShortWaitAndOverflowReturn(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer synthetic-")
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":"key-%s"}}]}`, key)
	}))
	defer upstream.Close()
	s := stickyFixture(upstream.URL)
	cfg := s.configSource.(*mockConfigSource).config
	route := cfg.AgentModels["m"]
	route.ActiveKey = ""
	now := time.Now()
	s.sessionSticky.nowFunc = func() time.Time { return now }

	const index = 11
	ident := SessionIdentity{Key: fmt.Sprintf("hdr:session-%02d", index)}
	order := s.orderCandidates(route, cfg.Providers, "m", "", ident, false)
	home, backup := order.List[0], order.List[1]
	hold, ok := s.Lanes().TryAcquireOne(home.laneTag(), 1)
	if !ok {
		t.Fatal("could not hold hashed source")
	}
	defer hold()
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()

	checkKey := func(stage stickyStage, suffix string) {
		t.Helper()
		rec := runStickyFixture(ctx, s, index, stage, false)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "key-"+suffix) {
			t.Fatalf("stage %d: want key %s, status %d, body %s", stage, suffix, rec.Code, rec.Body)
		}
	}
	homeSuffix := strings.TrimPrefix(home.KeyEntry.Label, "k-")
	backupSuffix := strings.TrimPrefix(backup.KeyEntry.Label, "k-")
	start := time.Now()
	checkKey(stickyNextTurn, backupSuffix)
	if elapsed := time.Since(start); elapsed < 2900*time.Millisecond || elapsed > 4500*time.Millisecond {
		t.Fatalf("new-turn fallback took %v, want about 3s", elapsed)
	}
	hold()
	checkKey(stickyNextTurn, backupSuffix)

	now = now.Add(6 * time.Minute)
	checkKey(stickyToolTurn, backupSuffix)
	now = now.Add(6 * time.Minute)
	checkKey(stickyNextTurn, homeSuffix)
	if n := s.sessionSticky.overflow.len(); n != 0 {
		t.Fatalf("return to hashed source left %d overflow entries", n)
	}
}

func TestStickyDoesNotRetryAfterStreamingOutput(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"visible text\"}}]}\n\n")
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, "data: {\"error\":{\"code\":503,\"message\":\"upstream interrupted\"}}\n\n")
	}))
	defer upstream.Close()
	s := stickyFixture(upstream.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rec := runStickyFixture(ctx, s, 2, stickyToolTurn, true)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "visible text") || hits.Load() != 1 {
		t.Fatalf("status %d, dialed %d times, body %s", rec.Code, hits.Load(), rec.Body)
	}
}

func TestStickyRetriesFirstByteTimeout(t *testing.T) {
	var first, backup atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer synthetic-01" {
			if first.Add(1) == 1 {
				_, _ = io.Copy(io.Discard, r.Body)
				select {
				case <-r.Context().Done():
				case <-time.After(3 * time.Second):
				}
				return
			}
		} else {
			backup.Add(1)
		}
		_, _ = io.WriteString(w, admissionAnswer)
	}))
	defer upstream.Close()
	s := stickyFixture(upstream.URL)
	s.configSource.(*mockConfigSource).config.AgentModels["m"].RoutingOptions.FirstByteTimeoutSec = 1
	sink := &mockObsSink{}
	s.obsSink = sink
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	rec := runStickyFixture(ctx, s, 1, stickyNextTurn, false)
	if rec.Code != http.StatusOK || first.Load() != 2 || backup.Load() != 0 {
		t.Fatalf("status %d, first source %d calls, backup %d calls", rec.Code, first.Load(), backup.Load())
	}
	traces := sink.RecentTraces(false)
	if len(traces) != 1 || len(traces[0].Tries) != 2 ||
		traces[0].Tries[0].Reason != ReasonTimeout || traces[0].Tries[0].CooldownAppliedSec != 0 {
		t.Fatalf("unexpected timeout retry trace: %+v", traces)
	}
}
