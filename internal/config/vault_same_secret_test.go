package config

import (
	"context"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

// Two Hub labels may hold the same secret. Both must survive, since routes name
// Keys by label.
func TestVaultKeysWithOneSecretKeepBothLabels(t *testing.T) {
	src, err := NewLocalSource(t.TempDir(), "test-passphrase")
	if err != nil {
		t.Fatal(err)
	}
	keys := func() map[string]*types.ProviderConfig {
		return map[string]*types.ProviderConfig{"zz_p": {
			BaseURL: "https://a.example/v1", Enabled: true,
			APIKeys: []*types.KeyEntry{
				{Label: "first", Key: "test-same-0123456789", Enabled: true},
				{Label: "second", Key: "test-same-0123456789", Enabled: true},
			},
		}}
	}
	// Adopt, then fetch again, both ways.
	for _, replace := range []bool{false, false, true} {
		if _, err := src.MergeVaultConfig(keys(), replace); err != nil {
			t.Fatal(err)
		}
		snap, err := src.Current(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		got := snap.Config.Providers["zz_p"]
		for _, label := range []string{"first", "second"} {
			if !VaultRouteSourceAvailable(got, label) {
				t.Fatalf("replace=%v: %q is gone", replace, label)
			}
		}
		if len(got.APIKeys) != 2 {
			t.Fatalf("replace=%v: %d keys", replace, len(got.APIKeys))
		}
	}
}
