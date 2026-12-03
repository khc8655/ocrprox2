package types

import "sort"

// BindLegacyRouteKeys converts old wildcard sources to concrete bindings at
// config ingestion. Once a binding exists, later Key pool changes cannot widen it.
func BindLegacyRouteKeys(candidates []*RouteCandidate, labels func(string) []string) []*RouteCandidate {
	return bindLegacyKeys(candidates, labels, func(c RouteCandidate) (string, string) {
		return c.Provider, c.KeyLabel
	}, func(c *RouteCandidate, label string) { c.KeyLabel = label })
}

// BindLegacyKeys covers both model routes and the legacy fixed KB channels.
func (c *ProxyConfig) BindLegacyKeys() {
	keysByProvider := make(map[string][]string)
	labels := func(id string) []string {
		if keys, ok := keysByProvider[id]; ok {
			return keys
		}
		var keys []string
		if provider := c.Providers[id]; provider != nil {
			for _, key := range provider.APIKeys {
				if key != nil && key.Enabled && key.Label != "" && key.Key != "" {
					keys = append(keys, key.Label)
				}
			}
		}
		keysByProvider[id] = keys
		return keys
	}
	for _, route := range c.AgentModels {
		if route != nil {
			route.Candidates = BindLegacyRouteKeys(route.Candidates, labels)
		}
	}
	for category, candidates := range c.KBModels {
		c.KBModels[category] = bindLegacyKeys(candidates, labels, func(candidate KBCandidate) (string, string) {
			return candidate.Provider, candidate.KeyLabel
		}, func(candidate *KBCandidate, label string) { candidate.KeyLabel = label })
	}
}

func bindLegacyKeys[T any](candidates []*T, labels func(string) []string, binding func(T) (string, string), bind func(*T, string)) []*T {
	if len(candidates) == 0 {
		return candidates
	}
	bound := make([]*T, 0, len(candidates))
	for _, candidate := range candidates {
		if candidate == nil {
			continue
		}
		provider, label := binding(*candidate)
		if label != "" {
			bound = append(bound, candidate)
			continue
		}
		for _, label := range labels(provider) {
			if label != "" {
				copy := *candidate
				bind(&copy, label)
				bound = append(bound, &copy)
			}
		}
	}
	return bound
}

// AvailableModelIDs lists the model ids the data plane actually answers on
// GET /v1/models: agent routes that are enabled, plus the legacy fixed KB slots
// that still have an enabled candidate (chat on both roles; embedding / reranker
// / ocr on a full node only).
//
// The public /v1/models handler and the admin access-info payload both call it,
// so the console can never advertise a model id the gateway would 404 on —
// previously each side re-implemented the filter and they drifted apart (the
// console listed disabled routes and hid KB slots).
func (c *ProxyConfig) AvailableModelIDs(role Role) []string {
	if c == nil {
		return []string{}
	}
	seen := make(map[string]bool)
	for id, route := range c.AgentModels {
		if route != nil && route.Enabled {
			seen[id] = true
		}
	}
	// The four fixed slots are addressed by their category name ("chat", …) when
	// no agent route claims that id.
	for _, cat := range []string{"chat", "embedding", "reranker", "ocr"} {
		if seen[cat] {
			continue
		}
		if cat != "chat" && role != RoleFull {
			continue
		}
		for _, cand := range c.KBModels[cat] {
			if cand != nil && cand.Enabled {
				seen[cat] = true
				break
			}
		}
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}
