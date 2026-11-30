package obs

import (
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/usagecount"
)

// DailyUsage aggregates a finished calendar day from the local Full ledger.
// Attribute successful requests to Hub-managed credentials only.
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
	m.forEachRecordSince(day.Unix(), func(r UsageRecord) {
		if r.Timestamp >= end {
			return
		}
		model, provider, label := r.ReqModel, r.Provider, r.KeyID
		if cfg.AgentModels[model] == nil && len(cfg.KBModels[model]) == 0 {
			model = ""
		}
		if p := cfg.Providers[provider]; p == nil || p.Origin != "vault" {
			provider = ""
		}
		if !vaultKeys[[2]string{r.Provider, label}] {
			label = ""
		} else {
			provider = r.Provider
		}
		b.Record(model, provider, label, r.Status, r.InTokens, r.OutTokens)
	})
	return b.Report()
}
