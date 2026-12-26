package scheduler

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func (s *Scheduler) laneChoices(candidates []*CandidateKey, checkRPM bool) ([]LaneChoice, func() ([]LaneChoice, time.Time)) {
	choices := make([]LaneChoice, len(candidates))
	for i, candidate := range candidates {
		choices[i] = LaneChoice{Tag: candidate.laneTag(), Cap: candidate.MaxConc}
	}
	ready := make([]LaneChoice, 0, len(choices))
	refresh := func() ([]LaneChoice, time.Time) {
		ready = ready[:0]
		now := time.Now()
		var nextReady time.Time
		for i, candidate := range candidates {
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
			if at.IsZero() {
				ready = append(ready, choices[i])
			} else if nextReady.IsZero() || at.Before(nextReady) {
				nextReady = at
			}
		}
		return ready, nextReady
	}
	return choices, refresh
}

func (s *Scheduler) claimOpening(ctx context.Context, candidates []*CandidateKey, wait time.Duration, checkRPM bool) (string, func(), error) {
	choices, refresh := s.laneChoices(candidates, checkRPM)
	ready, nextReady := refresh()
	if len(ready) == 0 {
		// Keep immediate quota errors for long cooldowns. If a source should
		// recover shortly, it can admit waiting requests in order even when
		// all sources were cooling or RPM-capped at arrival.
		recoveryWait := min(wait, ocrRPMMaxWait)
		if nextReady.IsZero() || time.Until(nextReady) > recoveryWait {
			return "", nil, nil
		}
		wait = recoveryWait
	}
	return s.lanes.waitAcquireChoices(ctx, choices, wait, refresh, false)
}

// After an upstream 429, rejoin admission with the untried sources, including
// sources passed over earlier because they were busy. Only time spent waiting
// for admission is charged against the existing queue limit.
func (s *Scheduler) claimRateLimitFallback(ctx context.Context, candidates []*CandidateKey, tries []types.Try, limit, queued time.Duration) (CandidateOrder, error) {
	attempted := make(map[string]bool, len(tries))
	for _, tr := range tries {
		attempted[tr.Provider+":"+tr.KeyID+"\x00"+tr.Model] = true
	}
	remaining := make([]*CandidateKey, 0, len(candidates))
	for _, candidate := range candidates {
		if !attempted[routeCandidateID(candidate)] {
			remaining = append(remaining, candidate)
		}
	}
	if len(remaining) == 0 || ctx.Err() != nil {
		return CandidateOrder{}, nil
	}

	var tag string
	var release func()
	if limit > 0 && queued >= limit {
		_, refresh := s.laneChoices(remaining, true)
		ready, _ := refresh()
		tag, release, _ = s.lanes.TryAcquireFirst(ready)
		if release == nil {
			return CandidateOrder{}, errLaneQueueTimeout
		}
	} else {
		if limit > 0 {
			limit -= queued
		}
		var err error
		tag, release, err = s.claimOpening(ctx, remaining, limit, true)
		if release == nil {
			return CandidateOrder{}, err
		}
	}
	// A lane can cover several models with different cooldowns.
	ordered, moved := moveMatchingCandidateFirst(remaining, func(c *CandidateKey) bool {
		return c.laneTag() == tag && s.isCandidateHealthy(c)
	})
	if !moved {
		ordered, _ = moveMatchingCandidateFirst(remaining, func(c *CandidateKey) bool {
			return c.laneTag() == tag
		})
	}
	return CandidateOrder{List: ordered, Claim: tag, ClaimRelease: release}, nil
}

func hardChatAdmission(strategy string) bool {
	return strategy == "batch" || strategy == "least_busy"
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

type stickyStage uint8

const (
	stickyNew stickyStage = iota
	stickyNextTurn
	stickyToolTurn
)

func routeIdentity(r *http.Request, body []byte, route *types.AgentModelRoute, strategy string) SessionIdentity {
	mode := routeAffinity(route, strategy)
	var ident SessionIdentity
	switch {
	case mode == "off":
		return ident
	case mode == "turn":
		ident = SessionIdentity{Key: turnIdentity(r, body, ExtractSessionKey(r, body)), AgentID: ExtractAgentID(r)}
	case mode == "session" || strategy == "sticky_failover":
		ident = SessionIdentity{Key: ExtractSessionKey(r, body), AgentID: ExtractAgentID(r)}
	default:
		return ExtractSessionIdentity(r, body)
	}
	if hashesSession(strategy, mode, ident) {
		ident.stage = stickyRequestStage(body)
	}
	return ident
}

// Read only the roles and types. Image and tool payloads remain slices of the
// original request and are not copied or unmarshaled.
func stickyRequestStage(body []byte) stickyStage {
	fields := scanTopLevelJSONFields(body)
	items := fields["messages"]
	if len(items) == 0 {
		items = fields["input"]
	}
	hasHistory := string(fields["previous_response_id"]) != "" && string(fields["previous_response_id"]) != "null" &&
		string(fields["previous_response_id"]) != `""`
	toolTail := false
	for i := skipWS(items, 1); len(items) > 0 && items[0] == '[' && i < len(items) && items[i] != ']'; {
		end := skipJSONValue(items, i)
		if end <= i {
			break
		}
		item := scanTopLevelJSONFields(items[i:end])
		role, kind := string(item["role"]), string(item["type"])
		toolTail = role == `"tool"` || role == `"function"` || kind == `"function_call_output"` ||
			(role == `"user"` && onlyToolResults(item["content"]))
		hasHistory = hasHistory || role == `"assistant"` || toolTail
		i = skipWS(items, end)
		if i < len(items) && items[i] == ',' {
			i = skipWS(items, i+1)
		}
	}
	if toolTail {
		return stickyToolTurn
	}
	if hasHistory {
		return stickyNextTurn
	}
	return stickyNew
}

func onlyToolResults(content []byte) bool {
	if len(content) == 0 || content[0] != '[' {
		return false
	}
	i := skipWS(content, 1)
	if i >= len(content) || content[i] == ']' {
		return false
	}
	for i < len(content) {
		end := skipJSONValue(content, i)
		if end <= i || string(scanTopLevelJSONFields(content[i:end])["type"]) != `"tool_result"` {
			return false
		}
		i = skipWS(content, end)
		if i == len(content) || content[i] != ',' {
			return i < len(content) && content[i] == ']'
		}
		i = skipWS(content, i+1)
	}
	return false
}

func (stage stickyStage) wait() time.Duration {
	switch stage {
	case stickyToolTurn:
		return 10 * time.Second
	case stickyNextTurn:
		return 3 * time.Second
	default:
		return 0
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
		if onlyToolResults(message.Content) {
			continue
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

func (s *Scheduler) orderStickySession(candidates []*CandidateKey, route *types.AgentModelRoute, model, mode string, id SessionIdentity) CandidateOrder {
	scope := routeAffinityKey(model, mode)
	if route.ActiveKey != "" {
		if pinned, moved := moveCandidateFirst(candidates, route.ActiveKey); moved {
			return CandidateOrder{List: pinned, Home: routeCandidateID(pinned[0])}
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
	home := routeCandidateID(candidates[0])
	composite := makeStickyCompositeKey(scope, id.Key, id.AgentID)
	entry, bound := s.sessionSticky.overflow.lookup(composite)
	if !bound && id.AgentID != "" {
		entry, bound = s.sessionSticky.overflow.lookup(makeStickyCompositeKey(scope, id.Key, ""))
	}
	if bound && id.stage != stickyToolTurn && s.sessionSticky.nowFunc().Sub(entry.lastUsed) >= 5*time.Minute &&
		s.candidateHasRoom(candidates[0]) {
		// Only the exact conversation and physical source can use its confirmed
		// hour cache. A subagent may inherit ordinary overflow, never this extension.
		bound = false
		if id.hourEligible && entry.hour != nil && entry.hour.live(s.sessionSticky.nowFunc()) {
			for _, c := range candidates {
				if routeCandidateID(c) == entry.keyTag && entry.hour.matches(model, id, c) && s.candidateHasRoom(c) {
					bound = true
					break
				}
			}
		}
	}
	if bound {
		candidates, _ = moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool { return routeCandidateID(c) == entry.keyTag })
	} else if tag, ok := s.sessionSticky.GetWithLead(scope, id.Key, id.AgentID); ok {
		candidates, _ = moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool { return routeCandidateID(c) == tag })
	}
	candidates = s.applyRateLimitOrder(candidates, route, model)
	return CandidateOrder{List: candidates, Home: home}
}

// Established conversations briefly wait for their preferred source when it
// is healthy but busy. New conversations use any available source immediately.
func (s *Scheduler) claimStickyRequest(ctx context.Context, candidates []*CandidateKey, stage stickyStage) (string, func(), error) {
	if !s.anyCandidateCapped(candidates) {
		return "", nil, nil
	}
	if len(candidates) > 1 && stage != stickyNew && s.isCandidateHealthy(candidates[0]) {
		tag, release := s.waitStickySource(ctx, candidates[0], stage.wait())
		if release != nil {
			return tag, release, nil
		}
	}
	return s.claimOpening(ctx, candidates, laneQueueWait, true)
}

func (s *Scheduler) waitStickySource(ctx context.Context, candidate *CandidateKey, wait time.Duration) (string, func()) {
	choices, refresh := s.laneChoices([]*CandidateKey{candidate}, true)
	tag, release, _ := s.lanes.waitAcquireChoices(ctx, choices, wait, refresh, true)
	return tag, release
}

func stickyRetryDelay(status int, reason, kind, retryAfter string) (time.Duration, bool) {
	if reason == ReasonRateLimited || reason == ReasonQuotaExhausted ||
		(kind != FailureKindTimeout && (kind != FailureKindHTTP || status < 500 || status > 599)) {
		return 0, false
	}
	const fallbackDelay = 2 * time.Second
	hint := strings.TrimSpace(retryAfter)
	delay, err := time.ParseDuration(hint + "s")
	if err != nil {
		if deadline, dateErr := http.ParseTime(hint); dateErr == nil {
			delay = time.Until(deadline)
		} else {
			delay = fallbackDelay
		}
	}
	// Longer upstream delays use the normal failover, without parking clients
	// on an unhealthy source or retrying sooner than it instructed.
	return max(0, delay), delay <= 3*time.Second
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
		candidates = s.fillThenRotate(candidates, model)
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

// fillThenRotate keeps the sources that have a model concurrency in route order
// at the front, so each fills up before the next, and rotates the rest behind
// them. Full ones move to the back.
func (s *Scheduler) fillThenRotate(candidates []*CandidateKey, model string) []*CandidateKey {
	var fill, rest []*CandidateKey
	for _, candidate := range candidates {
		if candidate.fill {
			fill = append(fill, candidate)
		} else {
			rest = append(rest, candidate)
		}
	}
	if len(fill) == 0 {
		return s.rotateSources(candidates, model)
	}
	return s.partitionFreeCandidates(append(fill, s.rotateSources(rest, model)...))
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

// perSecondHint marks a 429 whose body names a per-second limit and that carries
// no Retry-After; rateLimitCooldown then rests the key for perSecondCooldown.
const perSecondHint = "per-second"

const perSecondCooldown = 2 * time.Second

var perSecondLimitPattern = regexp.MustCompile(`(?i)per[ _-]?second|\bqps\b|\brps\b|每秒|秒级`)

// rateLimitHint returns the upstream Retry-After when present. Without one, a
// body that names a per-second limit yields perSecondHint.
func rateLimitHint(retryAfter, body string) string {
	if strings.TrimSpace(retryAfter) != "" {
		return retryAfter
	}
	if perSecondLimitPattern.MatchString(body) {
		return perSecondHint
	}
	return ""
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
	if strings.HasPrefix(value, perSecondHint) {
		// A per-second limit clears within a second or two; resting the key for the
		// whole rate-limit cooldown would empty a small pool on a short burst.
		return perSecondCooldown
	}
	if seconds, err := time.ParseDuration(strings.TrimSpace(value) + "s"); err == nil {
		return max(duration, min(seconds, 10*time.Minute))
	}
	if deadline, err := http.ParseTime(value); err == nil {
		return max(duration, min(time.Until(deadline), 10*time.Minute))
	}
	return duration
}

func (s *Scheduler) applyUpstreamCooldown(route *types.AgentModelRoute, model string, candidate *CandidateKey, keyID string,
	status int, reason, retryAfter string, rate, server, network, auth time.Duration) int {
	targetModel := candidate.TargetModel
	if status == 403 && reason == ReasonUnknown {
		return 0
	}
	switch reason {
	case ReasonRateLimited:
		if status != 429 {
			rate = server
			status = 429
		}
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

// otherProviderReady reports whether a later candidate from another provider can
// take this request now.
func (s *Scheduler) otherProviderReady(rest []*CandidateKey, provider string, rejected map[string]bool) bool {
	for _, next := range rest {
		if next.Provider.ID != provider && !rejected[next.Provider.ID] && s.isCandidateHealthy(next) {
			return true
		}
	}
	return false
}

// otherProvidersFirst moves the candidates after from that belong to provider
// behind the others: a slow provider is usually slow on its sibling keys too.
func otherProvidersFirst(candidates []*CandidateKey, from int, provider string) []*CandidateKey {
	ordered := append(make([]*CandidateKey, 0, len(candidates)), candidates[:from]...)
	for _, same := range []bool{false, true} {
		for _, candidate := range candidates[from:] {
			if (candidate.Provider.ID == provider) == same {
				ordered = append(ordered, candidate)
			}
		}
	}
	return ordered
}

func routeFirstByteSeconds(route *types.AgentModelRoute, fallback int) int {
	if seconds := route.Options().FirstByteTimeoutSec; seconds > 0 {
		return min(seconds, 300)
	}
	return fallback
}
