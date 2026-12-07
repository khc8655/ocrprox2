// Package usagecount builds bounded daily summaries without holding request content.
package usagecount

import (
	"maps"
	"sync"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

var reportZone = time.FixedZone("UTC+08:00", 8*60*60)

// DayStart returns midnight in the reporting timezone used by all nodes.
func DayStart(t time.Time) time.Time {
	t = t.In(reportZone)
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, reportZone)
}

type ModelStat struct {
	Calls     int64 `json:"calls"`
	Successes int64 `json:"successes"`
	Failed    int64 `json:"failed"`
	InTokens  int64 `json:"in_tokens"`
	OutTokens int64 `json:"out_tokens"`
}

func (s *ModelStat) add(status, in, out int) {
	s.Calls++
	if status >= 200 && status < 300 {
		s.Successes++
	} else {
		s.Failed++
	}
	s.InTokens += int64(in)
	s.OutTokens += int64(out)
}

type AttemptStat struct {
	Successes   int64 `json:"successes"`
	Failed      int64 `json:"failed,omitempty"`
	RateLimited int64 `json:"rate_limited,omitempty"`
}

func (s *AttemptStat) add(status int) {
	if status >= 200 && status < 300 {
		s.Successes++
		return
	}
	s.Failed++
	if status == 429 {
		s.RateLimited++
	}
}

type KeyStat struct {
	Provider string `json:"provider"`
	Label    string `json:"label"`
	AttemptStat
}

type Report struct {
	Date       string                 `json:"date"`
	Version    string                 `json:"version"`
	AccessURL  string                 `json:"access_url,omitempty"`
	Requests   int64                  `json:"requests"`
	Successes  int64                  `json:"successes"`
	Failed     int64                  `json:"failed"`
	InTokens   int64                  `json:"in_tokens"`
	OutTokens  int64                  `json:"out_tokens"`
	ModelStats map[string]ModelStat   `json:"model_stats"`
	Providers  map[string]AttemptStat `json:"providers"`
	Keys       []KeyStat              `json:"keys"`
}

const (
	maxTrackedModels    = 50
	maxTrackedProviders = 32
	maxTrackedKeys      = 128
)

type Bucket struct {
	day       time.Time
	total     ModelStat
	models    map[string]ModelStat
	providers map[string]AttemptStat
	keys      map[[2]string]AttemptStat
}

func NewBucket(day time.Time) *Bucket {
	return &Bucket{
		day: DayStart(day), models: make(map[string]ModelStat),
		providers: make(map[string]AttemptStat), keys: make(map[[2]string]AttemptStat),
	}
}

// Record counts one client request and its successful attribution. Failed
// attempts are recorded separately so a recovered retry does not count as a
// failed client request or inflate the total request and token counts.
func (b *Bucket) Record(model, provider, key string, status, in, out int) {
	b.total.add(status, in, out)
	if prior, exists := b.models[model]; model != "" && len(model) <= 96 && (exists || len(b.models) < maxTrackedModels) {
		prior.add(status, in, out)
		b.models[model] = prior
	}
	if status >= 200 && status < 300 {
		b.RecordAttempt(provider, key, status)
	}
}

func (b *Bucket) RecordAttempt(provider, key string, status int) {
	if provider == "" || len(provider) > 64 {
		return
	}
	if prior, exists := b.providers[provider]; exists || len(b.providers) < maxTrackedProviders {
		prior.add(status)
		b.providers[provider] = prior
	}
	id := [2]string{provider, key}
	if prior, exists := b.keys[id]; key != "" && len(key) <= 96 && (exists || len(b.keys) < maxTrackedKeys) {
		prior.add(status)
		b.keys[id] = prior
	}
}

func (b *Bucket) Report() Report {
	r := Report{
		Date: b.day.Format(time.DateOnly), Requests: b.total.Calls, Successes: b.total.Successes,
		Failed: b.total.Failed, InTokens: b.total.InTokens, OutTokens: b.total.OutTokens,
		ModelStats: maps.Clone(b.models), Providers: maps.Clone(b.providers),
	}
	for id, count := range b.keys {
		r.Keys = append(r.Keys, KeyStat{Provider: id[0], Label: id[1], AttemptStat: count})
	}
	return r
}

// Counter is the Lite observability sink. It retains just the current and
// previous calendar day so retries can resend a completed snapshot without disk.
type Counter struct {
	mu    sync.Mutex
	now   func() time.Time
	start time.Time
	days  map[time.Time]*Bucket
}

func New() *Counter {
	return &Counter{now: time.Now, start: DayStart(time.Now()), days: make(map[time.Time]*Bucket, 2)}
}

func (c *Counter) RecordUsage(trace types.RequestTrace) { c.RecordRequest(trace) }

func (c *Counter) RecordRequest(trace types.RequestTrace) {
	if trace.Source == "probe" {
		return
	}
	today := DayStart(c.now())
	day := today
	if trace.Timestamp > 0 {
		day = DayStart(time.Unix(trace.Timestamp, 0))
	}
	model := trace.ReqModel
	if model == "" {
		model = trace.ServedModel
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if day.Before(c.start) || day.Before(today.AddDate(0, 0, -1)) || day.After(today) {
		return
	}
	if c.days[day] == nil {
		c.prune(today)
		c.days[day] = NewBucket(day)
	}
	b := c.days[day]
	resolved := trace.ServedModel != "" || trace.WinnerProvider != ""
	for _, attempt := range trace.Tries {
		if attempt.Status >= 400 && attempt.Provider != "" {
			resolved = true
			b.RecordAttempt(attempt.Provider, attempt.KeyID, attempt.Status)
		}
	}
	// An unresolved model name can come from arbitrary client input.
	if !resolved {
		model = ""
	}
	b.Record(model, trace.WinnerProvider, trace.WinnerKey, trace.Status, trace.InTokens, trace.OutTokens)
}

func (c *Counter) prune(today time.Time) {
	first := today.AddDate(0, 0, -1)
	for day := range c.days {
		if day.Before(first) {
			delete(c.days, day)
		}
	}
}

func (c *Counter) DailyUsage(day time.Time) (Report, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	today := DayStart(c.now())
	c.prune(today)
	day = DayStart(day)
	if day.Before(c.start) || day.Before(today.AddDate(0, 0, -1)) || day.After(today) {
		return Report{}, false
	}
	if bucket := c.days[day]; bucket != nil {
		return bucket.Report(), true
	}
	return NewBucket(day).Report(), true
}

func (c *Counter) RecentTraces(bool) []types.RequestTrace            { return nil }
func (c *Counter) QueryUsage(string, string) (map[string]any, error) { return nil, nil }
