package obs

import (
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/usagecount"
)

// DailyUsage aggregates a finished calendar day from the local Full ledger.
// Attribute attempts to Hub-managed credentials only.
func (m *Manager) DailyUsage(day time.Time, cfg *types.ProxyConfig) usagecount.Report {
	day = usagecount.DayStart(day)
	end := day.AddDate(0, 0, 1).Unix()
	b := usagecount.NewBucket(day)
	vaultKeys := make(map[[2]string]bool)
	for id, provider := range cfg.Providers {
		if provider == nil {
			continue
		}
		for _, key := range provider.APIKeys {
			if key != nil && key.Origin == "vault" {
				vaultKeys[[2]string{id, key.Label}] = true
			}
		}
	}
	attribution := func(provider, label string) (string, string) {
		if vaultKeys[[2]string{provider, label}] {
			return provider, label
		}
		if p := cfg.Providers[provider]; p != nil && p.Origin == "vault" {
			return provider, ""
		}
		return "", ""
	}
	m.forEachRecordSince(day.Unix(), func(r UsageRecord) {
		if r.Timestamp >= end {
			return
		}
		model := r.ReqModel
		if cfg.AgentModels[model] == nil && len(cfg.KBModels[model]) == 0 {
			model = ""
		}
		for _, attempt := range r.FailedTries {
			if attempt.Status >= 400 {
				provider, label := attribution(attempt.Provider, attempt.KeyID)
				b.RecordAttempt(usagecount.Attempt{Provider: provider, Key: label, Model: attempt.Model,
					Reason: attempt.Reason, Status: attempt.Status, At: r.Timestamp})
			}
		}
		provider, label := attribution(r.Provider, r.KeyID)
		b.Record(model, usagecount.Attempt{Provider: provider, Key: label, Model: r.ServedModel,
			Status: r.Status, At: r.Timestamp}, r.InTokens, r.OutTokens)
	})
	return b.Report()
}
