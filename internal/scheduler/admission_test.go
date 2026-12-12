package scheduler

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

const admissionAnswer = `{"choices":[{"message":{"content":"fixture answer"}}]}`

func newBatchTestRoute(base string, keys int) *types.ProxyConfig {
	cfg := orderedKeyPool(base, keys)
	route := cfg.AgentModels["m"]
	route.RoutingStrategy = "batch"
	route.RoutingOptions.FirstByteTimeoutSec = 1
	for i, candidate := range route.Candidates {
		candidate.TargetModel = fmt.Sprintf("target-%d", i+1)
		candidate.MaxConc = 1
	}
	return cfg
}

func runAdmissionRequest(ctx context.Context, sched *Scheduler, ocr bool, wait time.Duration) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	const chatBody = `{"model":"m","messages":[{"role":"user","content":"fixture"}]}`
	if !ocr {
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil).WithContext(ctx)
		_ = sched.Dispatch(ctx, req.URL.Path, []byte(chatBody), "m", false, response, req)
		return response
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/ocr", nil).WithContext(ctx)
	_ = sched.ExecuteEndpoint(ctx, EndpointRequestSpec{
		Endpoint: req.URL.Path, Category: "ocr", ReqModel: "m", TraceMode: "kb",
		TimeoutSec: 3, QueueWait: wait, RawBody: []byte(`{"model":"m","image_base64":"eA=="}`),
	}, response, req)
	return response
}

func TestBatchSlowSourceWithSaturatedBackup(t *testing.T) {
	started := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer synthetic-01" {
			t.Error("dialed a backup with no free slots")
			return
		}
		started <- struct{}{}
		select {
		case <-time.After(1200 * time.Millisecond):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, admissionAnswer)
		case <-r.Context().Done():
		}
	}))
	defer upstream.Close()

	for _, tc := range []struct {
		name          string
		ocr           bool
		backupFillsUp bool
	}{
		{name: "Chat backup already full"},
		{name: "Chat backup fills up before switch", backupFillsUp: true},
		{name: "OCR uses its own attempt timeout", ocr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := newBatchTestRoute(upstream.URL, 2)
			sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			occupyBackup := func() func() {
				t.Helper()
				hold, ok := sched.Lanes().TryAcquireOne("p:k-02|model:target-2", 1)
				if !ok {
					t.Fatal("could not occupy backup")
				}
				return hold
			}
			if !tc.backupFillsUp {
				release := occupyBackup()
				defer release()
			}
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- runAdmissionRequest(ctx, sched, tc.ocr, 0) }()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("slow source did not receive the request")
			}
			if tc.backupFillsUp {
				release := occupyBackup()
				defer release()
			}
			rec := <-done
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "fixture answer") {
				t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
			}
			if sched.cooldowns.IsCooledDown("p", "target-1", "k-01") {
				t.Fatal("healthy source entered cooldown")
			}
		})
	}
}

func TestBatchQueueUsesRecoveredSources(t *testing.T) {
	const count = 10
	for _, tc := range []struct {
		name string
		ocr  bool
	}{{"Chat cooldown expiry", false}, {"OCR RPM expiry", true}} {
		t.Run(tc.name, func(t *testing.T) {
			var dialed atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer synthetic-02" {
					t.Error("dialed a source whose concurrency slot was held throughout the batch")
				}
				dialed.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, admissionAnswer)
			}))
			defer upstream.Close()
			cfg := newBatchTestRoute(upstream.URL, 2)
			sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			hold, ok := sched.Lanes().TryAcquireOne("p:k-01|model:target-1", 1)
			if !ok {
				t.Fatal("could not occupy the only initially eligible lane")
			}
			defer hold()
			const recovery = 600 * time.Millisecond
			if tc.ocr {
				cfg.Providers["p"].APIKeys[1].MaxRPM = count
				const window = time.Minute
				recent := time.Now().Add(-window + recovery)
				for range count {
					sched.rpmLimiter.requests["p:k-02"] = append(sched.rpmLimiter.requests["p:k-02"], recent)
				}
			} else {
				sched.cooldowns.applyKeyCooldown("p", "k-02", recovery)
			}

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			start := time.Now()
			var wg sync.WaitGroup
			defer func() {
				cancel()
				wg.Wait()
			}()
			for range count {
				wg.Add(1)
				go func() {
					defer wg.Done()
					rec := runAdmissionRequest(ctx, sched, tc.ocr, 2*time.Second)
					if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "fixture answer") {
						t.Errorf("status %d, body %s", rec.Code, rec.Body.String())
					}
				}()
			}
			waitForWaiters(t, sched.Lanes(), count)
			wg.Wait()
			if got := dialed.Load(); got != count {
				t.Fatalf("upstream calls = %d, want %d", got, count)
			}
			if got := laneWaiting(sched.Lanes()); got != 0 {
				t.Fatalf("%d requests still waiting", got)
			}
			t.Logf("%d requests returned content in %v while the original lane stayed occupied", count, time.Since(start).Round(time.Millisecond))
		})
	}
}

func TestConcurrencyQueueRejectsLocally(t *testing.T) {
	cfg := newBatchTestRoute("http://127.0.0.1:1", 1)
	sink := newReportTestSink(t, cfg)
	sched := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
	const lane = "p:k-01|model:target-1"
	hold, ok := sched.Lanes().TryAcquireOne(lane, 1)
	if !ok {
		t.Fatal("could not occupy source")
	}
	defer hold()

	assertRejected := func(rec *httptest.ResponseRecorder, reason string) {
		t.Helper()
		if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "1" ||
			!strings.Contains(rec.Body.String(), reason) {
			t.Fatalf("status %d, Retry-After %q, body %s", rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
		}
	}
	assertRejected(runAdmissionRequest(context.Background(), sched, true, time.Millisecond), "queue wait expired")

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	defer func() {
		cancel()
		wg.Wait()
	}()
	for range maxLaneQueueDepth {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if release, ok := sched.Lanes().WaitAcquire(ctx, lane, 1, 0); ok {
				release()
			}
		}()
	}
	waitForWaiters(t, sched.Lanes(), maxLaneQueueDepth)
	other := sched.Lanes().Acquire("zz_other", 1)
	wg.Add(1)
	go func() {
		defer wg.Done()
		if release, ok := sched.Lanes().WaitAcquire(ctx, "zz_other", 1, 0); ok {
			release()
		}
	}()
	waitForWaiters(t, sched.Lanes(), maxLaneQueueDepth+1)
	other()
	assertRejected(runAdmissionRequest(context.Background(), sched, false, 0), "queue is full")
	assertRejected(runAdmissionRequest(context.Background(), sched, true, 0), "queue is full")
	cancel()
	wg.Wait()
	if got := laneWaiting(sched.Lanes()); got != 0 {
		t.Fatalf("%d requests still waiting after cancel", got)
	}
	for name, report := range sink.reports(t, cfg) {
		if report.Requests != 3 || report.Failed != 3 || len(report.Providers) != 0 || len(report.Keys) != 0 {
			t.Fatalf("%s local rejections polluted usage totals: %+v", name, report)
		}
	}
}
