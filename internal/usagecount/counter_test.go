package usagecount

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestCounter_ModelCapAndConcurrentSnapshot(t *testing.T) {
	c := New()

	// Fill the model table
	for i := 0; i < maxTrackedModels; i++ {
		c.RecordRequest(types.RequestTrace{
			ServedModel: fmt.Sprintf("model-%02d", i),
			Status:      200,
			InTokens:    10,
			OutTokens:   5,
		})
	}
	// Concurrent recording and snapshots under -race.
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				c.RecordRequest(types.RequestTrace{
					ServedModel: fmt.Sprintf("overflow-%d-%d", id, j),
					Status:      200,
					InTokens:    1,
					OutTokens:   1,
				})
				_, _ = c.DailyUsage(c.now())
			}
		}(g)
	}
	wg.Wait()

	d, _ := c.DailyUsage(c.now())
	if len(d.ModelStats) != maxTrackedModels {
		t.Fatalf("expected tracked models capped at %d, got %d", maxTrackedModels, len(d.ModelStats))
	}
	if d.Requests != int64(maxTrackedModels+16*20) {
		t.Fatalf("expected total requests %d, got %d", maxTrackedModels+16*20, d.Requests)
	}
}

func TestCounter_PerModelSuccessFailAndTokens(t *testing.T) {
	c := New()

	// Healthy model: 2 successes
	c.RecordUsage(types.RequestTrace{
		ReqModel:    "gpt-4o",
		ServedModel: "gpt-4o",
		Status:      200,
		InTokens:    120,
		OutTokens:   60,
	})
	c.RecordUsage(types.RequestTrace{
		ReqModel:    "gpt-4o",
		ServedModel: "gpt-4o",
		Status:      200,
		InTokens:    80,
		OutTokens:   40,
	})

	// 100% failing model (HTTP 400): must record 0 successes, 1 failed, 0 tokens (never prorated from gpt-4o!)
	c.RecordUsage(types.RequestTrace{
		ReqModel: "broken-model", WinnerProvider: "fixture",
		Status: 400,
	})

	// Partially failing model: 1 success, 1 HTTP 502 failure
	c.RecordUsage(types.RequestTrace{
		ServedModel: "claude-sonnet-4",
		Status:      200,
		InTokens:    300,
		OutTokens:   150,
	})
	c.RecordUsage(types.RequestTrace{
		ReqModel: "claude-sonnet-4", WinnerProvider: "fixture",
		Status: 502,
	})

	d, _ := c.DailyUsage(c.now())
	if d.Requests != 5 || d.Successes != 3 || d.Failed != 2 {
		t.Fatalf("unexpected node totals: %+v", d)
	}
	if d.InTokens != 500 || d.OutTokens != 250 {
		t.Fatalf("unexpected node tokens: in=%d out=%d", d.InTokens, d.OutTokens)
	}

	// Exact per-model ModelStats assertions
	gpt := d.ModelStats["gpt-4o"]
	if gpt.Calls != 2 || gpt.Successes != 2 || gpt.Failed != 0 || gpt.InTokens != 200 || gpt.OutTokens != 100 {
		t.Errorf("unexpected gpt-4o ModelStat: %+v", gpt)
	}

	broken := d.ModelStats["broken-model"]
	if broken.Calls != 1 || broken.Successes != 0 || broken.Failed != 1 || broken.InTokens != 0 || broken.OutTokens != 0 {
		t.Errorf("expected broken-model 0/1 success/fail and 0 tokens, got %+v", broken)
	}

	claude := d.ModelStats["claude-sonnet-4"]
	if claude.Calls != 2 || claude.Successes != 1 || claude.Failed != 1 || claude.InTokens != 300 || claude.OutTokens != 150 {
		t.Errorf("unexpected claude-sonnet-4 ModelStat: %+v", claude)
	}

	// Verify JSON serialization contains model_stats
	raw, err := json.Marshal(d)
	if err != nil {
		t.Fatalf("json.Marshal Digest error: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("json.Unmarshal Digest error: %v", err)
	}
	msMap, ok := decoded["model_stats"].(map[string]any)
	if !ok || msMap["broken-model"] == nil {
		t.Fatalf("expected model_stats.broken-model in JSON output, got %s", string(raw))
	}
}

func TestCounter_PreviousDateCountsFailuresWithoutInflatingRequests(t *testing.T) {
	day := DayStart(time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC))
	now := day.Add(12 * time.Hour)
	c := New()
	c.now = func() time.Time { return now }
	c.start = day

	c.RecordRequest(types.RequestTrace{ReqModel: "public-alias", ServedModel: "upstream-model",
		Status: 200, WinnerProvider: "provider", WinnerKey: "primary",
		Tries: []types.Try{{Provider: "provider", KeyID: "backup", Status: 429}}})
	c.RecordRequest(types.RequestTrace{ReqModel: "public-alias",
		Status: 502, Tries: []types.Try{{Provider: "provider", KeyID: "backup", Status: 502}}})
	c.RecordRequest(types.RequestTrace{ReqModel: "untrusted-unresolved-model", Status: 400})
	now = day.AddDate(0, 0, 1).Add(time.Minute)
	previous, ok := c.DailyUsage(day)
	if !ok || previous.Date != "2026-11-29" || previous.Requests != 3 ||
		previous.Providers["provider"] != (AttemptStat{Successes: 1, Failed: 2, RateLimited: 1}) ||
		len(previous.Keys) != 2 || previous.ModelStats["public-alias"].Calls != 2 ||
		len(previous.ModelStats) != 1 {
		t.Fatalf("unexpected previous day report: %+v", previous)
	}
	keyStats := make(map[string]AttemptStat)
	for _, key := range previous.Keys {
		keyStats[key.Label] = key.AttemptStat
	}
	if keyStats["primary"] != (AttemptStat{Successes: 1}) || keyStats["backup"] != (AttemptStat{Failed: 2, RateLimited: 1}) {
		t.Fatalf("unexpected split between winning and failed keys: %+v", keyStats)
	}
	today, ok := c.DailyUsage(now)
	if !ok || today.Requests != 0 || today.Date != "2026-11-30" {
		t.Fatalf("new day must start at zero: %+v", today)
	}
	if _, ok := c.DailyUsage(day.AddDate(0, 0, -1)); ok {
		t.Fatal("reporter must not fabricate a day before node start")
	}
}
