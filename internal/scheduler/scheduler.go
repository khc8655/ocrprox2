package scheduler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/khc8655/llmproxy2/internal/adapters"
	"github.com/khc8655/llmproxy2/internal/config"
	"github.com/khc8655/llmproxy2/internal/modelcatalog"
	"github.com/khc8655/llmproxy2/internal/obs"
	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/upstream"
)

const KeepaliveInterval = 5 * time.Second

var (
	ErrNoCandidateAvailable = errors.New("scheduler: all candidates are cooled down or exhausted")
	ErrAllRetriesExhausted  = errors.New("scheduler: all upstream candidates failed")
	// ErrProtocolUnsupported: the client called a dialect no candidate speaks.
	// Rejected with 400 before anything is sent upstream — forwarding would just
	// hand an Anthropic body to an OpenAI endpoint (or the reverse).
	ErrProtocolUnsupported = errors.New("scheduler: no candidate speaks the requested protocol")
)

// OAuthRefresher enables dynamic token refresh before dispatching requests.
type OAuthRefresher interface {
	EnsureValidToken(ctx context.Context, keyEntry *types.KeyEntry, endpoint string) error
}

// Scheduler coordinates upstream dispatching across candidate keys.
type Scheduler struct {
	mu                 sync.Mutex
	configSource       types.ConfigSource
	engine             types.AdapterEngine
	cooldowns          *CooldownManager
	obsSink            types.ObservabilitySink
	httpClient         *http.Client
	allowPrivate       bool
	clientsMu          sync.RWMutex
	clients            map[int]*http.Client // cached by firstByteTimeoutSec -> client
	lanes              *LaneTracker
	rpmLimiter         *RPMLimiter
	providerRPMLimiter *RPMLimiter
	rrIndex            map[string]int
	rateLimited        map[string]map[string]time.Time
	swrrCurrent        map[string]map[string]int
	latency            *LatencyTracker
	sessionSticky      *SessionStickyCache
	oauthRefresher     OAuthRefresher
	keepaliveInterval  time.Duration
	bodyIdleTimeout    time.Duration
	// Full shares its Hub-synced catalog with the console.
	catalogStore *modelcatalog.Store
}

// SetModelCatalogStore lets capabilities follow the active catalog after a Hub sync.
func (s *Scheduler) SetModelCatalogStore(store *modelcatalog.Store) {
	s.mu.Lock()
	s.catalogStore = store
	s.mu.Unlock()
}

// The bundled catalog is loaded lazily when Lite first needs a capability.
func (s *Scheduler) reasoningCatalog() *modelcatalog.Catalog {
	s.mu.Lock()
	store := s.catalogStore
	s.mu.Unlock()
	if store != nil {
		return store.Current()
	}
	catalog, _ := modelcatalog.Bundled()
	return catalog
}

// NewScheduler creates a Scheduler.
func NewScheduler(
	cfgSrc types.ConfigSource,
	obsSink types.ObservabilitySink,
	allowPrivate bool,
) *Scheduler {
	return &Scheduler{
		configSource:       cfgSrc,
		engine:             adapters.NewDefaultEngine(),
		cooldowns:          NewCooldownManager(),
		obsSink:            obsSink,
		httpClient:         upstream.UpstreamClient(120*time.Second, allowPrivate),
		allowPrivate:       allowPrivate,
		clients:            make(map[int]*http.Client),
		lanes:              NewLaneTracker(),
		rpmLimiter:         NewRPMLimiter(60 * time.Second),
		providerRPMLimiter: NewRPMLimiter(60 * time.Second),
		rrIndex:            make(map[string]int),
		rateLimited:        make(map[string]map[string]time.Time),
		swrrCurrent:        make(map[string]map[string]int),
		latency:            NewLatencyTracker(),
		sessionSticky:      NewSessionStickyCache(defaultSessionStickyTTL, defaultSessionStickyMaxSize),
		bodyIdleTimeout:    upstreamBodyIdleTimeout,
	}
}

func resolveCandidateKeySecret(cand *CandidateKey, refresher OAuthRefresher) string {
	if cand == nil || cand.KeyEntry == nil {
		return ""
	}
	if cand.KeyEntry.AuthType == "oauth_device" && refresher != nil {
		if tg, ok := refresher.(interface{ GetAccessToken(*types.KeyEntry) string }); ok {
			return tg.GetAccessToken(cand.KeyEntry)
		}
	}
	return cand.KeyEntry.Key
}

// SessionSticky returns the per-session sticky cache (for inspection/tests).
func (s *Scheduler) SessionSticky() *SessionStickyCache {
	return s.sessionSticky
}

// SetOAuthRefresher registers an OAuth token refresher callback. Thread-safe.
func (s *Scheduler) SetOAuthRefresher(r OAuthRefresher) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.oauthRefresher = r
}

func (s *Scheduler) getOAuthRefresher() OAuthRefresher {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.oauthRefresher
}

// Cooldowns returns the active cooldown manager.
func (s *Scheduler) Cooldowns() *CooldownManager {
	return s.cooldowns
}

// Lanes returns the active lane tracker.
func (s *Scheduler) Lanes() *LaneTracker {
	return s.lanes
}

// SnapshotLanes returns a snapshot of active lanes for /api/lanes.
func (s *Scheduler) SnapshotLanes() map[string]Lane {
	if s.lanes == nil {
		return make(map[string]Lane)
	}
	return s.lanes.Snapshot()
}

// RPM returns the per-key sliding window RPM limiter.
func (s *Scheduler) RPM() *RPMLimiter {
	return s.rpmLimiter
}

// ProviderRPM returns the provider-wide sliding window RPM limiter. It is a
// separate RPMLimiter instance from the per-key one (RPM), so the provider:<id>
// buckets and the KeyTag ("provider:key_label") buckets can never share a
// window — the disjointness holds by construction, not by naming convention.
func (s *Scheduler) ProviderRPM() *RPMLimiter {
	return s.providerRPMLimiter
}

// SetBanFile configures the persistent ban file path.
func (s *Scheduler) SetBanFile(path string) error {
	return s.cooldowns.SetBanFile(path)
}

// InitBans initializes persistent bans based on role and configDir.
func (s *Scheduler) InitBans(role types.Role, configDir string) error {
	if role == types.RoleFull && configDir != "" {
		return s.cooldowns.SetBanFile(filepath.Join(configDir, "key_bans.json"))
	}
	return s.cooldowns.SetBanFile("")
}

func (s *Scheduler) getClient(firstByteSec int) *http.Client {
	if firstByteSec <= 0 {
		firstByteSec = 120
	}
	s.clientsMu.RLock()
	c, ok := s.clients[firstByteSec]
	s.clientsMu.RUnlock()
	if ok {
		return c
	}
	s.clientsMu.Lock()
	defer s.clientsMu.Unlock()
	if c, ok = s.clients[firstByteSec]; ok {
		return c
	}
	c = upstream.UpstreamClient(time.Duration(firstByteSec)*time.Second, s.allowPrivate)
	s.clients[firstByteSec] = c
	return c
}

// CandidateKey represents an actionable route key target.
type CandidateKey struct {
	Provider    *types.ProviderConfig
	KeyEntry    *types.KeyEntry
	TargetModel string
	KeyTag      string // e.g. "minimax:hk-01"
	Weight      int    // routing weight (default 1)
	MaxConc     int    // soft concurrency cap per candidate (0 = unlimited)
	// ReasoningEffort is the operator's per-candidate thinking level ("" = follow
	// the client). applyCandidateReasoning turns it into the dialect's wire knob.
	ReasoningEffort string
	lane            string
}

func (c *CandidateKey) laneTag() string {
	if c.lane != "" {
		return c.lane
	}
	return c.KeyTag
}

// DescribeRouteCandidates explains, per configured candidate, why it cannot be
// used. Attached to the 503 body so "no candidate keys available" is diagnosable
// (typically after disabling/removing a key that a route still references).
func DescribeRouteCandidates(route *types.AgentModelRoute, providers map[string]*types.ProviderConfig) []string {
	var notes []string
	for _, cand := range route.Candidates {
		if cand == nil {
			continue
		}
		desc := cand.Provider + "/" + cand.KeyLabel
		if !cand.Enabled {
			notes = append(notes, desc+" (candidate disabled)")
			continue
		}
		p, ok := providers[cand.Provider]
		if !ok || p == nil {
			notes = append(notes, desc+" (provider missing)")
			continue
		}
		if !p.Enabled {
			notes = append(notes, desc+" (provider disabled)")
			continue
		}
		if cand.KeyLabel == "" {
			notes = append(notes, desc+" (key label required)")
			continue
		}
		found, usable := false, false
		for _, k := range p.APIKeys {
			if k != nil && k.Label == cand.KeyLabel {
				found = true
				usable = k.Enabled && k.Key != ""
				break
			}
		}
		switch {
		case !found:
			notes = append(notes, desc+" (key not found)")
		case !usable:
			notes = append(notes, desc+" (key disabled)")
		}
	}
	return notes
}

// OrderCandidates sorts candidate keys according to route strategy.
func (s *Scheduler) OrderCandidates(
	route *types.AgentModelRoute,
	providers map[string]*types.ProviderConfig,
	reqModel string,
) []*CandidateKey {
	return s.orderCandidates(route, providers, reqModel, "", SessionIdentity{}, false).candidates()
}

// OrderCandidatesForSession sorts candidate keys for a bare session key.
func (s *Scheduler) OrderCandidatesForSession(
	route *types.AgentModelRoute,
	providers map[string]*types.ProviderConfig,
	reqModel string,
	globalStrategy string,
	sessionKey string,
) []*CandidateKey {
	return s.orderCandidates(route, providers, reqModel, globalStrategy, SessionIdentity{Key: sessionKey}, false).candidates()
}

// OrderCandidatesForIdentity sorts candidate keys for a request's full session
// identity, keeping a subagent apart from its lead conversation.
func (s *Scheduler) OrderCandidatesForIdentity(
	route *types.AgentModelRoute,
	providers map[string]*types.ProviderConfig,
	reqModel string,
	globalStrategy string,
	ident SessionIdentity,
) []*CandidateKey {
	return s.orderCandidates(route, providers, reqModel, globalStrategy, ident, false).candidates()
}

// CandidateOrder is an ordering plus, for a brand-new conversation, the key whose
// lane it already occupies. Claim is "" when nothing was taken. The request owns
// ClaimRelease and must call it exactly once: the attempt loop passes it to the
// key's lane, or releases it when it never gets there.
type CandidateOrder struct {
	List         []*CandidateKey
	Home         string
	Claim        string
	ClaimRelease func()
}

func (o CandidateOrder) candidates() []*CandidateKey { return o.List }

// orderCandidates sorts candidate keys using per-session sticky affinity,
// falling back to globalStrategy -> route.ActiveKey / model sticky fallback, and
// spreading concurrent unbound sessions across healthy keys of the primary provider.
func (s *Scheduler) orderCandidates(
	route *types.AgentModelRoute,
	providers map[string]*types.ProviderConfig,
	reqModel string,
	globalStrategy string,
	ident SessionIdentity,
	claimOpening bool,
) CandidateOrder {
	var candidates []*CandidateKey

	for _, cand := range route.Candidates {
		if cand == nil || !cand.Enabled || cand.KeyLabel == "" {
			continue
		}
		p := providers[cand.Provider]
		if p == nil || !p.Enabled {
			continue
		}

		for _, k := range p.APIKeys {
			if k == nil || k.Label != cand.KeyLabel || !k.Enabled || k.Key == "" {
				continue
			}
			targetModel := cand.TargetModel
			if targetModel == "" {
				targetModel = p.ModelAliases[reqModel]
			}
			if targetModel == "" {
				if rules := adapters.ResolveAdapterRules(p); rules != nil {
					targetModel = rules.ModelAliases[reqModel]
				}
			}
			if targetModel == "" {
				targetModel = reqModel
			}

			candidates = append(candidates, &CandidateKey{
				Provider:        p,
				KeyEntry:        k,
				TargetModel:     targetModel,
				KeyTag:          cand.Provider + ":" + k.Label,
				Weight:          cand.Weight,
				MaxConc:         cand.MaxConc,
				ReasoningEffort: cand.ReasoningEffort,
			})
			break
		}
	}

	strategy := effectiveStrategy(route, globalStrategy)
	if len(route.Candidates) > 1 {
		seen := make(map[string]bool, len(candidates))
		unique := candidates[:0]
		for _, candidate := range candidates {
			id := routeCandidateID(candidate)
			if !seen[id] {
				unique = append(unique, candidate)
				seen[id] = true
			}
		}
		candidates = unique
	}
	if strategy == "batch" {
		for _, candidate := range candidates {
			candidate.lane = candidate.KeyTag + "|model:" + candidate.TargetModel
			if n := candidate.Provider.ModelConcurrency[candidate.TargetModel]; n > 0 {
				candidate.MaxConc = n
			}
		}
	}
	if len(candidates) <= 1 {
		order := CandidateOrder{List: candidates}
		if len(candidates) == 1 && hashesSession(strategy, routeAffinity(route, strategy), ident) {
			order.Home = routeCandidateID(candidates[0])
		}
		return order
	}

	if mode := routeAffinity(route, strategy); hashesSession(strategy, mode, ident) {
		return s.orderStickySession(candidates, route, reqModel, mode, ident)
	}
	if usesRouteOrder(route, strategy) && strategy != "manual" {
		return CandidateOrder{List: s.orderRouteCandidates(candidates, route, strategy, reqModel, ident)}
	}

	switch strategy {
	case "manual":
		// Manual: only active key if present
		if route.ActiveKey != "" {
			for _, c := range candidates {
				if c.KeyTag == route.ActiveKey {
					return CandidateOrder{List: []*CandidateKey{c}}
				}
			}
		}
		return CandidateOrder{List: candidates}

	case "round_robin":
		return CandidateOrder{List: s.orderRoundRobin(candidates, reqModel)}

	case "weighted":
		return CandidateOrder{List: s.orderWeighted(candidates, reqModel)}

	case "least_busy":
		return CandidateOrder{List: s.orderLeastBusy(candidates, reqModel)}

	case "fast":
		return CandidateOrder{List: s.orderFast(candidates)}

	case "sticky_failover":
		fallthrough
	default:
		if route.ActiveKey != "" {
			if reordered, moved := moveCandidateFirst(candidates, route.ActiveKey); moved {
				return CandidateOrder{List: reordered}
			}
		}

		// A sessionless request can reuse the model's last successful source.
		if ident.Key == "" && s.sessionSticky != nil {
			if preferred := s.sessionSticky.GetModelFallback(reqModel); preferred != "" {
				if reordered, moved := moveCandidateFirst(candidates, preferred); moved {
					candidates = reordered
				}
			}
		}

		// Only when the leading key has reached its soft concurrency
		//    cap (or is cooling / over RPM) does traffic move to a sibling. An
		//    uncapped key has room by definition, so it keeps the traffic and its
		//    cache instead of scattering it.
		if !s.candidateHasRoom(candidates[0]) {
			primaryProv := candidates[0].Provider.ID
			for _, c := range candidates[1:] {
				if c.Provider.ID == primaryProv && s.candidateHasRoom(c) {
					if reordered, moved := moveCandidateFirst(candidates, c.KeyTag); moved {
						candidates = reordered
					}
					break
				}
			}
		}

		return s.claimStickyOpening(candidates, claimOpening)
	}
}

func moveCandidateFirst(candidates []*CandidateKey, keyTag string) ([]*CandidateKey, bool) {
	if keyTag == "" {
		return candidates, false
	}
	return moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool { return c.KeyTag == keyTag })
}

func moveMatchingCandidateFirst(candidates []*CandidateKey, matches func(*CandidateKey) bool) ([]*CandidateKey, bool) {
	var active *CandidateKey
	var others []*CandidateKey
	for _, c := range candidates {
		if active == nil && matches(c) {
			active = c
		} else {
			others = append(others, c)
		}
	}
	if active == nil {
		return candidates, false
	}
	return append([]*CandidateKey{active}, others...), true
}

// isCandidateHealthy reports whether c can take a request now: not cooling
// down and within its RPM quota. It deliberately ignores in-flight load, so a
// caller that has just claimed c's lane slot is not refused by its own claim.
// Both RPM probes are non-consuming Allow checks — the consuming TryAcquire
// happens in the attempt walks. Provider.RPMPerKey is the provider's OVERALL
// RPM ceiling (0 = unlimited) shared by all its keys, not a per-key limit, so
// a provider whose window is exhausted marks every one of its keys unhealthy.
func (s *Scheduler) isCandidateHealthy(c *CandidateKey) bool {
	if c == nil || c.Provider == nil || c.KeyEntry == nil {
		return false
	}
	keyID := c.KeyEntry.ID
	if keyID == "" {
		keyID = c.KeyEntry.Label
	}
	if s.cooldowns != nil && s.cooldowns.IsCooledDown(c.Provider.ID, c.TargetModel, keyID) {
		return false
	}
	if s.providerRPMLimiter != nil && c.Provider.RPMPerKey > 0 && !s.providerRPMLimiter.Allow(providerRPMKey(c.Provider.ID), c.Provider.RPMPerKey) {
		return false
	}
	if s.rpmLimiter != nil {
		if rpmLimit := c.KeyEntry.MaxRPM; rpmLimit > 0 && !s.rpmLimiter.Allow(c.KeyTag, rpmLimit) {
			return false
		}
	}
	return true
}

// appendSkipOnce appends msg to skips unless the exact message is already
// recorded. A provider-wide limit is re-hit by every remaining candidate of the
// same provider, and the joined "skipped: ..." message would otherwise repeat
// the entry once per candidate.
func appendSkipOnce(skips []string, msg string) []string {
	for _, s := range skips {
		if s == msg {
			return skips
		}
	}
	return append(skips, msg)
}

// candidateHasRoom reports whether c can take another request without passing
// its soft concurrency cap. A key with no cap (MaxConc == 0) always has room:
// staying on it is exactly what keeps a shared prompt cache warm, so load alone
// must never push traffic off an uncapped key.
func (s *Scheduler) candidateHasRoom(c *CandidateKey) bool {
	if !s.isCandidateHealthy(c) {
		return false
	}
	if c.MaxConc <= 0 {
		return true
	}
	// A request that ordered before this one may not have reached its lane yet.
	return s.candidateLoad(c) < c.MaxConc
}

// anyCandidateCapped reports whether any candidate has a concurrency cap. Without
// one, nothing can fill up, so taking a lane during ordering would be pointless.
func (s *Scheduler) anyCandidateCapped(candidates []*CandidateKey) bool {
	for _, c := range candidates {
		if c != nil && c.MaxConc > 0 {
			return true
		}
	}
	return false
}

// candidateLoad is a candidate's current load: every request that holds one of
// its slots, whether it is still being prepared or already on the wire.
func (s *Scheduler) candidateLoad(c *CandidateKey) int {
	if s == nil || s.lanes == nil || c == nil {
		return 0
	}
	return s.lanes.BusyCount(c.laneTag())
}

// sanitizeHeaders redacts sensitive auth tokens and cleans up headers for observability.
func sanitizeHeaders(h http.Header) map[string]string {
	if h == nil || len(h) == 0 {
		return nil
	}
	res := make(map[string]string, len(h))
	for k, vals := range h {
		if len(vals) == 0 {
			continue
		}
		joined := vals[0]
		if len(vals) > 1 {
			joined = strings.Join(vals, ", ")
		}
		if strings.EqualFold(k, "Authorization") ||
			strings.EqualFold(k, "Proxy-Authorization") ||
			strings.EqualFold(k, "X-Api-Key") ||
			strings.EqualFold(k, "x-goog-api-key") ||
			strings.EqualFold(k, "api-key") ||
			strings.EqualFold(k, "Cookie") ||
			strings.EqualFold(k, "Set-Cookie") ||
			strings.Contains(strings.ToLower(k), "token") ||
			strings.Contains(strings.ToLower(k), "secret") {
			joined = "[REDACTED]"
		} else if !isBenignStandardHeader(k) {
			joined = obs.ScrubString(joined)
		}
		res[k] = joined
	}
	return res
}

func isBenignStandardHeader(k string) bool {
	return strings.EqualFold(k, "Content-Type") ||
		strings.EqualFold(k, "Content-Length") ||
		strings.EqualFold(k, "Accept") ||
		strings.EqualFold(k, "Accept-Encoding") ||
		strings.EqualFold(k, "Connection") ||
		strings.EqualFold(k, "Cache-Control") ||
		strings.EqualFold(k, "Date") ||
		strings.EqualFold(k, "Server") ||
		strings.EqualFold(k, "Transfer-Encoding") ||
		strings.EqualFold(k, "User-Agent")
}

// Dispatch executes the scheduled request with failover, stream peek, and forbiddenAlike.
func (s *Scheduler) Dispatch(
	ctx context.Context,
	endpoint string,
	reqBody []byte,
	reqModel string,
	clientStream bool,
	w http.ResponseWriter,
	r *http.Request,
) (dispatchErr error) {
	reqStart := time.Now()
	hasObs := s.hasObs()
	var traceID string
	var reqHeaders map[string]string
	if hasObs {
		traceID = fmt.Sprintf("req-%d", reqStart.UnixNano())
		if r != nil {
			reqHeaders = sanitizeHeaders(r.Header)
		}
	}

	// Failure bookkeeping lives here so the deferred one-line app.log writer can
	// see the final attempt and every key literal used on the way out.
	var (
		tries          []types.Try
		usedSecrets    []string
		lastStatus     int
		logErrFallback string // human-readable cause when no try carries the text (e.g. all keys skipped)
	)
	defer func() {
		s.logDispatchOutcome(traceID, reqModel, endpoint, lastStatus, tries,
			time.Since(reqStart).Milliseconds(), usedSecrets, logErrFallback, dispatchErr)
	}()

	snap, err := s.configSource.Current(ctx, false)
	if err != nil {
		lastStatus = http.StatusServiceUnavailable
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		msg := err.Error()
		if errors.Is(err, config.ErrConfigNotInitialized) {
			// Never echo the config file path to callers.
			msg = "configuration not initialized: upload or sync a config before serving requests"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"message": msg,
				"type":    "service_unavailable",
			},
		})
		tries = append(tries, s.recordLocalFailure(traceID, endpoint, reqModel, http.StatusServiceUnavailable,
			ReasonConfigUnavailable, msg, clientStream, reqStart, reqHeaders, usedSecrets))
		return err
	}

	category := ""
	if reqModel == "chat" {
		category = "chat"
	}
	route, exists := ResolveRoute(snap.Config, category, reqModel)
	if !exists || !route.Enabled {
		lastStatus = http.StatusNotFound
		msg := fmt.Sprintf("model %q not configured or disabled", reqModel)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"message": msg,
				"type":    "invalid_request_error",
			},
		})
		tries = append(tries, s.recordLocalFailure(traceID, endpoint, reqModel, http.StatusNotFound,
			ReasonModelNotFound, msg, clientStream, reqStart, reqHeaders, usedSecrets))
		return fmt.Errorf("model %s not found", reqModel)
	}

	if route.NoReasoning || route.ForceNonStream {
		if normBody, changed := applyRouteNormalization(reqBody, route.NoReasoning, route.ForceNonStream, false); changed {
			reqBody = normBody
		}
		if route.ForceNonStream {
			clientStream = false
		}
	}

	// The gateway forwards bodies untouched and only swaps the endpoint, so a
	// client dialect no candidate speaks would reach the upstream as a malformed
	// request. Reject it here, before any key is spent, with a message that
	// names the fix (call the other entry point, or declare anthropic_base_url).
	if r != nil {
		if proto := EntryProtocol(r.URL.Path); proto != "" {
			if ok, notes := routeServesEntry(route, snap.Config.Providers, proto, r.URL.Path); !ok && len(notes) > 0 {
				msg := protocolMismatchMessage(reqModel, proto, r.URL.Path, notes)
				lastStatus = http.StatusBadRequest
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"message": msg,
						"type":    "invalid_request_error",
					},
				})

				// Nothing was dialed, but the reason this request never spent a key
				// still belongs in the trace and in the failure log line.
				now := time.Now()
				tries = append(tries, types.Try{
					Attempt:      1,
					Model:        reqModel,
					Status:       http.StatusBadRequest,
					Reason:       ReasonProtocolMismatch,
					Error:        compressErrorText(msg, usedSecrets),
					ErrorSnippet: obs.ScrubStringWithSecrets(msg, usedSecrets...),
				})
				s.recordFinalTrace(types.RequestTrace{
					ID:          traceID,
					Timestamp:   now.Unix(),
					Mode:        "agent",
					Endpoint:    endpoint,
					ReqModel:    reqModel,
					Status:      http.StatusBadRequest,
					Stream:      clientStream,
					TotalMillis: time.Since(reqStart).Milliseconds(),
					ReqHeaders:  reqHeaders,
					Tries:       tries,
				})
				return ErrProtocolUnsupported
			}
			// Filter before ordering so an incompatible provider can't claim a
			// sticky opening or consume an attempt on a mixed route.
			route = routeForProtocol(route, snap.Config.Providers, proto, r.URL.Path)
		}
	}

	// work carries the route's total time limit; ctx remains the client's own.
	totalSec := route.Options().TotalTimeoutSec
	work, stopTotal := totalLimit(ctx, totalSec, reqStart)
	defer stopTotal()

	globalStrategy := snap.Config.Settings.AgentRoutingStrategy
	strategy := effectiveStrategy(route, globalStrategy)
	ident := routeIdentity(r, reqBody, route, strategy)
	ident.started = reqStart
	ident.hourEligible = strategy == "sticky_failover" && route.ActiveKey == "" && routeAffinity(route, strategy) == "auto" &&
		EntryProtocol(endpoint) == ProtoAnthropic && explicitHourSession(ident)
	order := s.orderCandidates(route, snap.Config.Providers, reqModel, globalStrategy, ident, true)
	candidates := order.List
	var openingQueued time.Duration
	sticky := order.Home != ""
	collectHour := sticky && ident.hourEligible
	preferred := ""
	if sticky {
		preferred = routeCandidateID(candidates[0])
	}
	if sticky || (hardChatAdmission(strategy) && s.anyCandidateCapped(candidates)) {
		queueStart := time.Now()
		var err error
		if sticky {
			order.Claim, order.ClaimRelease, err = s.claimStickyRequest(work, candidates, ident.stage)
		} else {
			order.Claim, order.ClaimRelease, err = s.claimOpening(work, candidates, laneQueueWait, true)
		}
		openingQueued = time.Since(queueStart)
		if err != nil {
			switch {
			case ctx.Err() != nil:
			case totalLimitReached(work):
				lastStatus = http.StatusGatewayTimeout
				msg := totalTimeoutMessage(totalSec, "waiting for a source to be free")
				writeTotalTimeout(w, msg)
				tries = append(tries, s.recordLocalFailure(traceID, endpoint, reqModel, lastStatus,
					ReasonTimeout, msg, clientStream, reqStart, reqHeaders, usedSecrets))
				return ErrTotalTimeout
			default:
				lastStatus = http.StatusTooManyRequests
				writeLaneQueueRejection(w, err)
				tries = append(tries, s.recordLocalFailure(traceID, endpoint, reqModel, lastStatus,
					ReasonNoCandidate, err.Error(), clientStream, reqStart, reqHeaders, usedSecrets))
			}
			return err
		}
	}
	if order.ClaimRelease != nil && candidates[0].laneTag() != order.Claim {
		candidates, _ = moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool {
			return c.laneTag() == order.Claim
		})
	}
	// The claim is a real lane slot, taken while ordering so a burst cannot all
	// see the same free slot. The attempt loop reuses it for the claimed key; if
	// this request never reaches that key, the slot is given back on return.
	claimRelease := order.ClaimRelease
	releaseOpeningClaim := func() {
		if claimRelease != nil {
			claimRelease()
			claimRelease = nil
		}
	}
	defer releaseOpeningClaim()
	if len(candidates) == 0 {
		lastStatus = http.StatusServiceUnavailable
		msg := fmt.Sprintf("no candidate keys available for model %q", reqModel)
		if notes := DescribeRouteCandidates(route, snap.Config.Providers); len(notes) > 0 {
			msg += ": " + strings.Join(notes, "; ")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"message": msg,
				"type":    "service_unavailable",
			},
		})
		tries = append(tries, s.recordLocalFailure(traceID, endpoint, reqModel, http.StatusServiceUnavailable,
			ReasonNoCandidate, msg, clientStream, reqStart, reqHeaders, usedSecrets))
		return ErrNoCandidateAvailable
	}

	settings := snap.Config.Settings
	durRateLimit := time.Duration(settings.CooldownRateLimitSec) * time.Second
	if durRateLimit == 0 {
		durRateLimit = 15 * time.Second
	}
	durServerError := time.Duration(settings.CooldownServerErrorSec) * time.Second
	if durServerError == 0 {
		durServerError = 30 * time.Second
	}
	durNetwork := time.Duration(settings.CooldownNetworkErrorSec) * time.Second
	if durNetwork == 0 {
		durNetwork = 15 * time.Second
	}
	durAuth := time.Duration(settings.CooldownAuthErrorSec) * time.Second
	// 0 explicitly disables the 401/402/403 key ban; a negative value is clamped
	// to the same meaning. Schema default (86400) supplies the 24h ban, so an
	// unset field still bans — only an explicit 0 opts out.
	if durAuth < 0 {
		durAuth = 0
	}

	firstByteSec := routeFirstByteSeconds(route, settings.AgentFirstByteTimeoutSec)
	if firstByteSec <= 0 {
		firstByteSec = 120
	}
	durFirstByte := time.Duration(firstByteSec) * time.Second
	client := s.getClient(inferenceHeaderTimeoutSec)
	var stream *streamReply
	if clientStream {
		stream = newStreamReply(ctx, w, s.keepaliveInterval)
		defer stream.stop()
	}

	var attempts []TryAttempt
	var lastErrSnippet string
	// Why candidates were skipped before any upstream attempt. Surfaced when every
	// candidate is unavailable so the client gets a diagnosable error instead of
	// an empty "all candidate keys failed: ".
	var skips []string

	attemptedUpstream := false
	releasedLifecycle := false
	options := route.Options()
	retried := false
	allCandidates := candidates
	rejectedProviders := map[string]bool{}
	for i := 0; i < len(candidates); i++ {
		cand := candidates[i]
		claimed := claimRelease != nil && cand.laneTag() == order.Claim
		releaseIfClaimed := func() {
			if claimed {
				releaseOpeningClaim()
			}
		}
		attemptNumber := len(tries) + 1
		retryDelay := time.Duration(-1)
		scheduleRetry := func(status int, reason, kind, hint string) bool {
			if !sticky || ident.stage == stickyNew || options.DisableFailover || passesErrors(cand) ||
				retried || i != 0 || routeCandidateID(cand) != preferred || releasedLifecycle || work.Err() != nil {
				return false
			}
			delay, ok := stickyRetryDelay(status, reason, kind, hint)
			if deadline, hasDeadline := ctx.Deadline(); hasDeadline && time.Until(deadline) <= delay {
				return false
			}
			if ok {
				retryDelay = delay
			}
			return ok
		}
		if work.Err() != nil || releasedLifecycle || (attemptedUpstream && options.DisableFailover) {
			break
		}

		keyID := cand.KeyEntry.ID
		if keyID == "" {
			keyID = cand.KeyEntry.Label
		}

		// Switching credentials cannot enlarge the same upstream model's context.
		if slices.ContainsFunc(tries, func(tr types.Try) bool {
			return tr.Reason == ReasonContextTooLong && tr.Provider == cand.Provider.ID && tr.Model == cand.TargetModel
		}) {
			releaseIfClaimed()
			continue
		}
		// A provider whose keys answered alike client errors is not asked again in
		// this request; other providers still are (skipAlikeProvider).
		if rejectedProviders[cand.Provider.ID] {
			releaseIfClaimed()
			continue
		}
		// 1. Check cooldown BEFORE acquiring RPM token so cooled-down keys never burn RPM quota
		if s.cooldowns.IsCooledDown(cand.Provider.ID, cand.TargetModel, keyID) {
			releaseIfClaimed()
			skips = append(skips, fmt.Sprintf("%s (cooling down %s)", keyID, s.cooldowns.RemainingFor(cand.Provider.ID, cand.TargetModel, keyID)))
			continue
		}

		// 2. Pre-flight RPM checks: the provider-wide sliding window first (cheap,
		// and one exhausted window stops every key of the provider at once), then
		// the per-key limit. Provider.RPMPerKey is the provider's OVERALL RPM
		// ceiling (0 = unlimited), not a per-key limit — it must never fall back
		// into the key-level check, or N keys would each get the whole-provider
		// ceiling. Both takes return undo tokens: a candidate refused after the
		// provider take (key-level quota, OAuth refresh, request build) hands the
		// provider token back, so attempts that never dial never consume the
		// provider window.
		var releaseProviderRPM, releaseKeyRPM func()
		if cand.Provider != nil && cand.Provider.RPMPerKey > 0 {
			rel, ok := s.providerRPMLimiter.TryAcquireToken(providerRPMKey(cand.Provider.ID), cand.Provider.RPMPerKey)
			if !ok {
				releaseIfClaimed()
				skips = appendSkipOnce(skips, fmt.Sprintf("%s (provider RPM limit)", cand.Provider.ID))
				continue
			}
			releaseProviderRPM = rel
		}
		if rpmLimit := cand.KeyEntry.MaxRPM; rpmLimit > 0 {
			rel, ok := s.rpmLimiter.TryAcquireToken(cand.KeyTag, rpmLimit)
			if !ok {
				releaseIfClaimed()
				// Over quota! Skip key cleanly before dialing upstream and hand the
				// provider token back — this candidate will not make a request.
				if releaseProviderRPM != nil {
					releaseProviderRPM()
				}
				skips = appendSkipOnce(skips, fmt.Sprintf("%s (RPM limit)", keyID))
				continue
			}
			releaseKeyRPM = rel
		}

		var (
			done   bool
			retErr error
		)
		func() {
			defer releaseIfClaimed()
			// Any failure before the request is on the wire gives the RPM tokens
			// back: the sliding windows must count requests that were actually
			// sent, not attempts that never dialed. onWire flips just before the
			// HTTP call; from there the tokens stay (the attempt is real traffic).
			onWire := false
			defer func() {
				if onWire {
					return
				}
				if releaseKeyRPM != nil {
					releaseKeyRPM()
				}
				if releaseProviderRPM != nil {
					releaseProviderRPM()
				}
			}()

			// Admission already accounted for queue time. Preparing the request is not a second wait.

			tryStart := time.Now()
			priorTries := len(tries)

			refresher := s.getOAuthRefresher()
			// Dynamic OAuth token refresh if needed
			if cand.KeyEntry.AuthType == "oauth_device" && refresher != nil {
				if refErr := refresher.EnsureValidToken(work, cand.KeyEntry, ""); refErr != nil {
					if work.Err() != nil {
						return
					}
					lastStatus = http.StatusUnauthorized
					lastErrSnippet = refErr.Error()
					cooldownSec, _ := s.cooldowns.ApplyCooldown(cand.Provider.ID, cand.TargetModel, keyID, http.StatusUnauthorized, durRateLimit, durServerError, durNetwork, durAuth)
					reason, errType := ClassifyFailure(http.StatusUnauthorized, []byte(lastErrSnippet), FailureKindHTTP)
					tries = append(tries, types.Try{
						Attempt:            attemptNumber,
						Provider:           cand.Provider.ID,
						KeyID:              cand.KeyEntry.Label,
						Model:              cand.TargetModel,
						Status:             http.StatusUnauthorized,
						Millis:             time.Since(tryStart).Milliseconds(),
						Reason:             reason,
						ErrType:            errType,
						Error:              compressErrorText(lastErrSnippet, usedSecrets),
						CooldownAppliedSec: cooldownSec,
						ErrorSnippet:       obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
					})
					return
				}
			}

			// Prepare request
			mutatedBody, extraHeaders, upstreamStream, prepErr := s.engine.PrepareRequest(
				endpoint,
				reqBody,
				cand.Provider,
				cand.TargetModel,
				clientStream,
			)
			if prepErr != nil {
				return
			}
			// The route editor lets the operator pin a thinking level per
			// candidate; honour it on the wire instead of only storing it.
			if route.NoReasoning && usesRouteOrder(route, strategy) {
				mutatedBody, _ = applyRouteNormalization(mutatedBody, true, false, true)
			}
			if cand.ReasoningEffort != "" && !route.NoReasoning {
				mutatedBody = applyCandidateReasoning(mutatedBody, cand, cand.Provider, s.reasoningCatalog())
			}
			if (options.MinimumVisionEffort || route.NoReasoning) && usesRouteOrder(route, strategy) &&
				(strategy == "batch" || strategy == "least_busy") {
				mutatedBody = applyBatchThinking(mutatedBody, cand, endpoint, route, s.reasoningCatalog())
			}
			mutatedBody = applyVertexReasoning(mutatedBody, cand, route)

			// Construct URL
			targetURL := upstream.Resolve(cand.Provider, "", endpoint)
			requestBase := cand.Provider.BaseURL
			if strings.HasSuffix(endpoint, "/messages") && cand.Provider.AnthropicBaseURL != "" {
				requestBase = cand.Provider.AnthropicBaseURL
			}

			// cutShort is an attempt the total limit ended before it had the switch
			// wait: the source did nothing wrong, so its key is not rested.
			cutShort := func() bool {
				return totalLimitReached(work) && time.Since(tryStart) < durFirstByte
			}
			attemptCtx, cancelAttempt := context.WithCancelCause(work)
			defer cancelAttempt(nil)
			upReq, reqErr := http.NewRequestWithContext(attemptCtx, http.MethodPost, targetURL, bytes.NewReader(mutatedBody))
			if reqErr != nil {
				return
			}

			rawKey := resolveCandidateKeySecret(cand, refresher)
			if rawKey != "" {
				usedSecrets = append(usedSecrets, rawKey)
			}
			applyUpstreamHeaders(upReq, r, endpoint, cand.Provider, rawKey, extraHeaders)

			// Concurrency tracking: acquire busy slot with MaxConc (guaranteed release via defer)
			queuedMillis := openingQueued.Milliseconds()

			var releaseBusy func()
			if claimRelease != nil && cand.laneTag() == order.Claim {
				// Ordering already took this slot; the attempt inherits it.
				releaseBusy, claimRelease = claimRelease, nil
			} else if hardChatAdmission(strategy) || sticky {
				var ok bool
				releaseBusy, ok = s.lanes.TryAcquireOne(cand.laneTag(), cand.MaxConc)
				if !ok {
					skips = append(skips, fmt.Sprintf("%s (max concurrency)", keyID))
					return
				}
			} else {
				var ok bool
				_, releaseBusy, ok = s.lanes.TryAcquire([]LaneChoice{{Tag: cand.laneTag(), Cap: cand.MaxConc}})
				if !ok {
					skips = append(skips, fmt.Sprintf("%s (waiting requests)", keyID))
					return
				}
			}
			var relOnce sync.Once
			rel := func() { relOnce.Do(releaseBusy) }
			defer rel()

			// Execute HTTP call
			if work.Err() != nil {
				return
			}
			hasFallback := func() bool {
				for _, next := range candidates[i+1:] {
					if ((hardChatAdmission(strategy) || sticky) && s.candidateHasRoom(next)) ||
						(!hardChatAdmission(strategy) && !sticky && s.isCandidateHealthy(next)) {
						return true
					}
				}
				return false
			}
			var fallbackWait time.Duration
			if !options.DisableFailover && hasFallback() {
				fallbackWait = durFirstByte
			}
			stopFirstWait := stopAfter(fallbackWait, func() {
				// A backup that was free when we started may have filled up.
				if (!hardChatAdmission(strategy) && !sticky) || hasFallback() {
					cancelAttempt(ErrFirstByteTimeout)
				}
			})
			defer stopFirstWait()
			var connected atomic.Bool
			upReq = traceConnected(upReq, &connected)
			sendStart := time.Now()
			onWire = true
			attemptedUpstream = true
			upReq, keyBase := upstream.VertexKeyTarget(upReq, requestBase, cand.KeyEntry)
			resp, callErr := upstream.Do(client, upReq, keyBase, rawKey)
			sentMillis := time.Since(sendStart).Milliseconds()
			tryElapsed := time.Since(tryStart).Milliseconds()

			if callErr != nil {
				if cause := context.Cause(attemptCtx); cause != nil {
					callErr = cause
				}
				lastStatus = 504
				lastErrSnippet = callErr.Error()
				kind := classifyTransportError(callErr, ctx)
				reason, errType := ClassifyFailure(504, []byte(lastErrSnippet), kind)
				var cooldownSec int
				if ctx.Err() == nil && !cutShort() && !scheduleRetry(504, reason, kind, "") {
					if kind == FailureKindTimeout {
						cooldownSec = s.cooldowns.applyKeyCooldown(cand.Provider.ID, keyID, durNetwork)
					} else if kind != FailureKindClientAbort {
						cooldownSec, _ = s.cooldowns.ApplyCooldown(cand.Provider.ID, cand.TargetModel, keyID, 504, durRateLimit, durServerError, durNetwork, durAuth)
					}
				}
				if !connected.Load() && kind != FailureKindClientAbort && work.Err() == nil {
					s.skipUnreachableProvider(candidates[i+1:], cand.Provider.ID, rejectedProviders, durNetwork)
				}
				tries = append(tries, types.Try{
					Attempt:            attemptNumber,
					Provider:           cand.Provider.ID,
					KeyID:              cand.KeyEntry.Label,
					Model:              cand.TargetModel,
					Status:             504,
					Millis:             tryElapsed,
					Reason:             reason,
					ErrType:            errType,
					Error:              compressErrorText(lastErrSnippet, usedSecrets),
					CooldownAppliedSec: cooldownSec,
					ErrorSnippet:       obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
				})
				return
			}

			resp.Body = watchUpstreamBody(resp.Body, s.bodyIdleTimeout, cancelAttempt)
			lastStatus = resp.StatusCode
			var tryRespHeaders map[string]string
			if hasObs {
				tryRespHeaders = sanitizeHeaders(resp.Header)
			}

			if resp.StatusCode != http.StatusOK {
				errBytes, _ := io.ReadAll(io.LimitReader(resp.Body, errorBodyLimit(cand, 1024)))
				upstreamMillis := time.Since(sendStart).Milliseconds()
				resp.Body.Close()
				lastErrSnippet = string(errBytes[:min(len(errBytes), 1024)])

				reason, errType := ClassifyFailure(resp.StatusCode, errBytes, FailureKindHTTP)
				var cooldownSec int
				if !passesErrors(cand) && !scheduleRetry(resp.StatusCode, reason, FailureKindHTTP, resp.Header.Get("Retry-After")) {
					cooldownSec = s.applyUpstreamCooldown(route, reqModel, cand, keyID,
						resp.StatusCode, reason, rateLimitHint(resp.Header.Get("Retry-After"), lastErrSnippet), durRateLimit, durServerError, durNetwork, durAuth)
				}

				requestID := ExtractRequestID(resp.Header)

				currAttempt := TryAttempt{
					Provider:     cand.Provider.ID,
					KeyID:        keyID,
					Model:        cand.TargetModel,
					Status:       resp.StatusCode,
					ErrorSnippet: lastErrSnippet,
				}

				tries = append(tries, types.Try{
					Attempt:            attemptNumber,
					Provider:           cand.Provider.ID,
					KeyID:              cand.KeyEntry.Label,
					Model:              cand.TargetModel,
					Status:             resp.StatusCode,
					Millis:             tryElapsed,
					Reason:             reason,
					ErrType:            errType,
					Error:              compressErrorText(lastErrSnippet, usedSecrets),
					RequestID:          requestID,
					CooldownAppliedSec: cooldownSec,
					ErrorSnippet:       obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
					RespHeaders:        tryRespHeaders,
				})

				// pass_errors hands the error to the client as it came; otherwise
				// Magpie forbiddenAlike aborts on a client error, unless another
				// provider can still answer (the keys may lack access, not the request).
				alike := !passesErrors(cand) && CheckForbiddenAlike(attempts, currAttempt, s.cooldowns)
				if alike && skipAlikeProvider(candidates[i+1:], cand.Provider.ID, rejectedProviders) {
					attempts = append(attempts, currAttempt)
					return
				}
				if passesErrors(cand) || alike {
					// Immediate abort: it's a client error, don't burn other keys!
					scrubbedErr := obs.ScrubWithSecrets(errBytes, usedSecrets...)
					if stream != nil {
						stream.stop()
					}
					if stream != nil && stream.committed {
						stream.fail(endpoint, resp.StatusCode, "invalid_request_error", obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...))
					} else {
						if passesErrors(cand) {
							writePassedErrorHeaders(w.Header(), resp.Header)
						} else {
							w.Header().Set("Content-Type", "application/json")
						}
						w.WriteHeader(resp.StatusCode)
						_, _ = w.Write(scrubbedErr)
					}

					totalMillis := time.Since(reqStart).Milliseconds()
					ownMillis := gatewayMillis(totalMillis, queuedMillis, upstreamMillis, tries[:priorTries])
					s.recordFinalTrace(types.RequestTrace{
						ID:             traceID,
						Timestamp:      time.Now().Unix(),
						Mode:           "agent",
						Endpoint:       endpoint,
						ReqModel:       reqModel,
						ServedModel:    cand.TargetModel,
						WinnerProvider: cand.Provider.ID,
						WinnerKey:      cand.KeyEntry.Label,
						Status:         resp.StatusCode,
						Stream:         clientStream,
						OwnMillis:      ownMillis,
						QueuedMillis:   queuedMillis,
						SentMillis:     sentMillis,
						TotalMillis:    totalMillis,
						UpBytes:        len(mutatedBody),
						DownBytes:      len(scrubbedErr),
						ReqHeaders:     reqHeaders,
						Tries:          tries,
					})
					done = true
					retErr = nil
					return
				}

				attempts = append(attempts, currAttempt)
				return
			}

			// refuseOversize answers for a reply longer than the gateway holds.
			refuseOversize := func() {
				lastStatus = http.StatusBadGateway
				lastErrSnippet = adapters.ErrReplyTooLarge.Error()
				tries = append(tries, types.Try{
					Attempt: attemptNumber, Provider: cand.Provider.ID, KeyID: cand.KeyEntry.Label,
					Model: cand.TargetModel, Status: lastStatus, Reason: ReasonBadResponse,
					Millis: time.Since(tryStart).Milliseconds(), RequestID: ExtractRequestID(resp.Header),
					Error: lastErrSnippet, RespHeaders: tryRespHeaders,
				})
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(lastStatus)
				_, _ = w.Write(oversizeReply())
				s.recordFinalTrace(types.RequestTrace{
					ID: traceID, Timestamp: time.Now().Unix(), Mode: "agent", Endpoint: endpoint,
					ReqModel: reqModel, ServedModel: cand.TargetModel, WinnerProvider: cand.Provider.ID,
					WinnerKey: cand.KeyEntry.Label, Status: lastStatus, Stream: clientStream,
					TotalMillis: time.Since(reqStart).Milliseconds(), UpBytes: len(mutatedBody),
					ReqHeaders: reqHeaders, Tries: tries,
				})
				done = true
				retErr = adapters.ErrReplyTooLarge
			}

			// Upstream returned 200 OK!
			// The common path (home, other policy/protocol, or no explicit
			// conversation) adds no body inspection.
			wantsHour := collectHour && order.Home != routeCandidateID(cand)
			// Case A: Streaming request (either client requested stream, or provider is StreamOnly)
			if clientStream || upstreamStream {
				peekOptions := streamPeekOptions{liveThinking: clientStream}
				rules := adapters.ResolveAdapterRules(cand.Provider)
				if rules != nil {
					peekOptions.thoughtMarker = rules.ThoughtTagMarker
					if peekOptions.thoughtMarker == "" && rules.GeminiCompat {
						peekOptions.thoughtMarker = "thought"
					}
				}
				var releasedBytes int
				var lifecycleWriteErr error
				if clientStream && (options.DisableFailover || i == len(candidates)-1) && strings.HasSuffix(endpoint, "/responses") {
					// Responses clients count protocol events toward their idle limit.
					// Once there are no remaining fallbacks, forward an opening
					// event if one is buffered and the model is slow to start.
					peekOptions.releaseAt = reqStart.Add(responsesLifecycleDelay)
					peekOptions.releaseLifecycle = func(p []byte) error {
						stream.begin(cand.Provider.ID, false)
						releasedLifecycle = true
						releasedBytes, lifecycleWriteErr = stream.Write(p)
						return lifecycleWriteErr
					}
				}
				peekRes, peekErr := peekFirstChunk(attemptCtx, resp.Body, peekOptions)
				if clientStream {
					stopFirstWait()
				}
				if cause := context.Cause(attemptCtx); cause != nil {
					peekRes, peekErr = nil, cause
				}
				if clientStream && peekErr == nil {
					// Output is about to start: from here the reply runs as long as it needs.
					stopTotal()
					if cause := context.Cause(attemptCtx); cause != nil {
						peekRes, peekErr = nil, cause
					}
				}

				ttftMillis := time.Since(reqStart).Milliseconds()
				tryTTFT := time.Since(tryStart).Milliseconds()

				recordStreamFailure := func(streamErr error, message, kind string, beforeOutput bool) {
					lastErrSnippet = message
					lastStatus = http.StatusBadGateway
					var framed *streamFailure
					if errors.As(streamErr, &framed) {
						lastStatus = framed.status
						kind = FailureKindHTTP
					}
					if kind == FailureKindTimeout {
						lastStatus = http.StatusGatewayTimeout
					}
					reason, errType := ClassifyFailure(lastStatus, []byte(lastErrSnippet), kind)
					entry := types.Try{
						Attempt:      attemptNumber,
						Model:        cand.TargetModel,
						Status:       lastStatus,
						Millis:       time.Since(tryStart).Milliseconds(),
						TTFTMillis:   tryTTFT,
						Reason:       reason,
						ErrType:      errType,
						Error:        compressErrorText(lastErrSnippet, usedSecrets),
						RequestID:    ExtractRequestID(resp.Header),
						ErrorSnippet: obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
						RespHeaders:  tryRespHeaders,
					}
					if kind != FailureKindClientAbort && ctx.Err() == nil {
						entry.Provider, entry.KeyID = cand.Provider.ID, cand.KeyEntry.Label
						switch {
						case cutShort():
						case beforeOutput && scheduleRetry(lastStatus, reason, kind, resp.Header.Get("Retry-After")):
						case kind == FailureKindTimeout:
							entry.CooldownAppliedSec = s.cooldowns.applyKeyCooldown(cand.Provider.ID, keyID, durNetwork)
						case lastStatus >= 500 && reason != ReasonRateLimited:
							entry.CooldownAppliedSec = s.cooldowns.applyKeyCooldown(cand.Provider.ID, keyID, durServerError)
						default:
							entry.CooldownAppliedSec = s.applyUpstreamCooldown(route, reqModel, cand, keyID,
								lastStatus, reason, rateLimitHint(resp.Header.Get("Retry-After"), lastErrSnippet), durRateLimit, durServerError, durNetwork, durAuth)
						}
					}
					tries = append(tries, entry)
				}

				if peekErr != nil {
					resp.Body.Close()
					message := peekErr.Error()
					if peekRes != nil {
						message = peekRes.ErrorSnippet
					}
					kind := classifyPeekError(peekErr, ctx)
					if lifecycleWriteErr != nil {
						kind = FailureKindClientAbort
					}
					recordStreamFailure(peekErr, message, kind, true)
					return
				}

				// Stream peek succeeded!
				if !clientStream {
					// Client asked for non-stream, but provider was stream_only: aggregate to JSON!
					aggBytes := peekRes.FirstChunk
					var aggErr error
					var usageTracker *StreamUsageTracker
					if hasObs {
						usageTracker = NewStreamUsageTracker(reqStart, ttftMillis)
					}
					var hour *StreamUsageTracker
					if wantsHour {
						hour = usageTracker
						if hour == nil {
							hour = &StreamUsageTracker{}
						}
					}
					if !peekRes.BareJSONPayload {
						var completion streamCompletion
						if !hasObs {
							completion.hourUsage = hour
						}
						completion.usage = usageTracker
						aggBytes, aggErr = adapters.AggregateStreamToJSON(io.TeeReader(peekRes.CombinedBody, &completion))
						if isOversize(aggErr) {
							stopFirstWait()
							resp.Body.Close()
							rel()
							refuseOversize()
							return
						}
						aggErr = completion.result(aggErr)
					}
					upstreamMillis := time.Since(sendStart).Milliseconds()
					stopFirstWait()
					if cause := context.Cause(attemptCtx); cause != nil {
						aggErr = cause
					}
					resp.Body.Close()
					rel()
					if aggErr != nil {
						// A 200 stream that cannot be aggregated into JSON is an
						// unusable body, not a success — record it and fail over.
						recordStreamFailure(aggErr, aggErr.Error(), classifyPeekError(aggErr, ctx), true)
						return
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("X-Routed-Via", cand.Provider.ID)
					w.WriteHeader(http.StatusOK)
					_, writeErr := w.Write(aggBytes)
					s.latency.Record(routeCandidateID(cand), time.Since(tryStart).Milliseconds())
					s.cooldowns.keyAnswered(cand.Provider.ID, keyID)
					if peekRes.BareJSONPayload && hour != nil && !hasObs {
						hour.parseHourUsage(aggBytes)
					}

					totalMillis := time.Since(reqStart).Milliseconds()
					if usageTracker != nil {
						if peekRes.BareJSONPayload {
							if aggMap, ok := usageFields(aggBytes); ok {
								usageTracker.ParseJSON(aggMap)
							}
						}
						usageTracker.Finish()
					}
					if writeErr != nil {
						hour = nil
					}
					s.updateStickyWithUsage(reqModel, ident, route, globalStrategy, cand, order.Home, hour)
					if usageTracker != nil {
						ownMillis := gatewayMillis(totalMillis, queuedMillis, upstreamMillis, tries[:priorTries])
						tries = append(tries, types.Try{
							Attempt:     attemptNumber,
							Provider:    cand.Provider.ID,
							KeyID:       cand.KeyEntry.Label,
							Model:       cand.TargetModel,
							Status:      200,
							Millis:      tryElapsed,
							TTFTMillis:  tryTTFT,
							RespHeaders: tryRespHeaders,
						})
						s.recordFinalTrace(types.RequestTrace{
							ID:                 traceID,
							Timestamp:          time.Now().Unix(),
							Mode:               "agent",
							Endpoint:           endpoint,
							ReqModel:           reqModel,
							ServedModel:        cand.TargetModel,
							WinnerProvider:     cand.Provider.ID,
							WinnerKey:          cand.KeyEntry.Label,
							Status:             200,
							Stream:             clientStream,
							InTokens:           usageTracker.InTokens,
							OutTokens:          usageTracker.OutTokens,
							CacheReadTokens:    usageTracker.CacheReadTokens,
							CacheReadReported:  usageTracker.CacheReadReported,
							CacheWriteTokens:   usageTracker.CacheWriteTokens,
							CacheWrite1hTokens: usageTracker.CacheWrite1hTokens,
							ReasoningTokens:    usageTracker.ReasoningTokens,
							StopReason:         usageTracker.StopReason,
							TTFTMillis:         ttftMillis,
							FlowMillis:         0,
							OwnMillis:          ownMillis,
							QueuedMillis:       queuedMillis,
							SentMillis:         sentMillis,
							TotalMillis:        totalMillis,
							UpBytes:            len(mutatedBody),
							DownBytes:          len(aggBytes),
							ReqHeaders:         reqHeaders,
							Tries:              tries,
						})
					}

					done = true
					retErr = nil
					return
				}

				// Client wants stream, but the upstream ignored stream=true and answered
				// with a plain completion body. Forwarding it under text/event-stream
				// breaks every SSE client, so synthesize a single-chunk SSE stream.
				if peekRes.BareJSONPayload {
					resp.Body.Close()
					rel()
					stream.begin(cand.Provider.ID, false)

					synthBytes := adapters.SynthesizeSSEFromJSON(peekRes.FirstChunk)
					_, synthWriteErr := stream.Write(synthBytes)
					stream.stop()

					totalMillis := time.Since(reqStart).Milliseconds()
					done = true
					retErr = nil

					// Read usage from the original JSON, including fields absent from the synthesized stream.
					var usageTracker *StreamUsageTracker
					if hasObs {
						usageTracker = NewStreamUsageTracker(reqStart, ttftMillis)
						if upstream, ok := usageFields(peekRes.FirstChunk); ok {
							usageTracker.ParseJSON(upstream)
						}
						usageTracker.Finish()
					}
					if synthWriteErr == nil {
						if hasObs {
							tries = append(tries, types.Try{
								Attempt: attemptNumber, Provider: cand.Provider.ID, KeyID: cand.KeyEntry.Label,
								Model: cand.TargetModel, Status: http.StatusOK,
								Millis: time.Since(tryStart).Milliseconds(), TTFTMillis: tryTTFT, RespHeaders: tryRespHeaders,
							})
						}
						s.latency.Record(routeCandidateID(cand), time.Since(tryStart).Milliseconds())
						s.cooldowns.keyAnswered(cand.Provider.ID, keyID)
						hour := usageTracker
						if wantsHour && hour == nil {
							hour = &StreamUsageTracker{}
							hour.parseHourUsage(peekRes.FirstChunk)
						}
						s.updateStickyWithUsage(reqModel, ident, route, globalStrategy, cand, order.Home, hour)
					}
					if usageTracker != nil {
						s.recordFinalTrace(types.RequestTrace{
							ID:                 traceID,
							Timestamp:          time.Now().Unix(),
							Mode:               "agent",
							Endpoint:           endpoint,
							ReqModel:           reqModel,
							ServedModel:        cand.TargetModel,
							WinnerProvider:     cand.Provider.ID,
							WinnerKey:          cand.KeyEntry.Label,
							Status:             http.StatusOK,
							Stream:             true,
							InTokens:           usageTracker.InTokens,
							OutTokens:          usageTracker.OutTokens,
							CacheReadTokens:    usageTracker.CacheReadTokens,
							CacheReadReported:  usageTracker.CacheReadReported,
							CacheWriteTokens:   usageTracker.CacheWriteTokens,
							CacheWrite1hTokens: usageTracker.CacheWrite1hTokens,
							ReasoningTokens:    usageTracker.ReasoningTokens,
							StopReason:         usageTracker.StopReason,
							TTFTMillis:         ttftMillis,
							TotalMillis:        totalMillis,
							UpBytes:            len(mutatedBody),
							DownBytes:          len(synthBytes),
							ReqHeaders:         reqHeaders,
							Tries:              tries,
						})
					} else {
						s.recordFinalTrace(types.RequestTrace{
							ID:             traceID,
							Timestamp:      time.Now().Unix(),
							Mode:           "agent",
							Endpoint:       endpoint,
							ReqModel:       reqModel,
							ServedModel:    cand.TargetModel,
							WinnerProvider: cand.Provider.ID,
							WinnerKey:      cand.KeyEntry.Label,
							Status:         http.StatusOK,
							Stream:         true,
							TTFTMillis:     ttftMillis,
							TotalMillis:    totalMillis,
							UpBytes:        len(mutatedBody),
							DownBytes:      len(synthBytes),
							ReqHeaders:     reqHeaders,
							Tries:          tries,
						})
					}
					return
				}

				// Client wants stream
				anthropicStarted := EntryProtocol(endpoint) == ProtoAnthropic &&
					(bytes.HasPrefix(peekRes.FirstChunk, []byte("event: message_start\n")) || bytes.Contains(peekRes.FirstChunk, []byte("\nevent: message_start\n")))
				stream.begin(cand.Provider.ID, anthropicStarted)

				streamFilter := adapters.NewStreamFilterFromRules(rules)

				// Real-Time SSE Usage & StopReason Tracker (only when obsSink attached)
				var usageTracker *StreamUsageTracker
				if hasObs {
					usageTracker = NewStreamUsageTracker(reqStart, ttftMillis)
					usageTracker.opening.thoughtMarker = peekOptions.thoughtMarker
				}

				downBytes := releasedBytes
				completion := streamCompletion{usage: usageTracker,
					answer: &streamOpening{thoughtMarker: peekOptions.thoughtMarker}}
				var hour *StreamUsageTracker
				if wantsHour {
					hour = usageTracker
					if hour == nil {
						hour = &StreamUsageTracker{}
						completion.hourUsage = hour
					}
				}
				var streamReadErr, clientWriteErr error
				buf := make([]byte, 32*1024)
				for {
					n, readErr := peekRes.CombinedBody.Read(buf)
					streamReadErr = readErr
					if n > 0 {
						rawChunk := buf[:n]
						_, _ = completion.Write(rawChunk)

						writeBytes := rawChunk
						if streamFilter != nil {
							writeBytes = streamFilter.FilterChunk(rawChunk)
						}

						if len(writeBytes) > 0 {
							written, err := stream.Write(writeBytes)
							downBytes += written
							clientWriteErr = err
						}
					}
					if readErr != nil || clientWriteErr != nil || completion.failure != nil || completion.terminal {
						break
					}
				}
				if streamFilter != nil && clientWriteErr == nil {
					flushBytes := streamFilter.Flush()
					if len(flushBytes) > 0 {
						written, err := stream.Write(flushBytes)
						downBytes += written
						clientWriteErr = err
					}
				}
				resp.Body.Close()

				stream.stop()
				if cause := context.Cause(attemptCtx); cause != nil {
					streamReadErr = cause
				}
				upstreamMillis := time.Since(sendStart).Milliseconds()
				streamErr := completion.result(streamReadErr)
				if usageTracker != nil {
					usageTracker.Finish()
				}
				switch {
				case clientWriteErr != nil && completion.failure == nil:
					streamErr = clientWriteErr
					recordStreamFailure(streamErr, streamErr.Error(), FailureKindClientAbort, false)
				case streamErr != nil:
					kind := classifyPeekError(streamErr, ctx)
					if streamErr != errTruncatedStream && kind == FailureKindBadResponse {
						kind = classifyTransportError(streamErr, ctx)
					}
					recordStreamFailure(streamErr, streamErr.Error(), kind, false)
					if kind != FailureKindClientAbort {
						s.forgetStreamAffinity(reqModel, ident, route, strategy, cand, reqStart)
						if completion.failure == nil && ctx.Err() == nil {
							stream.fail(endpoint, lastStatus, "upstream_error", obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...))
						}
					}
				case completion.unanswered():
					// The client has the whole reply already, so there is nothing to
					// switch or append; the source still takes the failure.
					streamErr = errNoAnswer
					recordStreamFailure(streamErr, streamErr.Error(), FailureKindBadResponse, false)
					s.forgetStreamAffinity(reqModel, ident, route, strategy, cand, reqStart)
				default:
					lastStatus = http.StatusOK
					s.latency.Record(routeCandidateID(cand), time.Since(sendStart).Milliseconds())
					s.cooldowns.keyAnswered(cand.Provider.ID, keyID)
					s.updateStickyWithUsage(reqModel, ident, route, globalStrategy, cand, order.Home, hour)
					if hasObs {
						tries = append(tries, types.Try{
							Attempt: attemptNumber, Provider: cand.Provider.ID, KeyID: cand.KeyEntry.Label,
							Model: cand.TargetModel, Status: http.StatusOK,
							Millis: time.Since(tryStart).Milliseconds(), TTFTMillis: tryTTFT, RespHeaders: tryRespHeaders,
						})
					}
				}

				if usageTracker != nil {
					flowMillis := usageTracker.FlowMillis
					totalMillis := time.Since(reqStart).Milliseconds()
					ownMillis := gatewayMillis(totalMillis, queuedMillis, upstreamMillis, tries[:priorTries])
					s.recordFinalTrace(types.RequestTrace{
						ID:                 traceID,
						Timestamp:          time.Now().Unix(),
						Mode:               "agent",
						Endpoint:           endpoint,
						ReqModel:           reqModel,
						ServedModel:        cand.TargetModel,
						WinnerProvider:     cand.Provider.ID,
						WinnerKey:          cand.KeyEntry.Label,
						Status:             lastStatus,
						Stream:             clientStream,
						InTokens:           usageTracker.InTokens,
						OutTokens:          usageTracker.OutTokens,
						CacheReadTokens:    usageTracker.CacheReadTokens,
						CacheReadReported:  usageTracker.CacheReadReported,
						CacheWriteTokens:   usageTracker.CacheWriteTokens,
						CacheWrite1hTokens: usageTracker.CacheWrite1hTokens,
						ReasoningTokens:    usageTracker.ReasoningTokens,
						StopReason:         usageTracker.StopReason,
						TTFTMillis:         ttftMillis,
						FlowMillis:         flowMillis,
						OutputMillis:       usageTracker.outputWindowMillis(),
						OwnMillis:          ownMillis,
						QueuedMillis:       queuedMillis,
						SentMillis:         sentMillis,
						TotalMillis:        totalMillis,
						UpBytes:            len(mutatedBody),
						DownBytes:          downBytes,
						ReqHeaders:         reqHeaders,
						Tries:              tries,
					})
				}
				done = true
				retErr = streamErr
				return
			}

			// Case B: Non-streaming request
			respBody, readErr := readReply(resp.Body)
			upstreamMillis := time.Since(sendStart).Milliseconds()
			stopFirstWait()
			if cause := context.Cause(attemptCtx); cause != nil {
				readErr = cause
			}
			resp.Body.Close()
			if isOversize(readErr) {
				refuseOversize()
				return
			}
			if readErr != nil {
				// Truncated body (connection reset mid-body, malformed JSON): the
				// 200 header alone is not a usable answer. Record it and fail over.
				lastStatus = http.StatusBadGateway
				lastErrSnippet = readErr.Error()
				kind := classifyTransportError(readErr, ctx)
				var cooldownSec int
				if kind == FailureKindTimeout {
					lastStatus = http.StatusGatewayTimeout
					if ctx.Err() == nil && !cutShort() && !scheduleRetry(lastStatus, "", kind, resp.Header.Get("Retry-After")) {
						cooldownSec = s.cooldowns.applyKeyCooldown(cand.Provider.ID, keyID, durNetwork)
					}
				} else if kind != FailureKindClientAbort {
					kind = FailureKindBadResponse
				}
				reason, errType := ClassifyFailure(lastStatus, []byte(lastErrSnippet), kind)
				tries = append(tries, types.Try{
					Attempt:            attemptNumber,
					Provider:           cand.Provider.ID,
					KeyID:              cand.KeyEntry.Label,
					Model:              cand.TargetModel,
					Status:             lastStatus,
					Millis:             time.Since(tryStart).Milliseconds(),
					CooldownAppliedSec: cooldownSec,
					Reason:             reason,
					ErrType:            errType,
					Error:              compressErrorText(lastErrSnippet, usedSecrets),
					RequestID:          ExtractRequestID(resp.Header),
					ErrorSnippet:       obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
					RespHeaders:        tryRespHeaders,
				})
				return
			}

			// A 200 can still be an error the upstream wrote into the body after its
			// headers were out. Read as success it would be returned to the caller as
			// the answer; it fails as the status it names instead.
			if errStatus, errSnippet, kind := nonStreamBodyFailure(respBody, endpoint); kind != "" {
				lastStatus = errStatus
				lastErrSnippet = errSnippet
				reason, errType := ClassifyFailure(errStatus, []byte(errSnippet), kind)
				var cooldownSec int
				if kind == FailureKindHTTP && !passesErrors(cand) && !scheduleRetry(errStatus, reason, kind, resp.Header.Get("Retry-After")) {
					cooldownSec = s.applyUpstreamCooldown(route, reqModel, cand, keyID,
						errStatus, reason, rateLimitHint(resp.Header.Get("Retry-After"), lastErrSnippet), durRateLimit, durServerError, durNetwork, durAuth)
				}
				currAttempt := TryAttempt{
					Provider:     cand.Provider.ID,
					KeyID:        keyID,
					Model:        cand.TargetModel,
					Status:       errStatus,
					ErrorSnippet: errSnippet,
				}
				tries = append(tries, types.Try{
					Attempt:            attemptNumber,
					Provider:           cand.Provider.ID,
					KeyID:              cand.KeyEntry.Label,
					Model:              cand.TargetModel,
					Status:             errStatus,
					Millis:             time.Since(tryStart).Milliseconds(),
					Reason:             reason,
					ErrType:            errType,
					Error:              compressErrorText(errSnippet, usedSecrets),
					RequestID:          ExtractRequestID(resp.Header),
					CooldownAppliedSec: cooldownSec,
					ErrorSnippet:       obs.ScrubStringWithSecrets(errSnippet, usedSecrets...),
					RespHeaders:        tryRespHeaders,
				})

				alike := kind == FailureKindHTTP && !passesErrors(cand) && CheckForbiddenAlike(attempts, currAttempt, s.cooldowns)
				if alike && skipAlikeProvider(candidates[i+1:], cand.Provider.ID, rejectedProviders) {
					attempts = append(attempts, currAttempt)
					return
				}
				if kind == FailureKindHTTP && (passesErrors(cand) || alike) {
					scrubbedErr := obs.ScrubWithSecrets(respBody, usedSecrets...)
					w.Header().Set("Content-Type", "application/json")
					if passesErrors(cand) {
						writePassedErrorHeaders(w.Header(), resp.Header)
						w.Header().Set("Content-Type", "application/json")
					}
					w.WriteHeader(errStatus)
					_, _ = w.Write(scrubbedErr)

					totalMillis := time.Since(reqStart).Milliseconds()
					ownMillis := gatewayMillis(totalMillis, queuedMillis, upstreamMillis, tries[:priorTries])
					s.recordFinalTrace(types.RequestTrace{
						ID:             traceID,
						Timestamp:      time.Now().Unix(),
						Mode:           "agent",
						Endpoint:       endpoint,
						ReqModel:       reqModel,
						ServedModel:    cand.TargetModel,
						WinnerProvider: cand.Provider.ID,
						WinnerKey:      cand.KeyEntry.Label,
						Status:         errStatus,
						Stream:         clientStream,
						OwnMillis:      ownMillis,
						QueuedMillis:   queuedMillis,
						SentMillis:     sentMillis,
						TotalMillis:    totalMillis,
						UpBytes:        len(mutatedBody),
						DownBytes:      len(scrubbedErr),
						ReqHeaders:     reqHeaders,
						Tries:          tries,
					})
					done = true
					retErr = nil
					return
				}

				if kind == FailureKindHTTP {
					attempts = append(attempts, currAttempt)
				}
				return
			}

			var upstreamBody []byte
			if wantsHour {
				upstreamBody = respBody
			}
			transformed, transErr := s.engine.TransformNonStreamResponse(endpoint, respBody, cand.Provider, reqModel)
			if transErr == nil {
				respBody = transformed
			}

			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Routed-Via", cand.Provider.ID)
			w.WriteHeader(http.StatusOK)
			_, writeErr := w.Write(respBody)

			s.latency.Record(routeCandidateID(cand), time.Since(tryStart).Milliseconds())
			s.cooldowns.keyAnswered(cand.Provider.ID, keyID)
			var hour *StreamUsageTracker
			if wantsHour && !hasObs {
				hour = &StreamUsageTracker{}
				hour.parseHourUsage(upstreamBody)
			}
			var usageTracker *StreamUsageTracker
			if hasObs {
				usageTracker = NewStreamUsageTracker(reqStart, tryElapsed)
				if respMap, ok := usageFields(respBody); ok {
					usageTracker.ParseJSON(respMap)
				}
				if wantsHour {
					hour = usageTracker
					if len(respBody) != len(upstreamBody) || len(respBody) > 0 && &respBody[0] != &upstreamBody[0] {
						hour = &StreamUsageTracker{}
						hour.parseHourUsage(upstreamBody)
					}
				}
				usageTracker.Finish()
			}
			if writeErr != nil {
				hour = nil
			}
			s.updateStickyWithUsage(reqModel, ident, route, globalStrategy, cand, order.Home, hour)
			if usageTracker != nil {
				totalMillis := time.Since(reqStart).Milliseconds()
				ownMillis := gatewayMillis(totalMillis, queuedMillis, upstreamMillis, tries[:priorTries])
				tries = append(tries, types.Try{
					Attempt:     attemptNumber,
					Provider:    cand.Provider.ID,
					KeyID:       cand.KeyEntry.Label,
					Model:       cand.TargetModel,
					Status:      200,
					Millis:      tryElapsed,
					TTFTMillis:  tryElapsed,
					RespHeaders: tryRespHeaders,
				})
				s.recordFinalTrace(types.RequestTrace{
					ID:                 traceID,
					Timestamp:          time.Now().Unix(),
					Mode:               "agent",
					Endpoint:           endpoint,
					ReqModel:           reqModel,
					ServedModel:        cand.TargetModel,
					WinnerProvider:     cand.Provider.ID,
					WinnerKey:          cand.KeyEntry.Label,
					Status:             200,
					Stream:             clientStream,
					InTokens:           usageTracker.InTokens,
					OutTokens:          usageTracker.OutTokens,
					CacheReadTokens:    usageTracker.CacheReadTokens,
					CacheReadReported:  usageTracker.CacheReadReported,
					CacheWriteTokens:   usageTracker.CacheWriteTokens,
					CacheWrite1hTokens: usageTracker.CacheWrite1hTokens,
					ReasoningTokens:    usageTracker.ReasoningTokens,
					StopReason:         usageTracker.StopReason,
					TTFTMillis:         tryElapsed,
					FlowMillis:         0,
					OwnMillis:          ownMillis,
					QueuedMillis:       queuedMillis,
					SentMillis:         sentMillis,
					TotalMillis:        totalMillis,
					UpBytes:            len(mutatedBody),
					DownBytes:          len(respBody),
					ReqHeaders:         reqHeaders,
					Tries:              tries,
				})
			}

			done = true
			retErr = nil
		}()

		if done {
			return retErr
		}
		if hardChatAdmission(strategy) && !options.DisableFailover && !releasedLifecycle &&
			len(tries) >= attemptNumber && tries[len(tries)-1].Status == http.StatusTooManyRequests {
			releaseOpeningClaim()
			queueStart := time.Now()
			next, err := s.claimRateLimitFallback(work, candidates, tries, laneQueueWait, openingQueued)
			openingQueued += time.Since(queueStart)
			if next.ClaimRelease == nil {
				if err != nil && work.Err() == nil {
					setRetryAfter(w, time.Second)
				}
				break
			}
			candidates, order.Claim, claimRelease = next.List, next.Claim, next.ClaimRelease
			i = -1
			continue
		}
		if retryDelay >= 0 {
			retried = true
			timer := time.NewTimer(retryDelay)
			select {
			case <-work.Done():
				timer.Stop()
			case <-timer.C:
				queueStart := time.Now()
				order.Claim, claimRelease = s.waitStickySource(work, cand, stickyNextTurn.wait())
				openingQueued += time.Since(queueStart)
				if claimRelease != nil {
					i--
				}
			}
		}
	}

	// All attempts failed
	if len(tries) > 0 {
		allAuthFailed := true
		for _, tr := range tries {
			if tr.Reason != ReasonAuthInvalid {
				allAuthFailed = false
				break
			}
		}
		if allAuthFailed {
			if trigger, ok := s.configSource.(interface{ TriggerAllKeysFailed(ctx context.Context) }); ok {
				trigger.TriggerAllKeysFailed(ctx)
			}
		}
	}

	if stream != nil {
		stream.stop()
	}
	clientErr := ctx.Err()
	status := lastStatus
	if status == 0 {
		status = http.StatusBadGateway
	}
	// Every candidate was skipped locally (all keys cooling down, RPM-capped,
	// disabled) — nothing was ever dialed, so this is our own admission decision,
	// not an upstream failure. 502 says "the upstream broke"; 503 says "try again
	// shortly", which is the truth and matches the no-candidates branch above.
	// Clients retry a 503 and stop retrying a 502.
	if len(tries) == 0 && len(skips) > 0 {
		status = http.StatusServiceUnavailable
	}
	problemType := "upstream_error"
	if clientErr == nil && s.exhaustedQuota(w, allCandidates) {
		status = http.StatusTooManyRequests
	}
	if status == http.StatusTooManyRequests {
		problemType = "rate_limit_error"
	}
	expired := clientErr == nil && totalLimitReached(work)
	if expired {
		status, problemType = http.StatusGatewayTimeout, "upstream_error"
	}
	lastStatus = status // keep the failure log line in step with what the client saw
	reason := lastErrSnippet
	if reason == "" && len(skips) > 0 {
		reason = "skipped: " + strings.Join(skips, "; ")
	}
	logErrFallback = reason
	// Every candidate was skipped before dialing (all keys cooling down, RPM
	// capped, disabled). Without a synthetic Try the trace and the usage ledger
	// carry tries=0 and no reason, leaving the console's error analysis unable
	// to explain a 502 that is purely a local admission decision.
	if len(tries) == 0 {
		tries = append(tries, types.Try{
			Status: status,
			Reason: ReasonNoCandidate,
			Error:  compressErrorText(reason, usedSecrets),
		})
	}
	message := "all candidate keys failed: " + obs.ScrubStringWithSecrets(reason, usedSecrets...)
	if expired {
		message = totalTimeoutMessage(totalSec, "")
	}
	if clientErr == nil {
		if stream != nil && stream.committed {
			stream.fail(endpoint, status, problemType, message)
		} else {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"message": message, "type": problemType},
			})
		}
	}

	s.recordFinalTrace(types.RequestTrace{
		ID:           traceID,
		Timestamp:    time.Now().Unix(),
		Mode:         "agent",
		Endpoint:     endpoint,
		ReqModel:     reqModel,
		Status:       status,
		Stream:       clientStream,
		QueuedMillis: openingQueued.Milliseconds(),
		TotalMillis:  time.Since(reqStart).Milliseconds(),
		ReqHeaders:   reqHeaders,
		Tries:        tries,
	})
	if clientErr != nil {
		return clientErr
	}
	return ErrAllRetriesExhausted
}

func (s *Scheduler) updateStickyKey(reqModel string, ident SessionIdentity, route *types.AgentModelRoute, globalStrategy string, cand *CandidateKey, home string) {
	s.updateStickyWithUsage(reqModel, ident, route, globalStrategy, cand, home, nil)
}

func (s *Scheduler) updateStickyWithUsage(reqModel string, ident SessionIdentity, route *types.AgentModelRoute, globalStrategy string, cand *CandidateKey, home string, usage *StreamUsageTracker) {
	if route == nil || cand == nil || s.sessionSticky == nil {
		return
	}
	strategy := effectiveStrategy(route, globalStrategy)
	mode := routeAffinity(route, strategy)
	if mode == "off" {
		return
	}
	if hashesSession(strategy, mode, ident) {
		key := makeStickyCompositeKey(routeAffinityKey(reqModel, mode), ident.Key, ident.AgentID)
		tag := routeCandidateID(cand)
		if tag == home {
			started := ident.started
			if started.IsZero() {
				started = s.sessionSticky.nowFunc()
			}
			s.sessionSticky.overflow.forgetUnlessNewer(key, "", started, true)
		} else {
			if mode == "auto" && explicitHourSession(ident) {
				s.sessionSticky.overflow.setWith(key, tag, ident.started, func(old *hourPrefix, now time.Time) *hourPrefix {
					return old.after(reqModel, ident, cand, usage, now)
				})
			} else {
				s.sessionSticky.overflow.set(key, tag)
			}
		}
		return
	}
	if usesRouteOrder(route, strategy) && strategy != "manual" {
		model := routeAffinityKey(reqModel, mode)
		if ident.Key != "" {
			s.sessionSticky.Set(model, ident.Key, ident.AgentID, routeCandidateID(cand))
		}
		if mode == "auto" && ident.AgentID == "" && ident.PrefixKey != "" {
			s.sessionSticky.SetPrefix(model, ident.PrefixKey, routeCandidateID(cand))
		}
		return
	}
	if strategy != "sticky_failover" {
		return
	}
	s.sessionSticky.SetModelFallback(reqModel, cand.KeyTag)
}

// Forget this conversation's failed binding, preserving another request's
// newer success and the independent bindings of its subagents.
func (s *Scheduler) forgetStreamAffinity(model string, ident SessionIdentity, route *types.AgentModelRoute, strategy string, cand *CandidateKey, started time.Time) {
	mode := routeAffinity(route, strategy)
	if s.sessionSticky == nil || mode == "off" {
		return
	}
	tag := cand.KeyTag
	if hashesSession(strategy, mode, ident) {
		key := makeStickyCompositeKey(routeAffinityKey(model, mode), ident.Key, ident.AgentID)
		s.sessionSticky.overflow.forget(key, routeCandidateID(cand), started)
		return
	}
	if usesRouteOrder(route, strategy) && strategy != "manual" {
		model, tag = routeAffinityKey(model, mode), routeCandidateID(cand)
	}
	if ident.Key != "" {
		s.sessionSticky.sessions.forget(makeStickyCompositeKey(model, ident.Key, ident.AgentID), tag, started)
	}
	if mode == "auto" && ident.PrefixKey != "" && ident.AgentID == "" {
		s.sessionSticky.prefixes.forget(makePrefixKey(model, ident.PrefixKey), tag, started)
	}
}

func (s *Scheduler) hasObs() bool {
	s.mu.Lock()
	sink := s.obsSink
	s.mu.Unlock()
	if sink == nil {
		return false
	}
	return true
}

func (s *Scheduler) recordFinalTrace(trace types.RequestTrace) {
	s.mu.Lock()
	sink := s.obsSink
	s.mu.Unlock()
	if sink != nil {
		sink.RecordRequest(trace)
	}
}

// recordLocalFailure records a request the gateway rejected before dialing any
// upstream: no usable config, model not configured, no candidate key left.
// These used to exist only in app.log, so the console's recent-requests and
// error-analysis panels silently omitted them — and "model X is not configured"
// is exactly the client error an operator needs to see there.
//
// The synthetic Try carries the reason but no provider/key, which marks it as a
// local decision rather than an upstream attempt (per-key health stats ignore it).
// It is returned so the caller can append it to its own tries slice and keep the
// deferred app.log line in step with the trace.
func (s *Scheduler) recordLocalFailure(
	traceID, endpoint, reqModel string,
	status int,
	reason, message string,
	stream bool,
	start time.Time,
	reqHeaders map[string]string,
	usedSecrets []string,
) types.Try {
	msg := message
	if msg == "" {
		msg = reason
	}
	try := types.Try{
		Status: status,
		Reason: reason,
		Error:  compressErrorText(msg, usedSecrets),
	}
	s.recordFinalTrace(types.RequestTrace{
		ID:          traceID,
		Timestamp:   time.Now().Unix(),
		Mode:        "agent",
		Endpoint:    endpoint,
		ReqModel:    reqModel,
		Status:      status,
		Stream:      stream,
		TotalMillis: time.Since(start).Milliseconds(),
		ReqHeaders:  reqHeaders,
		Tries:       []types.Try{try},
	})
	return try
}

// logDispatchOutcome writes exactly one app.log line when the request ended in
// failure (non-nil error, or any Try with status >= 400 / == 0). Successful
// single-attempt requests stay silent so the log is a failure ledger rather
// than a copy of the traffic. Consecutive same-(provider,key,reason) failures
// are intentionally not aggregated here — the usage ledger does that.
func (s *Scheduler) logDispatchOutcome(
	traceID, reqModel, endpoint string,
	lastStatus int,
	tries []types.Try,
	totalMillis int64,
	usedSecrets []string,
	fallbackErr string,
	dispatchErr error,
) {
	failed := dispatchErr != nil
	for _, tr := range tries {
		if tr.Status >= 400 || tr.Status == 0 {
			failed = true
			break
		}
	}
	if !failed {
		return
	}

	// The line describes the LAST FAILURE, not the last attempt: on a successful
	// failover the final try succeeded, so reading it would print reason=- and
	// hide the very thing the operator is looking for (why did the first key
	// fail?). When a later try did succeed, that is appended so the line also
	// answers "did the client get an answer?".
	var last types.Try
	for i := len(tries) - 1; i >= 0; i-- {
		if tries[i].Status >= 400 || tries[i].Status == 0 {
			last = tries[i]
			break
		}
	}
	status := lastStatus
	if status == 0 && last.Status != 0 {
		status = last.Status
	}
	errText := last.Error
	if errText == "" {
		errText = last.ErrorSnippet
	}
	if errText == "" {
		errText = fallbackErr
	}
	if errText == "" && dispatchErr != nil {
		errText = dispatchErr.Error()
	}
	errText = obs.ScrubStringWithSecrets(CompressError([]byte(errText), DefaultErrorTextMax), usedSecrets...)
	if errText == "" {
		errText = "-"
	}

	// The prefix fields describe the LAST FAILURE, so on a recovered request
	// `status=` would print 200 next to that failure's reason, reading like
	// "200 quota_exhausted" (observed 2026-11-27, and any alert keyed on
	// reason counts a healthy request as a quota event). Print the failure's
	// own status in that case and keep the client's status in the suffix.
	lineStatus := status
	if lastStatus >= 200 && lastStatus < 300 && last.Status != 0 {
		lineStatus = last.Status
	}

	line := fmt.Sprintf(
		"req=%s model=%s endpoint=%s status=%d reason=%s err_type=%s provider=%s key=%s tries=%d ms=%d err=%s",
		logField(traceID, 128),
		logField(reqModel, 128),
		logField(endpoint, 128),
		lineStatus,
		logField(last.Reason, maxErrTypeLen),
		logField(last.ErrType, maxErrTypeLen),
		logField(last.Provider, 64),
		logField(last.KeyID, 64),
		len(tries),
		totalMillis,
		errText,
	)
	// Fallbacks exhausted (no candidate was ever attempted) carry their reason
	// only in fallbackErr, so reason/err_type print "-". Name the skips so the
	// line still explains itself: every key cooling down, RPM-capped, etc.
	if last.Reason == "" && fallbackErr != "" {
		line += " note=" + logField(obs.ScrubStringWithSecrets(CompressError([]byte(fallbackErr), DefaultErrorTextMax), usedSecrets...), 512)
	}
	// A failure followed by a successful failover: the client got 200, and the
	// log says so rather than reading like a total failure.
	if lastStatus >= 200 && lastStatus < 300 && len(tries) > 0 {
		if final := tries[len(tries)-1]; final.Status >= 200 && final.Status < 300 {
			line += fmt.Sprintf(" client_status=%d recovered_by=%s/%s", lastStatus, logField(final.Provider, 64), logField(final.KeyID, 64))
		}
	}
	log.Printf("%s", obs.ScrubStringWithSecrets(line, usedSecrets...))
}
