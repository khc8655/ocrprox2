package config

import (
	"errors"
	"fmt"
	"slices"

	"github.com/khc8655/llmproxy2/internal/adapters"
	"github.com/khc8655/llmproxy2/internal/types"
)

var ErrRouteExists = errors.New("route already exists")

type VaultRouteSourceError struct {
	Provider string
	KeyLabel string
}

func (e *VaultRouteSourceError) Error() string {
	return fmt.Sprintf("unavailable route source %q with key label %q", e.Provider, e.KeyLabel)
}

type vaultRouteImport struct {
	version        int64
	template, name string
	route          *types.AgentModelRoute
}

// ImportVaultRoute adds the route and dependency keys in one local commit.
// The version also guards changes to the Hub connection during the fetch.
func (s *LocalSource) ImportVaultRoute(version int64, template, name string, route *types.AgentModelRoute, providers map[string]*types.ProviderConfig) (*types.RuntimeSnapshot, error) {
	return s.mergeVaultConfig(providers, false, &vaultRouteImport{version, template, name, route})
}

func (r *vaultRouteImport) checkConflict(current *types.ProxyConfig) error {
	if current != nil {
		_, agent := current.AgentModels[r.name]
		if agent || len(current.KBModels[r.name]) > 0 {
			return ErrRouteExists
		}
	}
	var version int64
	if current != nil {
		version = current.Version
	}
	if version != r.version {
		return &VersionConflictError{CurrentVersion: version, SubmittedVersion: r.version}
	}
	return nil
}

func addMissingVaultKeys(provider *types.ProviderConfig, keys []*types.KeyEntry) {
	for _, key := range keys {
		if !slices.ContainsFunc(provider.APIKeys, func(existing *types.KeyEntry) bool {
			return existing != nil && keyEntriesMatch(existing, key)
		}) {
			provider.APIKeys = append(provider.APIKeys, key)
		}
	}
}

// VaultRouteSourceAvailable mirrors the scheduler's static Key eligibility.
func VaultRouteSourceAvailable(provider *types.ProviderConfig, label string, fallback bool) bool {
	return provider != nil && provider.Enabled && provider.Origin == "vault" &&
		slices.ContainsFunc(provider.APIKeys, func(key *types.KeyEntry) bool {
			return key != nil && key.Enabled && key.Key != "" && !IsMaskedSecret(key.Key) &&
				(label == "" || key.Label == label || fallback)
		})
}

func (r *vaultRouteImport) apply(cfg *types.ProxyConfig) error {
	for _, candidate := range r.route.Candidates {
		provider := cfg.Providers[candidate.Provider]
		if !VaultRouteSourceAvailable(provider, candidate.KeyLabel, r.route.AllowKeyFallback) {
			return &VaultRouteSourceError{Provider: candidate.Provider, KeyLabel: candidate.KeyLabel}
		}
		if candidate.TargetModel == "" && r.name != r.template {
			candidate.TargetModel = provider.ModelAliases[r.template]
			if rules := adapters.ResolveAdapterRules(provider); candidate.TargetModel == "" && rules != nil {
				candidate.TargetModel = rules.ModelAliases[r.template]
			}
			if candidate.TargetModel == "" {
				candidate.TargetModel = r.template
			}
		}
	}
	if cfg.AgentModels == nil {
		cfg.AgentModels = make(map[string]*types.AgentModelRoute)
	}
	r.route.Origin = "local"
	r.route.Enabled = true
	cfg.AgentModels[r.name] = r.route
	return nil
}
