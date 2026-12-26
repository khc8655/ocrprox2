package config

import (
	"context"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

// The value is set on the node for a Hub provider, so saving under the vault
// lock and fetching the provider again must both keep it.
func TestModelConcurrencySurvivesSaveAndRefetch(t *testing.T) {
	src, err := NewLocalSource(t.TempDir(), "test-passphrase")
	if err != nil {
		t.Fatal(err)
	}
	fetched := func() map[string]*types.ProviderConfig {
		return map[string]*types.ProviderConfig{"zz_p": {BaseURL: "https://a.example/v1", Enabled: true,
			APIKeys: []*types.KeyEntry{{Label: "k", Key: "test-0123456789abcdef", Enabled: true}}}}
	}
	current := func() *types.ProxyConfig {
		snap, err := src.Current(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		return snap.Config
	}
	if _, err := src.MergeVaultConfig(fetched(), true); err != nil {
		t.Fatal(err)
	}
	edited := *current()
	provider := *edited.Providers["zz_p"]
	provider.ModelConcurrency = map[string]int{"m": 10}
	edited.Providers = map[string]*types.ProviderConfig{"zz_p": &provider}
	if _, err := src.SaveConfig(&edited); err != nil {
		t.Fatal(err)
	}
	for _, replace := range []bool{false, true} {
		if got := current().Providers["zz_p"].ModelConcurrency["m"]; got != 10 {
			t.Fatalf("before re-fetch replace=%v: %d", replace, got)
		}
		if _, err := src.MergeVaultConfig(fetched(), replace); err != nil {
			t.Fatal(err)
		}
		if got := current().Providers["zz_p"].ModelConcurrency["m"]; got != 10 {
			t.Fatalf("after re-fetch replace=%v: %d", replace, got)
		}
	}
}
