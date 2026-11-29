package usagecount

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestCounter_Cap64AndConcurrentRaceFree(t *testing.T) {
	c := New()

	// Pre-populate 64 distinct models
	for i := 0; i < maxTrackedModels; i++ {
		c.RecordRequest(types.RequestTrace{
			ServedModel: fmt.Sprintf("model-%02d", i),
			Status:      200,
			InTokens:    10,
			OutTokens:   5,
		})
	}
	if got := c.DroppedModels(); got != 0 {
		t.Fatalf("expected 0 dropped models at cap=%d, got %d", maxTrackedModels, got)
	}

	// Concurrent overflow + reads of DroppedModels() and Digest() under -race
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
				_ = c.DroppedModels()
				_ = c.Digest()
			}
		}(g)
	}
	wg.Wait()

	d := c.Digest()
	if len(d.Models) != maxTrackedModels || len(d.ModelStats) != maxTrackedModels {
		t.Fatalf("expected tracked models capped at %d, got models=%d stats=%d", maxTrackedModels, len(d.Models), len(d.ModelStats))
	}
	if got := c.DroppedModels(); got != 16*20 {
		t.Fatalf("expected %d dropped overflow recordings, got %d", 16*20, got)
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
		ReqModel: "broken-model",
		Status:   400,
	})

	// Partially failing model: 1 success, 1 HTTP 502 failure
	c.RecordUsage(types.RequestTrace{
		ServedModel: "claude-sonnet-4",
		Status:      200,
		InTokens:    300,
		OutTokens:   150,
	})
	c.RecordUsage(types.RequestTrace{
		ReqModel: "claude-sonnet-4",
		Status:   502,
	})

	d := c.Digest()
	if d.Requests != 5 || d.Successes != 3 || d.Failed != 2 {
		t.Fatalf("unexpected node totals: %+v", d)
	}
	if d.InTokens != 500 || d.OutTokens != 250 {
		t.Fatalf("unexpected node tokens: in=%d out=%d", d.InTokens, d.OutTokens)
	}

	// Backward-compatible Models call map
	if d.Models["gpt-4o"] != 2 || d.Models["broken-model"] != 1 || d.Models["claude-sonnet-4"] != 2 {
		t.Fatalf("unexpected legacy Models map: %+v", d.Models)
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

// Providers 只记「当天成功过的供应商」，跨日清零。
// Hub 用这张表在供应商页显示「今天 / 昨天 / N 天前用过」，所以「昨天用过、
// 今天没用」必须报成空（否则 Hub 会把昨天的使用算到今天）。
func TestCounter_ProvidersAreDailyAndSuccessOnly(t *testing.T) {
	day1 := time.Date(2026, 11, 29, 10, 0, 0, 0, time.Local)
	cur := day1
	c := New()
	c.now = func() time.Time { return cur }

	ok := func(provider, model string) types.RequestTrace {
		return types.RequestTrace{ReqModel: model, ServedModel: model, Status: 200, WinnerProvider: provider}
	}

	c.RecordRequest(ok("sensenova", "m1"))
	c.RecordRequest(ok("amd", "m2"))
	// 失败请求不算「用过」：它没有真的产出结果。
	c.RecordRequest(types.RequestTrace{ReqModel: "m3", ServedModel: "m3", Status: 502, WinnerProvider: "nvidia"})
	// 没有供应商的拒绝（本地 503）也不该出现在表里。
	c.RecordRequest(types.RequestTrace{ReqModel: "m4", Status: 503})

	d := c.Digest()
	if d.UsageDate != "2026-11-29" {
		t.Fatalf("usage_date = %q, want 2026-11-29", d.UsageDate)
	}
	if got, want := strings.Join(d.Providers, ","), "amd,sensenova"; got != want {
		t.Fatalf("providers = %q, want %q (sorted, success only)", got, want)
	}

	// 跨日：昨天的使用不再上报，但模型计数（进程级累计）保留。
	cur = day1.AddDate(0, 0, 1)
	d2 := c.Digest()
	if d2.UsageDate != "" || len(d2.Providers) != 0 {
		t.Fatalf("after the day rolled over providers must be empty, got date=%q providers=%v", d2.UsageDate, d2.Providers)
	}
	if d2.Models["m1"] != 1 {
		t.Fatalf("model counters are process-lifetime and must survive midnight, got %v", d2.Models)
	}

	// 新的一天重新开始记。
	c.RecordRequest(ok("minimax", "m1"))
	d3 := c.Digest()
	if d3.UsageDate != "2026-11-30" || strings.Join(d3.Providers, ",") != "minimax" {
		t.Fatalf("new day should only carry today's providers, got date=%q providers=%v", d3.UsageDate, d3.Providers)
	}
}
