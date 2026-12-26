// Package usagecount builds bounded daily summaries without holding request content.
package usagecount

import (
	"cmp"
	"maps"
	"slices"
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
	KeyFailure
}

// KeyFailure says why a Key failed that day, for the Hub's provider list.
type KeyFailure struct {
	Reason   string `json:"reason,omitempty"`
	Status   int    `json:"status,omitempty"`
	FailedAt int64  `json:"failed_at,omitempty"`
}

// keyFault reports reasons that stay until someone fixes the Key.
func keyFault(reason string) bool { return reason == "auth_invalid" || reason == "quota_exhausted" }

// note keeps the latest failure, except that a Key fault outlives later noise.
func (f *KeyFailure) note(status int, reason string, at int64) {
	if keyFault(f.Reason) && !keyFault(reason) {
		return
	}
	*f = KeyFailure{Reason: reason, Status: status, FailedAt: at}
}

// SourceStat counts the attempts sent to one upstream model of a provider.
type SourceStat struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	Calls    int64  `json:"calls"`
	Failed   int64  `json:"failed,omitempty"`
}

// Attempt is one request sent to a Hub-managed Key.
type Attempt struct {
	Provider, Key, Model, Reason string
	Status                       int
	At                           int64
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
	Sources    []SourceStat           `json:"sources,omitempty"` // the busiest three
}

const (
	maxTrackedModels    = 50
	maxTrackedProviders = 32
	maxTrackedKeys      = 128
	maxTrackedSources   = 128
	reportedSources     = 3
)

type Bucket struct {
	day       time.Time
	total     ModelStat
	models    map[string]ModelStat
	providers map[string]AttemptStat
	keys      map[[2]string]KeyStat
	sources   map[[2]string]SourceStat
}

func NewBucket(day time.Time) *Bucket {
	return &Bucket{
		day: DayStart(day), models: make(map[string]ModelStat),
		providers: make(map[string]AttemptStat), keys: make(map[[2]string]KeyStat),
		sources: make(map[[2]string]SourceStat),
	}
}

// Record counts one client request and, when it succeeded, the attempt that
// served it. Failed attempts are recorded separately so a recovered retry does
// not count as a failed client request or inflate the request and token counts.
func (b *Bucket) Record(model string, winner Attempt, in, out int) {
	status := winner.Status
	b.total.add(status, in, out)
	if prior, exists := b.models[model]; model != "" && len(model) <= 96 && (exists || len(b.models) < maxTrackedModels) {
		prior.add(status, in, out)
		b.models[model] = prior
	}
	if status >= 200 && status < 300 {
		b.RecordAttempt(winner)
	}
}

func (b *Bucket) RecordAttempt(a Attempt) {
	provider, key, status := a.Provider, a.Key, a.Status
	if provider == "" || len(provider) > 64 {
		return
	}
	if prior, exists := b.providers[provider]; exists || len(b.providers) < maxTrackedProviders {
		prior.add(status)
		b.providers[provider] = prior
	}
	failed := status < 200 || status >= 300
	id := [2]string{provider, key}
	if prior, exists := b.keys[id]; key != "" && len(key) <= 96 && (exists || len(b.keys) < maxTrackedKeys) {
		prior.Provider, prior.Label = provider, key
		prior.add(status)
		if failed {
			prior.note(status, a.Reason, a.At)
		}
		b.keys[id] = prior
	}
	source := [2]string{provider, a.Model}
	if prior, exists := b.sources[source]; a.Model != "" && len(a.Model) <= 96 && (exists || len(b.sources) < maxTrackedSources) {
		prior.Provider, prior.Model = provider, a.Model
		prior.Calls++
		if failed {
			prior.Failed++
		}
		b.sources[source] = prior
	}
}

func (b *Bucket) Report() Report {
	r := Report{
		Date: b.day.Format(time.DateOnly), Requests: b.total.Calls, Successes: b.total.Successes,
		Failed: b.total.Failed, InTokens: b.total.InTokens, OutTokens: b.total.OutTokens,
		ModelStats: maps.Clone(b.models), Providers: maps.Clone(b.providers),
	}
	for _, key := range b.keys {
		r.Keys = append(r.Keys, key)
	}
	r.Sources = slices.SortedFunc(maps.Values(b.sources), func(x, y SourceStat) int {
		return cmp.Or(cmp.Compare(y.Calls, x.Calls), cmp.Compare(x.Provider, y.Provider), cmp.Compare(x.Model, y.Model))
	})
	r.Sources = r.Sources[:min(len(r.Sources), reportedSources)]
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
			b.RecordAttempt(Attempt{Provider: attempt.Provider, Key: attempt.KeyID, Model: attempt.Model,
				Reason: attempt.Reason, Status: attempt.Status, At: trace.Timestamp})
		}
	}
	// An unresolved model name can come from arbitrary client input.
	if !resolved {
		model = ""
	}
	b.Record(model, Attempt{Provider: trace.WinnerProvider, Key: trace.WinnerKey, Model: trace.ServedModel,
		Status: trace.Status, At: trace.Timestamp}, trace.InTokens, trace.OutTokens)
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
