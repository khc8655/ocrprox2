package scheduler

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func (s *Scheduler) claimOpening(ctx context.Context, candidates []*CandidateKey, wait time.Duration, checkRPM bool) (string, func(), error) {
	choices := make([]LaneChoice, 0, len(candidates))
	available := func() ([]LaneChoice, time.Time) {
		choices = choices[:0]
		now := time.Now()
		var nextReady time.Time
		for _, candidate := range candidates {
			keyID := candidate.KeyEntry.ID
			if keyID == "" {
				keyID = candidate.KeyEntry.Label
			}
			provider := candidate.Provider
			at, eligible := s.cooldowns.readyAt(provider.ID, candidate.TargetModel, keyID, now)
			if !eligible {
				continue
			}
			if checkRPM {
				if providerAt := s.providerRPMLimiter.readyAt(providerRPMKey(provider.ID), provider.RPMPerKey, now); providerAt.After(at) {
					at = providerAt
				}
				if keyAt := s.rpmLimiter.readyAt(candidate.KeyTag, candidate.KeyEntry.MaxRPM, now); keyAt.After(at) {
					at = keyAt
				}
			}
			if !at.IsZero() {
				if nextReady.IsZero() || at.Before(nextReady) {
					nextReady = at
				}
				continue
			}
			choices = append(choices, LaneChoice{Tag: candidate.laneTag(), Cap: candidate.MaxConc})
		}
		return choices, nextReady
	}

	ready, _ := available()
	if len(ready) == 0 {
		// Preserve the existing exhausted-quota and short OCR RPM paths when
		// the request arrives with no eligible sources.
		return "", nil, nil
	}
	if tag, release, ok := s.lanes.TryAcquireFirst(ready); ok {
		return tag, release, nil
	}
	return s.lanes.waitAcquireChoices(ctx, ready, wait, available)
}

func writeLaneQueueRejection(w http.ResponseWriter, err error) {
	setRetryAfter(w, time.Second)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusTooManyRequests)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{"message": err.Error(), "type": "rate_limit_error"},
	})
}

func effectiveStrategy(route *types.AgentModelRoute, fallback string) string {
	if route.RoutingStrategy != "" {
		return route.RoutingStrategy
	}
	if fallback != "" {
		return fallback
	}
	return "sticky_failover"
}

func routeAffinity(route *types.AgentModelRoute, strategy string) string {
	if mode := route.Options().Affinity; mode != "" {
		return mode
	}
	switch strategy {
	case "ordered", "sticky_failover":
		return "auto"
	case "round_robin", "fast":
		if route.RoutingOptions != nil {
			return "auto"
		}
	}
	return "off"
}

func usesRouteOrder(route *types.AgentModelRoute, strategy string) bool {
	return strategy == "ordered" || strategy == "batch" || route.RoutingOptions != nil
}

func routeIdentity(r *http.Request, body []byte, route *types.AgentModelRoute, strategy string) SessionIdentity {
	mode := routeAffinity(route, strategy)
	switch {
	case mode == "off":
		return SessionIdentity{}
	case mode == "turn":
		return SessionIdentity{Key: turnIdentity(r, body, ExtractSessionKey(r, body)), AgentID: ExtractAgentID(r)}
	case mode == "session" || strategy == "sticky_failover":
		return SessionIdentity{Key: ExtractSessionKey(r, body), AgentID: ExtractAgentID(r)}
	default:
		return ExtractSessionIdentity(r, body)
	}
}

func turnIdentity(r *http.Request, body []byte, session string) string {
	if r != nil {
		if id := strings.TrimSpace(r.Header.Get("X-Turn-Id")); id != "" && len(id) <= 256 {
			return session + "\x00hdr:" + id
		}
	}
	fields := scanTopLevelJSONFields(body)
	sequence := fields["messages"]
	if len(sequence) == 0 {
		sequence = fields["input"]
	}
	var items []json.RawMessage
	if json.Unmarshal(sequence, &items) != nil {
		return ""
	}
	for i := len(items) - 1; i >= 0; i-- {
		var message struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		}
		if json.Unmarshal(items[i], &message) != nil || message.Role != "user" {
			continue
		}
		// Anthropic wraps tool results in a user message. They are part of
		// the last human turn and must keep its binding.
		var parts []struct{ Type string }
		if json.Unmarshal(message.Content, &parts) == nil && len(parts) > 0 {
			toolOnly := true
			for _, part := range parts {
				toolOnly = toolOnly && part.Type == "tool_result"
			}
			if toolOnly {
				continue
			}
		}
		digest := sha256.Sum256(items[i])
		return session + "\x00" + strconv.Itoa(i) + ":" + hex.EncodeToString(digest[:12])
	}
	return ""
}

func routeAffinityKey(model, mode string) string {
	return model + "\x00" + mode
}

func hashesSession(strategy, mode string, id SessionIdentity) bool {
	return strategy == "sticky_failover" && mode != "off" && id.Key != ""
}

func (s *Scheduler) orderStickySession(candidates []*CandidateKey, route *types.AgentModelRoute, model, mode string, id SessionIdentity, claimOpening bool) CandidateOrder {
	scope := routeAffinityKey(model, mode)
	if route.ActiveKey != "" {
		if pinned, moved := moveCandidateFirst(candidates, route.ActiveKey); moved {
			return CandidateOrder{List: pinned}
		}
	}

	// Rendezvous hashing keeps the first choice stable across restarts and
	// candidate reordering. Only sessions assigned to a removed source move.
	type rankedSource struct {
		candidate *CandidateKey
		id        string
		score     uint64
	}
	ranked := make([]rankedSource, 0, len(candidates))
	seed := scope + "\x00" + id.Key + "\x00"
	for _, candidate := range candidates {
		tag := routeCandidateID(candidate)
		sum := sha256.Sum256([]byte(seed + tag))
		ranked = append(ranked, rankedSource{candidate, tag, binary.BigEndian.Uint64(sum[:8])})
	}
	sort.Slice(ranked, func(i, j int) bool {
		if ranked[i].score == ranked[j].score {
			return ranked[i].id < ranked[j].id
		}
		return ranked[i].score > ranked[j].score
	})
	for i := range ranked {
		candidates[i] = ranked[i].candidate
	}
	if tag, ok := s.sessionSticky.GetWithLead(scope, id.Key, id.AgentID); ok {
		if bound, moved := moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool { return routeCandidateID(c) == tag }); moved {
			return CandidateOrder{List: s.applyRateLimitOrder(bound, route, model)}
		}
	}
	return s.claimStickyOpening(s.applyRateLimitOrder(candidates, route, model), claimOpening)
}

// Reserve a slot while choosing the first source so parallel new sessions do
// not all observe the same available slot. Sticky caps remain soft.
func (s *Scheduler) claimStickyOpening(candidates []*CandidateKey, claimOpening bool) CandidateOrder {
	if claimOpening && s.anyCandidateCapped(candidates) {
		choices := make([]LaneChoice, 0, len(candidates))
		for _, candidate := range candidates {
			if s.isCandidateHealthy(candidate) {
				choices = append(choices, LaneChoice{Tag: candidate.laneTag(), Cap: candidate.MaxConc})
			}
		}
		if tag, release, ok := s.lanes.TryAcquire(choices); ok {
			candidates, _ = moveCandidateFirst(candidates, tag)
			return CandidateOrder{List: candidates, Claim: tag, ClaimRelease: release}
		}
	}
	return CandidateOrder{List: candidates}
}

func (s *Scheduler) orderRouteCandidates(candidates []*CandidateKey, route *types.AgentModelRoute, strategy, model string, id SessionIdentity) []*CandidateKey {
	mode := routeAffinity(route, strategy)
	scope := routeAffinityKey(model, mode)
	if s.sessionSticky != nil && mode != "off" {
		tag, _ := s.sessionSticky.GetWithLead(scope, id.Key, id.AgentID)
		if tag == "" && mode == "auto" {
			tag = s.sessionSticky.GetPrefix(scope, id.PrefixKey)
		}
		if tag != "" {
			if reordered, moved := moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool { return routeCandidateID(c) == tag }); moved {
				return s.applyRateLimitOrder(reordered, route, model)
			}
		}
	}

	switch strategy {
	case "batch", "round_robin":
		candidates = s.rotateSources(candidates, model)
	case "least_busy":
		candidates = s.orderLeastBusy(candidates, model)
	case "weighted":
		candidates = s.orderWeighted(candidates, model)
	case "fast":
		candidates = s.orderFast(candidates)
	}

	if reordered, moved := moveCandidateFirst(candidates, route.ActiveKey); moved {
		candidates = reordered
	}
	return s.applyRateLimitOrder(candidates, route, model)
}

func (s *Scheduler) rotateSources(candidates []*CandidateKey, model string) []*CandidateKey {
	// A provider with multiple keys still receives one turn per upstream model.
	groups := make(map[string][]*CandidateKey)
	var sourceIDs []string
	for _, candidate := range candidates {
		id := candidate.Provider.ID + "\x00" + candidate.TargetModel
		if _, seen := groups[id]; !seen {
			sourceIDs = append(sourceIDs, id)
		}
		groups[id] = append(groups[id], candidate)
	}
	s.mu.Lock()
	cursor := s.rrIndex[model]
	s.rrIndex[model] = cursor + 1
	s.mu.Unlock()

	ordered := make([]*CandidateKey, 0, len(candidates))
	for i := range sourceIDs {
		group := groups[sourceIDs[(cursor+i)%len(sourceIDs)]]
		// Rotate the Keys inside each source without giving the source more turns.
		keyStart := (cursor / len(sourceIDs)) % len(group)
		ordered = append(ordered, group[keyStart:]...)
		ordered = append(ordered, group[:keyStart]...)
	}
	return s.partitionFreeCandidates(ordered)
}

func (s *Scheduler) applyRateLimitOrder(candidates []*CandidateKey, route *types.AgentModelRoute, model string) []*CandidateKey {
	if route.Options().RateLimitPolicy != "last" {
		return candidates
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	times := s.rateLimited[model]
	if len(times) > 0 {
		sort.SliceStable(candidates, func(i, j int) bool {
			return times[routeCandidateID(candidates[i])].Before(times[routeCandidateID(candidates[j])])
		})
	}
	return candidates
}

func routeCandidateID(candidate *CandidateKey) string {
	return candidate.KeyTag + "\x00" + candidate.TargetModel
}

func (s *Scheduler) rateLimitCooldown(route *types.AgentModelRoute, model string, candidate *CandidateKey, value string, duration time.Duration) time.Duration {
	if route.Options().RateLimitPolicy == "last" {
		s.mu.Lock()
		if s.rateLimited[model] == nil {
			s.rateLimited[model] = make(map[string]time.Time)
		}
		s.rateLimited[model][routeCandidateID(candidate)] = time.Now()
		s.mu.Unlock()
	}
	if seconds, err := time.ParseDuration(strings.TrimSpace(value) + "s"); err == nil {
		return max(duration, seconds)
	}
	if deadline, err := http.ParseTime(value); err == nil {
		return max(duration, time.Until(deadline))
	}
	return duration
}

func (s *Scheduler) applyUpstreamCooldown(route *types.AgentModelRoute, model string, candidate *CandidateKey, keyID string,
	status int, reason, retryAfter string, rate, server, network, auth time.Duration) int {
	targetModel := candidate.TargetModel
	switch reason {
	case ReasonRateLimited:
		rate = s.rateLimitCooldown(route, model, candidate, retryAfter, rate)
	case ReasonQuotaExhausted:
		if candidate.Provider.QuotaResetAt != "" {
			if sec, _, err := s.cooldowns.ApplyQuotaCooldown(candidate.Provider.ID, targetModel, keyID, candidate.Provider.QuotaResetAt); err == nil {
				return sec
			}
		}
		if status == http.StatusPaymentRequired {
			status = http.StatusTooManyRequests
			targetModel = "" // exhausted account, across every model using this key
			rate = max(rate, auth)
		}
	}
	sec, _ := s.cooldowns.ApplyCooldown(candidate.Provider.ID, targetModel, keyID, status, rate, server, network, auth)
	return sec
}

// When every usable key has an upstream limit, keep reporting 429 even on the
// next request, when cooldowns avoid making any HTTP calls.
func (s *Scheduler) exhaustedQuota(w http.ResponseWriter, candidates []*CandidateKey) bool {
	var earliest time.Duration
	for _, candidate := range candidates {
		keyID := candidate.KeyEntry.ID
		if keyID == "" {
			keyID = candidate.KeyEntry.Label
		}
		wait := s.cooldowns.rateLimitRemaining(candidate.Provider.ID, candidate.TargetModel, keyID)
		if wait <= 0 {
			return false
		}
		if earliest == 0 || wait < earliest {
			earliest = wait
		}
	}
	if earliest <= 0 {
		return false
	}
	setRetryAfter(w, earliest)
	return true
}

func setRetryAfter(w http.ResponseWriter, wait time.Duration) {
	seconds := int((max(wait, time.Nanosecond)-1)/time.Second) + 1
	w.Header().Set("Retry-After", strconv.Itoa(seconds))
}

// ocrRPMReadyAt is zero if a usable source has room now or if all sources are
// cooling down. Each source needs room in both its provider and its key window.
func (s *Scheduler) ocrRPMReadyAt(candidates []*CandidateKey, now time.Time) time.Time {
	var earliest time.Time
	for _, candidate := range candidates {
		keyID := candidate.KeyEntry.ID
		if keyID == "" {
			keyID = candidate.KeyEntry.Label
		}
		if s.cooldowns.IsCooledDown(candidate.Provider.ID, candidate.TargetModel, keyID) {
			continue
		}
		at := s.providerRPMLimiter.readyAt(providerRPMKey(candidate.Provider.ID), candidate.Provider.RPMPerKey, now)
		if keyAt := s.rpmLimiter.readyAt(candidate.KeyTag, candidate.KeyEntry.MaxRPM, now); keyAt.After(at) {
			at = keyAt
		}
		if at.IsZero() {
			return time.Time{}
		}
		if earliest.IsZero() || at.Before(earliest) {
			earliest = at
		}
	}
	return earliest
}

func routeFirstByteSeconds(route *types.AgentModelRoute, fallback int) int {
	if seconds := route.Options().FirstByteTimeoutSec; seconds > 0 {
		return min(seconds, 300)
	}
	return fallback
}
