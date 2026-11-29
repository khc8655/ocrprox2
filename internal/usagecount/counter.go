// Package usagecount provides a deliberately tiny in-memory usage counter for
// Lite nodes. Lite must stay zero-disk and near-zero-RAM (no trace ring buffer,
// no usage.jsonl), but it still has to tell the hub which models it actually
// serves and their exact per-model success/failure/token breakdown.
package usagecount

import (
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

// ModelStat holds exact per-model counters within the bounded 64-model table.
type ModelStat struct {
	Calls     int64 `json:"calls"`
	Successes int64 `json:"successes"`
	Failed    int64 `json:"failed"`
	InTokens  int64 `json:"in_tokens"`
	OutTokens int64 `json:"out_tokens"`
}

// Digest mirrors obs.UsageDigest so it can be serialized into the X-Node-Usage
// header the hub understands, including both legacy Models call counts and
// exact per-model ModelStats.
type Digest struct {
	Models     map[string]int64     `json:"models"`
	ModelStats map[string]ModelStat `json:"model_stats,omitempty"`
	Requests   int64                `json:"requests"`
	Successes  int64                `json:"successes"`
	Failed     int64                `json:"failed"`
	InTokens   int64                `json:"in_tokens"`
	OutTokens  int64                `json:"out_tokens"`
	// UsageDate 是下面 Providers 统计归属的本地日期（YYYY-MM-DD）。Hub 用它
	// 记「供应商 → 最近使用日期」，所以两个字段必须一起出现。
	UsageDate string `json:"usage_date,omitempty"`
	// Providers 是当天至少成功过一次的供应商 id（已排序，最多 32 个）。
	Providers []string `json:"providers,omitempty"`
}

const (
	maxTrackedModels = 64
	maxModels        = maxTrackedModels
)

// Counter implements types.ObservabilitySink with the smallest possible surface:
// traces and period queries are unimplemented because Lite never exposes them.
type Counter struct {
	mu        sync.Mutex
	models    map[string]ModelStat
	requests  int64
	successes int64
	failed    int64
	inTokens  int64
	outTokens int64
	dropped   int64

	// 当天用过哪些供应商（只有成功请求才算）。跨日自动清零：Hub 只需要
	// 「最近一次是哪天用的」，历史由 Hub 侧保存。
	providers     map[string]struct{}
	providersDate string

	// now 可注入，便于测试跨日行为。
	now func() time.Time
}

// maxTrackedProviders bounds the daily provider set; a node serving more than
// this many vendors in one day is not something the supplier page can usefully
// show anyway.
const maxTrackedProviders = 32

// New creates an empty counter.
func New() *Counter {
	return &Counter{
		models:    make(map[string]ModelStat, 8),
		providers: make(map[string]struct{}, 8),
		now:       time.Now,
	}
}

// RecordUsage accumulates one finished request into node-level and per-model counters.
func (c *Counter) RecordUsage(trace types.RequestTrace) {
	c.RecordRequest(trace)
}

// RecordRequest accumulates one finished request.
func (c *Counter) RecordRequest(trace types.RequestTrace) {
	model := trace.ServedModel
	if model == "" {
		model = trace.ReqModel
	}
	isSuccess := trace.Status >= 200 && trace.Status < 400

	c.mu.Lock()
	c.requests++
	if isSuccess {
		c.successes++
	} else {
		c.failed++
	}
	c.inTokens += int64(trace.InTokens)
	c.outTokens += int64(trace.OutTokens)
	if model != "" {
		if st, seen := c.models[model]; seen || len(c.models) < maxTrackedModels {
			st.Calls++
			if isSuccess {
				st.Successes++
			} else {
				st.Failed++
			}
			st.InTokens += int64(trace.InTokens)
			st.OutTokens += int64(trace.OutTokens)
			c.models[model] = st
		} else {
			atomic.AddInt64(&c.dropped, 1)
		}
	}
	// 当天用过哪些供应商（只算成功请求）。Hub 用这张小表在供应商页显示
	// 「今天 / 昨天 / N 天前用过」；跨日清零，所以只需记当天。
	if isSuccess {
		if prov := strings.TrimSpace(trace.WinnerProvider); prov != "" {
			c.noteProviderLocked(prov)
		}
	}
	c.mu.Unlock()
}

// noteProviderLocked 把供应商记进当天集合，跨日自动重置。调用方必须持锁。
func (c *Counter) noteProviderLocked(provider string) {
	today := c.now().Format("2006-01-02")
	if c.providersDate != today {
		c.providersDate = today
		c.providers = make(map[string]struct{}, 8)
	}
	if len(c.providers) >= maxTrackedProviders {
		return
	}
	c.providers[provider] = struct{}{}
}

// RecentTraces is intentionally empty on Lite (no trace buffer by design).
func (c *Counter) RecentTraces(bool) []types.RequestTrace { return nil }

// QueryUsage is intentionally unsupported on Lite.
func (c *Counter) QueryUsage(string, string) (map[string]any, error) {
	return nil, nil
}

// Digest returns a copy of the current counters.
func (c *Counter) Digest() Digest {
	c.mu.Lock()
	defer c.mu.Unlock()
	models := make(map[string]int64, len(c.models))
	var modelStats map[string]ModelStat
	if len(c.models) > 0 {
		modelStats = make(map[string]ModelStat, len(c.models))
	}
	for k, st := range c.models {
		models[k] = st.Calls
		modelStats[k] = st
	}
	// 只有「今天的」供应商集合才带出去：跨日之后 providersDate 还是昨天，
	// 这时报出去会让 Hub 把昨天的使用记到今天。
	usageDate := ""
	var providers []string
	if c.providersDate != "" && c.providersDate == c.now().Format("2006-01-02") && len(c.providers) > 0 {
		usageDate = c.providersDate
		providers = make([]string, 0, len(c.providers))
		for p := range c.providers {
			providers = append(providers, p)
		}
		sort.Strings(providers)
	}
	return Digest{
		Models:     models,
		ModelStats: modelStats,
		Requests:   c.requests,
		Successes:  c.successes,
		Failed:     c.failed,
		InTokens:   c.inTokens,
		OutTokens:  c.outTokens,
		UsageDate:  usageDate,
		Providers:  providers,
	}
}

// DroppedModels reports how many distinct models were not tracked because the
// per-process cap was reached (for diagnostics only).
func (c *Counter) DroppedModels() int64 { return atomic.LoadInt64(&c.dropped) }
