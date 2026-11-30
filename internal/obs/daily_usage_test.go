package obs

import (
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/usagecount"
)

func TestDailyUsageUsesLedgerAndFiltersPrivateAttribution(t *testing.T) {
	dir := t.TempDir()
	manager, err := NewManager(types.RoleFull, dir)
	if err != nil {
		t.Fatal(err)
	}
	day := usagecount.DayStart(time.Now()).AddDate(0, 0, -1)
	trace := types.RequestTrace{ReqModel: "public-alias", ServedModel: "upstream",
		WinnerProvider: "vault-provider", WinnerKey: "synced", Timestamp: day.Add(time.Hour).Unix(), Status: 200,
		InTokens: 3, OutTokens: 2, Tries: []types.Try{
			{Provider: "vault-provider", KeyID: "synced", Status: 429},
			{Provider: "vault-provider", KeyID: "private", Status: 502},
		}}
	manager.RecordRequest(trace)
	trace.WinnerKey = "private"
	trace.Tries = nil
	manager.RecordRequest(trace)
	trace.ReqModel = "unconfigured"
	trace.Status = 400
	manager.RecordRequest(trace)
	trace.Timestamp = day.AddDate(0, 0, 1).Unix()
	manager.RecordRequest(trace)
	if err := manager.Close(); err != nil {
		t.Fatal(err)
	}

	manager, err = NewManager(types.RoleFull, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()
	cfg := &types.ProxyConfig{
		AgentModels: map[string]*types.AgentModelRoute{"public-alias": {}},
		Providers: map[string]*types.ProviderConfig{
			"vault-provider": {Origin: "vault", APIKeys: []*types.KeyEntry{
				{Label: "synced", Origin: "vault"}, {Label: "private", Origin: "local"},
			}},
		},
	}
	got := manager.DailyUsage(day, cfg)
	if got.Requests != 3 || got.Successes != 2 || got.Failed != 1 ||
		len(got.ModelStats) != 1 || got.ModelStats["public-alias"].Calls != 2 ||
		got.Providers["vault-provider"] != (usagecount.AttemptStat{Successes: 2, Failed: 2, RateLimited: 1}) ||
		len(got.Keys) != 1 || got.Keys[0].Label != "synced" ||
		got.Keys[0].AttemptStat != (usagecount.AttemptStat{Successes: 1, Failed: 1, RateLimited: 1}) {
		t.Fatalf("unexpected daily summary: %+v", got)
	}
}
