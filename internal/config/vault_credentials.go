package config

import (
	"github.com/khc8655/llmproxy2/internal/types"
	"strings"
)

// EffectiveVault resolves credentials without sending a fallback token to a different Hub.
func EffectiveVault(cfgVault, fallback *types.VaultClientConfig) *types.VaultClientConfig {
	var url, tok string
	if cfgVault != nil {
		url = strings.TrimSpace(cfgVault.URL)
		tok = strings.TrimSpace(cfgVault.NodeToken)
		if IsMaskedSecret(tok) {
			tok = ""
		}
	}
	if fallback != nil {
		if url == "" {
			url = fallback.URL
			if tok == "" {
				tok = fallback.NodeToken
			}
		} else if tok == "" && fallback.URL != "" &&
			strings.TrimRight(url, "/") == strings.TrimRight(fallback.URL, "/") {
			tok = fallback.NodeToken
		}
	}
	if url == "" && tok == "" {
		return nil
	}
	return &types.VaultClientConfig{URL: url, NodeToken: tok}
}
