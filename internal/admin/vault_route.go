package admin

import (
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strings"

	"github.com/khc8655/llmproxy2/internal/config"
	"github.com/khc8655/llmproxy2/internal/types"
)

func (s *Server) handleVaultRouteImport(w http.ResponseWriter, r *http.Request) {
	if !s.checkAuth(w, r) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	replyError := func(status int, code string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": code})
	}
	var req struct {
		Template string `json:"template"`
		Name     string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		replyError(http.StatusBadRequest, "invalid_request")
		return
	}
	if req.Name == "" {
		req.Name = req.Template
	}
	req.Name = strings.TrimSpace(req.Name)
	if strings.TrimSpace(req.Template) == "" || req.Name == "" || req.Name == "__proto__" {
		replyError(http.StatusBadRequest, "invalid_request")
		return
	}

	snap, err := s.localSrc.Current(r.Context(), false)
	if err != nil && !errors.Is(err, config.ErrConfigNotInitialized) {
		replyError(http.StatusServiceUnavailable, "config_unavailable")
		return
	}
	local := &types.ProxyConfig{}
	if snap != nil && snap.Config != nil {
		local = snap.Config
	}
	_, agentExists := local.AgentModels[req.Name]
	if agentExists || len(local.KBModels[req.Name]) > 0 {
		replyError(http.StatusConflict, "route_exists")
		return
	}
	hubURL, token := s.resolveVaultCredentials(snap, "", "")
	if hubURL == "" || token == "" {
		replyError(http.StatusBadRequest, "hub_not_configured")
		return
	}
	manifest, err := s.fetchHubVaultManifest(r.Context(), hubURL, token)
	if err != nil || !manifest.OK {
		replyError(http.StatusBadGateway, "hub_manifest_failed")
		return
	}
	route := manifest.AgentModels[req.Template]
	if route == nil || len(route.Candidates) == 0 {
		replyError(http.StatusNotFound, "template_unavailable")
		return
	}
	// A source this node can never use is left out; the rest of the route still imports.
	route, skipped := usableVaultRouteSources(local, manifest, route)
	required, planErr := planVaultRouteSources(local, manifest, route)
	if planErr != nil {
		writeVaultRouteSourceError(w, planErr)
		return
	}
	providers := make(map[string]*types.ProviderConfig, len(required))
	for _, id := range slices.Sorted(maps.Keys(required)) {
		keys := required[id]
		provider, err := s.fetchHubProvider(r.Context(), hubURL, token, id, slices.Sorted(maps.Keys(keys))...)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "hub_provider_failed", "provider": id})
			return
		}
		provider.APIKeys = slices.DeleteFunc(provider.APIKeys, func(key *types.KeyEntry) bool {
			return key == nil || !keys[key.Label] || !key.Enabled || key.Key == "" || config.IsMaskedSecret(key.Key)
		})
		providers[id] = provider
	}
	saved, err := s.localSrc.ImportVaultRoute(local.Version, req.Template, req.Name, route, providers)
	var sourceErr *config.VaultRouteSourceError
	switch {
	case err == nil:
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "name": req.Name, "_version": saved.Config.Version, "skipped": skipped})
	case errors.Is(err, config.ErrRouteExists):
		replyError(http.StatusConflict, "route_exists")
	case errors.Is(err, config.ErrVersionConflict):
		replyError(http.StatusConflict, "version_conflict")
	case errors.As(err, &sourceErr):
		writeVaultRouteSourceError(w, sourceErr)
	default:
		replyError(http.StatusInternalServerError, "save_failed")
	}
}

type skippedVaultSource struct {
	Provider string `json:"provider"`
	KeyLabel string `json:"key_label"`
}

// usableVaultRouteSources drops the sources importing cannot fix: switched off,
// a provider ID the node rejects, gone from the Hub, or clashing with what the
// operator set up locally. With nothing left the route is returned unchanged so
// planVaultRouteSources names the first problem.
func usableVaultRouteSources(local *types.ProxyConfig, manifest *vaultManifest, route *types.AgentModelRoute) (*types.AgentModelRoute, []skippedVaultSource) {
	var kept []*types.RouteCandidate
	var skipped []skippedVaultSource
	for _, candidate := range route.Candidates {
		if candidate == nil {
			continue
		}
		single := &types.AgentModelRoute{Candidates: []*types.RouteCandidate{candidate}}
		if _, err := planVaultRouteSources(local, manifest, single); err != nil {
			skipped = append(skipped, skippedVaultSource{candidate.Provider, candidate.KeyLabel})
			continue
		}
		kept = append(kept, candidate)
	}
	if len(kept) == 0 {
		return route, nil
	}
	trimmed := *route
	trimmed.Candidates = kept
	// Without a kind the console tells routes from models by their sources, so
	// record what the template was before some of them were dropped.
	if trimmed.Kind == "" && severalUpstreams(route.Candidates) {
		trimmed.Kind = "route"
	}
	return &trimmed, skipped
}

func severalUpstreams(candidates []*types.RouteCandidate) bool {
	seen := make(map[[2]string]bool)
	for _, c := range candidates {
		if c != nil {
			seen[[2]string{c.Provider, c.TargetModel}] = true
		}
	}
	return len(seen) > 1
}

func planVaultRouteSources(local *types.ProxyConfig, manifest *vaultManifest, route *types.AgentModelRoute) (map[string]map[string]bool, *config.VaultRouteSourceError) {
	required := make(map[string]map[string]bool)
	for _, candidate := range route.Candidates {
		if candidate == nil {
			return nil, &config.VaultRouteSourceError{}
		}
		id, label := candidate.Provider, candidate.KeyLabel
		if !candidate.Enabled || !vaultProviderIDPattern.MatchString(id) {
			return nil, &config.VaultRouteSourceError{Provider: id, KeyLabel: label}
		}
		hub := manifest.Providers[id]
		provider := local.Providers[id]
		if !hub.Enabled || label == "" || !slices.Contains(hub.Keys, label) ||
			(provider != nil && (!provider.Enabled || provider.Origin != "vault")) {
			return nil, &config.VaultRouteSourceError{Provider: id, KeyLabel: label}
		}
		if config.VaultRouteSourceAvailable(provider, label) {
			continue
		}
		if required[id] == nil {
			required[id] = make(map[string]bool)
		}
		required[id][label] = true
	}
	return required, nil
}

func writeVaultRouteSourceError(w http.ResponseWriter, err *config.VaultRouteSourceError) {
	w.WriteHeader(http.StatusConflict)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok": false, "error": "source_unavailable", "provider": err.Provider, "key_label": err.KeyLabel,
	})
}
