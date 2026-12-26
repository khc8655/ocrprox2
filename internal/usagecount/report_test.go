package usagecount

import (
	"slices"
	"testing"
	"time"
)

func TestReportNamesFailedKeysAndTheBusiestSources(t *testing.T) {
	b := NewBucket(time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC))
	call := func(provider, key, model, reason string, status int, at int64) {
		b.RecordAttempt(Attempt{Provider: provider, Key: key, Model: model, Reason: reason, Status: status, At: at})
	}
	call("p", "a", "m1", "auth_invalid", 401, 10)
	call("p", "a", "m1", "rate_limited", 429, 20) // must not hide the Key fault
	for range 3 {
		call("p", "b", "m2", "", 200, 30)
	}
	call("p", "b", "m2", "upstream_error", 500, 40)
	call("q", "c", "m3", "", 200, 50)
	call("q", "c", "m4", "", 200, 60)

	r := b.Report()
	want := []SourceStat{
		{Provider: "p", Model: "m2", Calls: 4, Failed: 1},
		{Provider: "p", Model: "m1", Calls: 2, Failed: 2},
		{Provider: "q", Model: "m3", Calls: 1},
	}
	if !slices.Equal(r.Sources, want) {
		t.Fatalf("sources = %+v", r.Sources)
	}
	for _, key := range r.Keys {
		if key.Label == "a" && (key.Reason != "auth_invalid" || key.Status != 401 || key.FailedAt != 10 || key.Failed != 2) {
			t.Fatalf("key a = %+v", key)
		}
		if key.Label == "b" && (key.Reason != "upstream_error" || key.FailedAt != 40 || key.Successes != 3) {
			t.Fatalf("key b = %+v", key)
		}
		if key.Label == "c" && key.Reason != "" {
			t.Fatalf("key c = %+v", key)
		}
	}
}
