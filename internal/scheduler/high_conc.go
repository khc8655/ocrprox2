package scheduler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/khc8655/llmproxy2/internal/adapters"
	"github.com/khc8655/llmproxy2/internal/obs"
	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/upstream"
)

const (
	ewmaAlpha          = 0.30
	maxLatencyEntries  = 4096
	defaultMaxConcWait = 300 * time.Second
	ocrRPMMaxWait      = 5 * time.Second
)

// laneQueueWait bounds how long a request waits for a lane at its
// max_concurrency to free a slot before giving up on the whole route. A variable
// so tests can shrink it; zero or negative means wait until the request budget
// runs out.
var laneQueueWait = defaultMaxConcWait

// LatencyTracker records smoothed EWMA latencies (ms) per key and upstream model
// to power Magpie-style "fast" adaptive routing under high concurrency.
type LatencyTracker struct {
	mu      sync.RWMutex
	samples map[string]float64
}

// NewLatencyTracker creates an EWMA LatencyTracker.
func NewLatencyTracker() *LatencyTracker {
	return &LatencyTracker{
		samples: make(map[string]float64),
	}
}

// Record updates the EWMA latency for keyTag with elapsedMs (>= 1).
func (lt *LatencyTracker) Record(keyTag string, elapsedMs int64) {
	if lt == nil || keyTag == "" {
		return
	}
	v := float64(elapsedMs)
	if v < 1 {
		v = 1
	}

	lt.mu.Lock()
	defer lt.mu.Unlock()

	if prev, ok := lt.samples[keyTag]; ok {
		lt.samples[keyTag] = ewmaAlpha*v + (1-ewmaAlpha)*prev
		return
	}
	if len(lt.samples) >= maxLatencyEntries {
		// Evict one arbitrary entry to keep bounded memory footprint
		for k := range lt.samples {
			delete(lt.samples, k)
			break
		}
	}
	lt.samples[keyTag] = v
}

// Get returns the smoothed EWMA latency in ms and whether a sample exists.
func (lt *LatencyTracker) Get(keyTag string) (float64, bool) {
	if lt == nil || keyTag == "" {
		return 0, false
	}
	lt.mu.RLock()
	defer lt.mu.RUnlock()
	v, ok := lt.samples[keyTag]
	return v, ok
}

// IsSaturated returns true if candidate c specifies a positive MaxConc and
// its current active (busy + waiting) count meets or exceeds MaxConc.
func (s *Scheduler) isCandidateSaturated(c *CandidateKey) bool {
	if c == nil || c.MaxConc <= 0 || s.lanes == nil {
		return false
	}
	return s.lanes.ActiveCount(c.laneTag()) >= c.MaxConc
}

// partitionFreeCandidates moves unsaturated candidates (ActiveCount < MaxConc)
// ahead of saturated ones while preserving relative strategy order in each group.
func (s *Scheduler) partitionFreeCandidates(candidates []*CandidateKey) []*CandidateKey {
	if len(candidates) <= 1 || s.lanes == nil {
		return candidates
	}
	var free, busy []*CandidateKey
	for _, c := range candidates {
		if s.isCandidateSaturated(c) {
			busy = append(busy, c)
		} else {
			free = append(free, c)
		}
	}
	if len(free) == 0 || len(busy) == 0 {
		return candidates
	}
	return append(free, busy...)
}

// orderRoundRobin rotates candidates using per-model cursor and partitions free slots first.
func (s *Scheduler) orderRoundRobin(candidates []*CandidateKey, modelKey string) []*CandidateKey {
	n := len(candidates)
	s.mu.Lock()
	idx := s.rrIndex[modelKey]
	s.rrIndex[modelKey] = (idx + 1) % n
	s.mu.Unlock()

	reordered := make([]*CandidateKey, n)
	for i := 0; i < n; i++ {
		reordered[i] = candidates[(idx+i)%n]
	}
	return s.partitionFreeCandidates(reordered)
}

// orderWeighted selects the starting candidate using Nginx-style smooth weighted
// round-robin. Cooling candidates stay out of the round and free slots go first.
func (s *Scheduler) orderWeighted(candidates []*CandidateKey, modelKey string) []*CandidateKey {
	n := len(candidates)
	weights := make([]int, n)
	totalWeight := 0
	for i, c := range candidates {
		if s.cooldowns != nil && c.KeyEntry != nil {
			keyID := c.KeyEntry.ID
			if keyID == "" {
				keyID = c.KeyEntry.Label
			}
			if s.cooldowns.IsCooledDown(c.Provider.ID, c.TargetModel, keyID) {
				continue
			}
		}
		w := c.Weight
		if w <= 0 && c.KeyEntry != nil && c.KeyEntry.Weight > 0 {
			w = c.KeyEntry.Weight
		}
		if w <= 0 {
			w = 1
		}
		if w > 1000 {
			w = 1000
		}
		weights[i] = w
		totalWeight += w
	}
	if totalWeight == 0 {
		return candidates
	}

	s.mu.Lock()
	if s.swrrCurrent == nil {
		s.swrrCurrent = make(map[string]map[string]int)
	}
	curMap, ok := s.swrrCurrent[modelKey]
	if !ok {
		curMap = make(map[string]int, n)
		s.swrrCurrent[modelKey] = curMap
	}

	bestIdx := 0
	bestScore := -1 << 30
	for i, c := range candidates {
		if weights[i] == 0 {
			continue
		}
		cur := curMap[c.KeyTag] + weights[i]
		curMap[c.KeyTag] = cur
		if cur > bestScore {
			bestScore = cur
			bestIdx = i
		}
	}
	curMap[candidates[bestIdx].KeyTag] -= totalWeight
	s.mu.Unlock()

	reordered := make([]*CandidateKey, n)
	for i := 0; i < n; i++ {
		reordered[i] = candidates[(bestIdx+i)%n]
	}
	return s.partitionFreeCandidates(reordered)
}

// orderLeastBusy sorts a stable load snapshot, rotating ties via rrIndex.
func (s *Scheduler) orderLeastBusy(candidates []*CandidateKey, modelKey string) []*CandidateKey {
	n := len(candidates)
	s.mu.Lock()
	idx := s.rrIndex[modelKey]
	s.rrIndex[modelKey] = (idx + 1) % n
	s.mu.Unlock()

	rotated := make([]*CandidateKey, n)
	for i := range rotated {
		rotated[i] = candidates[(idx+i)%n]
	}
	load := s.lanes.Snapshot()
	sort.SliceStable(rotated, func(i, j int) bool {
		ci, cj := rotated[i], rotated[j]
		si, sj := candidateLoadSnapshot(ci, load), candidateLoadSnapshot(cj, load)
		fullI, fullJ := ci.MaxConc > 0 && si >= ci.MaxConc, cj.MaxConc > 0 && sj >= cj.MaxConc
		if fullI != fullJ {
			return !fullI
		}
		if ci.MaxConc > 0 && cj.MaxConc > 0 {
			li, lj := float64(si)/float64(ci.MaxConc), float64(sj)/float64(cj.MaxConc)
			if li != lj {
				return li < lj
			}
		}
		return si < sj
	})
	return rotated
}

func candidateLoadSnapshot(c *CandidateKey, snapshot map[string]Lane) int {
	lane := snapshot[c.laneTag()]
	return lane.Busy + lane.Waiting
}

// orderFast snapshots load and latency before sorting so a concurrent release
// or metric update cannot change the ordering during a comparison.
func (s *Scheduler) orderFast(candidates []*CandidateKey) []*CandidateKey {
	type ranked struct {
		candidate *CandidateKey
		active    int
		full      bool
		latency   float64
		measured  bool
	}
	load := s.lanes.Snapshot()
	ranks := make([]ranked, len(candidates))
	for i, c := range candidates {
		active := candidateLoadSnapshot(c, load)
		latency, measured := s.latency.Get(routeCandidateID(c))
		ranks[i] = ranked{c, active, c.MaxConc > 0 && active >= c.MaxConc, latency, measured}
	}
	sort.SliceStable(ranks, func(i, j int) bool {
		a, b := ranks[i], ranks[j]
		if a.full != b.full {
			return !a.full
		}
		if a.measured != b.measured {
			return !a.measured
		}
		if a.measured && a.latency != b.latency {
			return a.latency < b.latency
		}
		return a.active < b.active
	})
	sorted := make([]*CandidateKey, len(ranks))
	for i, r := range ranks {
		sorted[i] = r.candidate
	}
	return sorted
}

// withDimensions pins the vector length of an embedding request. Vectors of
// different lengths cannot share an index, so the route's value replaces whatever
// the client asked for. A body that is not a JSON object goes through unchanged.
func withDimensions(body []byte, dimensions int) []byte {
	var payload map[string]json.RawMessage
	if json.Unmarshal(body, &payload) != nil || payload == nil {
		return body
	}
	payload["dimensions"] = json.RawMessage(strconv.Itoa(dimensions))
	out, err := json.Marshal(payload)
	if err != nil {
		return body
	}
	return adapters.KeepOriginal(body, out)
}

// ResolveRoute resolves an AgentModelRoute from unified AgentModels first, falling back
// seamlessly to legacy KBModels for the 4 fixed slots (chat, embedding, reranker, ocr).
// For embedding/reranker, a concrete reqModel (e.g. "bge-m3") also filters matching
// candidates inside the category slot when no standalone AgentModels[reqModel] entry exists.
func ResolveRoute(cfg *types.ProxyConfig, category, reqModel string) (*types.AgentModelRoute, bool) {
	if cfg == nil {
		return nil, false
	}
	if reqModel != "" {
		if r, ok := cfg.AgentModels[reqModel]; ok && r != nil && r.Enabled && len(r.Candidates) > 0 {
			return r, true
		}
	}

	if category == "" {
		category = reqModel
	}
	if category != "" {
		if r, ok := cfg.AgentModels[category]; ok && r != nil && r.Enabled && len(r.Candidates) > 0 {
			if reqModel != "" && reqModel != category {
				var matched []*types.RouteCandidate
				for _, c := range r.Candidates {
					if c != nil && c.Enabled && c.TargetModel == reqModel {
						matched = append(matched, c)
					}
				}
				if len(matched) > 0 {
					cloned := *r
					cloned.Candidates = matched
					return &cloned, true
				}
				return nil, false
			}
			return r, true
		}
	}

	// Backward-compatible fallback to legacy cfg.KBModels[category]
	kbList, ok := cfg.KBModels[category]
	if !ok || len(kbList) == 0 {
		return nil, false
	}

	var cands []*types.RouteCandidate
	for _, kc := range kbList {
		if kc == nil || !kc.Enabled {
			continue
		}
		if reqModel != "" && reqModel != category && (category == "embedding" || category == "reranker") {
			if kc.Model != reqModel {
				continue
			}
		}
		cands = append(cands, &types.RouteCandidate{
			Provider:    kc.Provider,
			KeyLabel:    kc.KeyLabel,
			TargetModel: kc.Model,
			Enabled:     true,
			Weight:      1,
			MaxConc:     kc.MaxConc,
		})
	}
	if len(cands) == 0 {
		return nil, false
	}

	return &types.AgentModelRoute{
		Enabled:         true,
		RoutingStrategy: "round_robin",
		NoReasoning:     category == "chat",
		ForceNonStream:  category == "chat",
		Candidates:      cands,
	}, true
}

func applyRouteNormalization(body []byte, noReasoning, forceNonStream, keepDisabledToggle bool) ([]byte, bool) {
	if (!noReasoning && !forceNonStream) || len(body) == 0 {
		return body, false
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		return body, false
	}
	changed := false
	if noReasoning {
		changed = adapters.StripThinkingControls(m, keepDisabledToggle)
	}
	if forceNonStream {
		if st, ok := m["stream"].(bool); ok && st {
			m["stream"] = false
			changed = true
		}
	}
	if !changed {
		return body, false
	}
	out, err := json.Marshal(m)
	if err != nil {
		return body, false
	}
	return adapters.KeepOriginal(body, out), true
}

// EndpointRequestSpec configures unified scheduling for specialized non-streaming
// endpoints (/v1/ocr, /v1/embeddings, /v1/rerank) so they share Scheduler's
// routing strategies, cooldowns, RPM/concurrency tracking, OAuth, and observability.
type EndpointRequestSpec struct {
	Endpoint      string
	Category      string // "ocr" | "embedding" | "reranker" | "chat"
	ReqModel      string
	TraceMode     string // "kb" | "agent"
	RawBody       []byte
	ForceStrategy string // optional fallback strategy if route does not specify one (e.g. "round_robin")
	TimeoutSec    int    // optional per-request timeout (defaults to settings or 60s)
	// QueueWait bounds how long this request waits for a lane at its max_concurrency
	// when every candidate is full; zero uses laneQueueWait.
	QueueWait time.Duration
	// BuildRequest turns the route-normalized body into the upstream call. The body
	// argument is RawBody after applyRouteNormalization, not the caller's slice, so a
	// builder cannot silently resurrect the thinking controls the route asked to drop.
	BuildRequest func(cand *CandidateKey, body []byte) (targetURL string, reqBody []byte, extraHeaders map[string]string, err error)
	// TransformBody may reject an unusable success response before it is sent to the client.
	TransformBody func(cand *CandidateKey, respBody []byte) ([]byte, error)
}

// ExecuteEndpoint executes an EndpointRequestSpec through the unified Scheduler:
// candidate ordering (round_robin/weighted/least_busy/fast/sticky_failover/manual),
// RPM & cooldown guards, forbiddenAlike detection, OAuth refresh, latency tracking,
// X-Routed-Via / X-Fallback-Attempts / X-Fallback-Trail headers, and trace recording.
func (s *Scheduler) ExecuteEndpoint(ctx context.Context, spec EndpointRequestSpec, w http.ResponseWriter, r *http.Request) error {
	reqStart := time.Now()
	hasObs := s.hasObs()
	var traceID string
	var reqHeaders map[string]string
	if hasObs {
		traceID = fmt.Sprintf("%s_%x", strings.TrimPrefix(spec.TraceMode, " "), reqStart.UnixNano())
		if spec.TraceMode == "" {
			spec.TraceMode = "agent"
		}
		if r != nil {
			reqHeaders = sanitizeHeaders(r.Header)
		}
	}

	snap, err := s.configSource.Current(ctx, false)
	if err != nil || snap == nil || snap.Config == nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{"message": "configuration unavailable", "type": "service_unavailable"},
		})
		return err
	}

	route, exists := ResolveRoute(snap.Config, spec.Category, spec.ReqModel)
	if !exists || !route.Enabled {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"message": fmt.Sprintf("no enabled candidate configured for %s", spec.Category),
				"type":    "invalid_request_error",
			},
		})
		return ErrNoCandidateAvailable
	}

	// A route's no_reasoning / force_non_stream applies to this path too. It used to
	// be honoured only by Dispatch, so an ingestion route configured to drop thinking
	// controls still sent them — the OCR vision branch rebuilds its own body, and the
	// builder here now receives this normalized one.
	normBody, _ := applyRouteNormalization(spec.RawBody, route.NoReasoning, route.ForceNonStream, false)
	if spec.Category == "embedding" && route.Dimensions > 0 {
		normBody = withDimensions(normBody, route.Dimensions)
	}

	fallbackStrat := spec.ForceStrategy
	if fallbackStrat == "" {
		fallbackStrat = snap.Config.Settings.AgentRoutingStrategy
	}
	if fallbackStrat == "" {
		fallbackStrat = "round_robin"
	}

	orderModelKey := spec.ReqModel
	if orderModelKey == "" {
		orderModelKey = spec.Category
	}
	strategy := effectiveStrategy(route, fallbackStrat)
	ident := routeIdentity(r, normBody, route, strategy)
	order := s.orderCandidates(route, snap.Config.Providers, orderModelKey, fallbackStrat, ident, false)
	candidates := order.List
	if len(candidates) == 0 {
		msg := fmt.Sprintf("no candidate keys available for %s", orderModelKey)
		if notes := DescribeRouteCandidates(route, snap.Config.Providers); len(notes) > 0 {
			msg += ": " + strings.Join(notes, "; ")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{"message": msg, "type": "service_unavailable"},
		})
		return ErrNoCandidateAvailable
	}

	settings := snap.Config.Settings
	durRateLimit, durServerError, durNetwork, durAuth := resolveCooldownDurations(settings)
	timeoutSec := spec.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = settings.AgentFirstByteTimeoutSec
	}
	if timeoutSec <= 0 {
		timeoutSec = 60
	}
	options := route.Options()
	// Vector and rerank answers take about a second, so a route may give up on a
	// slow source early and ask another provider. Other categories keep their limit.
	var switchWait int
	if (spec.Category == "embedding" || spec.Category == "reranker") && !options.DisableFailover {
		switchWait = min(options.FirstByteTimeoutSec, 300)
	}
	client := s.getClient(max(timeoutSec, switchWait))

	var (
		tries          []types.Try
		attempts       []TryAttempt
		usedSecrets    []string
		trailParts     []string
		skips          []string
		lastStatus     int
		lastErrSnippet string
		passthrough4xx *struct {
			status  int
			body    []byte
			headers http.Header
			pass    bool
		}
	)

	wait := spec.QueueWait
	if wait <= 0 {
		wait = laneQueueWait
	}
	checkRPM := hardChatAdmission(strategy) || spec.Category == "ocr"
	var openingQueued time.Duration
	claimOpening := func(wait time.Duration) (string, func(), error) {
		queueStart := time.Now()
		tag, release, err := s.claimOpening(ctx, candidates, wait, checkRPM)
		openingQueued += time.Since(queueStart)
		if release != nil && candidates[0].laneTag() != tag {
			candidates, _ = moveMatchingCandidateFirst(candidates, func(c *CandidateKey) bool {
				return c.laneTag() == tag
			})
		}
		return tag, release, err
	}
	rejectOpening := func(err error, queued time.Duration) {
		if ctx.Err() != nil {
			return
		}
		writeLaneQueueRejection(w, err)
		s.recordFinalTrace(types.RequestTrace{
			ID: traceID, Timestamp: time.Now().Unix(), Mode: spec.TraceMode, Endpoint: spec.Endpoint,
			ReqModel: orderModelKey, Status: http.StatusTooManyRequests, ReqHeaders: reqHeaders,
			QueuedMillis: queued.Milliseconds(), TotalMillis: time.Since(reqStart).Milliseconds(),
			Tries: []types.Try{{Status: http.StatusTooManyRequests, Reason: ReasonNoCandidate, Error: err.Error()}},
		})
	}
	claimTag, claimRel, queueErr := claimOpening(wait)
	if queueErr != nil {
		rejectOpening(queueErr, openingQueued)
		return queueErr
	}
	defer func() {
		if claimRel != nil {
			claimRel()
		}
	}()

	attemptedUpstream := false
	allCandidates := candidates
	rejectedProviders := map[string]bool{}
	var rpmDeadline, localRPMRetryAt time.Time
	var rpmQueued time.Duration
	var rpmDenied, rechecked bool
	for i := 0; ; i++ {
		if ctx.Err() != nil || (attemptedUpstream && options.DisableFailover) {
			break
		}
		if i == len(candidates) {
			if spec.Category != "ocr" || attemptedUpstream || len(tries) != 0 || len(skips) == 0 {
				break
			}
			now := time.Now()
			retryAt := s.ocrRPMReadyAt(candidates, now)
			if retryAt.IsZero() {
				// A window may reopen between a rejected token and the snapshot.
				if !rpmDenied || rechecked {
					break
				}
				rechecked = true
			}
			if rpmDeadline.IsZero() {
				wait := ocrRPMMaxWait
				if spec.QueueWait > 0 {
					wait = min(wait, spec.QueueWait)
				}
				rpmDeadline = now.Add(wait)
				if deadline, ok := ctx.Deadline(); ok && deadline.Before(rpmDeadline) {
					rpmDeadline = deadline
				}
			}
			if retryAt.After(rpmDeadline) {
				localRPMRetryAt = retryAt
				break
			}
			// OCR admission already bounds the number of requests holding image
			// bodies. Give back any upstream lane before waiting for the RPM window.
			if claimRel != nil {
				claimRel()
				claimRel = nil
			}
			if !retryAt.IsZero() {
				timer := time.NewTimer(time.Until(retryAt))
				select {
				case <-timer.C:
				case <-ctx.Done():
					timer.Stop()
				}
				rpmQueued += time.Since(now)
			}
			if ctx.Err() != nil {
				break
			}
			skips = skips[:0]
			rpmDenied = false
			if remaining := time.Until(rpmDeadline); remaining > 0 {
				claimTag, claimRel, queueErr = claimOpening(remaining)
				if queueErr != nil {
					rejectOpening(queueErr, openingQueued+rpmQueued)
					return queueErr
				}
			}
			i = -1
			continue
		}
		cand := candidates[i]
		if rejectedProviders[cand.Provider.ID] {
			continue
		}
		keyID := cand.KeyEntry.ID
		if keyID == "" {
			keyID = cand.KeyEntry.Label
		}

		// Check cooldown BEFORE acquiring RPM token so cooled-down keys never burn RPM quota
		if s.cooldowns.IsCooledDown(cand.Provider.ID, cand.TargetModel, keyID) {
			if claimRel != nil && claimTag == cand.laneTag() {
				claimRel()
				claimRel = nil
			}
			skips = append(skips, fmt.Sprintf("%s (cooling down %s)", keyID, s.cooldowns.RemainingFor(cand.Provider.ID, cand.TargetModel, keyID)))
			continue
		}

		// Lane admission before the RPM token: a lane at its cap cannot take this
		// request, and spending a token on it would waste quota on an attempt that is
		// never made. The claim from above is used where it applies; any other lane is
		// claimed on arrival and passed over when full, so the walk moves to a sibling
		// key with room.
		var releaseBusy func()
		usedClaim := false
		if claimTag == cand.laneTag() && claimRel != nil {
			releaseBusy = claimRel
			usedClaim = true
		} else {
			rel, ok := s.lanes.TryAcquireOne(cand.laneTag(), cand.MaxConc)
			if !ok {
				skips = append(skips, fmt.Sprintf("%s (max concurrency)", keyID))
				continue
			}
			releaseBusy = rel
		}
		// releaseSlot hands the lane slot back. When the slot was the ordering
		// claim, the claim is spent: a later candidate with the same KeyTag must
		// claim its own slot instead of reusing the stale claim closure (its
		// once-guard would make the second release a no-op and the attempt would
		// run without holding a lane slot).
		releaseSlot := func() {
			releaseBusy()
			if usedClaim {
				claimRel = nil
				usedClaim = false
			}
		}

		// Provider-wide RPM first (cheap, and one exhausted window stops every key
		// of the provider at once), then the per-key limit. Provider.RPMPerKey is
		// the provider's OVERALL RPM ceiling (0 = unlimited), not a per-key limit —
		// it must never fall back into the key-level check, or N keys would each
		// get the whole-provider ceiling. Both takes return undo tokens: anything
		// skipped or failed before the request reaches the wire hands them back,
		// so attempts that never dial never consume the windows.
		var releaseProviderRPM, releaseKeyRPM func()
		if cand.Provider != nil && cand.Provider.RPMPerKey > 0 {
			rel, ok := s.providerRPMLimiter.TryAcquireToken(providerRPMKey(cand.Provider.ID), cand.Provider.RPMPerKey)
			if !ok {
				releaseSlot()
				rpmDenied = true
				skips = appendSkipOnce(skips, fmt.Sprintf("%s (provider RPM limit)", cand.Provider.ID))
				continue
			}
			releaseProviderRPM = rel
		}
		if rpmLimit := cand.KeyEntry.MaxRPM; rpmLimit > 0 {
			rel, ok := s.rpmLimiter.TryAcquireToken(cand.KeyTag, rpmLimit)
			if !ok {
				if releaseProviderRPM != nil {
					releaseProviderRPM()
				}
				releaseSlot()
				rpmDenied = true
				skips = appendSkipOnce(skips, fmt.Sprintf("%s (RPM limit)", keyID))
				continue
			}
			releaseKeyRPM = rel
		}

		var (
			succeeded bool
			abortLoop bool
		)
		attemptNumber := len(tries) + 1
		func() {
			defer releaseSlot()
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
			tryStart := time.Now()
			priorTries := len(tries)

			refresher := s.getOAuthRefresher()
			if cand.KeyEntry.AuthType == "oauth_device" && refresher != nil {
				if refErr := refresher.EnsureValidToken(ctx, cand.KeyEntry, ""); refErr != nil {
					lastStatus = http.StatusUnauthorized
					lastErrSnippet = refErr.Error()
					reason, errType := ClassifyFailure(http.StatusUnauthorized, []byte(lastErrSnippet), FailureKindHTTP)
					cooldownSec, _ := s.cooldowns.ApplyCooldown(cand.Provider.ID, cand.TargetModel, keyID, http.StatusUnauthorized, durRateLimit, durServerError, durNetwork, durAuth)
					tries = append(tries, types.Try{
						Attempt:            len(tries) + 1,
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
					trailParts = append(trailParts, fmt.Sprintf("%s=401", cand.KeyTag))
					return
				}
			}

			var (
				targetURL    string
				reqBytes     []byte
				extraHeaders map[string]string
				buildErr     error
			)
			if spec.BuildRequest != nil {
				targetURL, reqBytes, extraHeaders, buildErr = spec.BuildRequest(cand, normBody)
			} else {
				reqBytes, extraHeaders, _, buildErr = s.engine.PrepareRequest(spec.Endpoint, normBody, cand.Provider, cand.TargetModel, false)
				targetURL = upstream.Resolve(cand.Provider, "", spec.Endpoint)
			}
			if buildErr != nil {
				return
			}
			if route.NoReasoning && usesRouteOrder(route, strategy) {
				reqBytes, _ = applyRouteNormalization(reqBytes, true, false, true)
			}
			if (options.MinimumVisionEffort || route.NoReasoning) && usesRouteOrder(route, strategy) &&
				(strategy == "batch" || strategy == "least_busy") && spec.Category == "ocr" &&
				!upstream.IsNativeOCR(cand.TargetModel, cand.Provider, spec.ReqModel) {
				reqBytes = applyBatchThinking(reqBytes, cand, "/v1/chat/completions", route, s.reasoningCatalog())
			}
			reqBytes = applyVertexReasoning(reqBytes, cand, route)

			attemptSec, switching := timeoutSec, false
			if switchWait > 0 {
				if s.otherProviderReady(candidates[i+1:], cand.Provider.ID, rejectedProviders) {
					attemptSec, switching = switchWait, true
				} else {
					attemptSec = max(timeoutSec, switchWait)
				}
			}
			attemptCtx, cancelAttempt := context.WithTimeout(ctx, time.Duration(attemptSec)*time.Second)
			defer cancelAttempt()
			upReq, reqErr := http.NewRequestWithContext(attemptCtx, http.MethodPost, targetURL, bytes.NewReader(reqBytes))
			if reqErr != nil {
				return
			}
			rawKey := resolveCandidateKeySecret(cand, refresher)
			if rawKey != "" {
				usedSecrets = append(usedSecrets, rawKey)
			}
			applyUpstreamHeaders(upReq, r, spec.Endpoint, cand.Provider, rawKey, extraHeaders)

			queuedMillis := (openingQueued + rpmQueued).Milliseconds()

			var connected atomic.Bool
			upReq = traceConnected(upReq, &connected)
			sendStart := time.Now()
			onWire = true
			attemptedUpstream = true
			upReq, keyBase := upstream.VertexKeyTarget(upReq, cand.Provider.BaseURL, cand.KeyEntry)
			resp, callErr := upstream.Do(client, upReq, keyBase, rawKey)
			sentMillis := time.Since(sendStart).Milliseconds()
			tryElapsed := time.Since(tryStart).Milliseconds()

			if callErr != nil {
				lastStatus = http.StatusBadGateway
				lastErrSnippet = callErr.Error()
				kind := classifyTransportError(callErr, ctx)
				var cooldownSec int
				if kind == FailureKindTimeout {
					lastStatus = http.StatusGatewayTimeout
					cooldownSec = s.cooldowns.applyKeyCooldown(cand.Provider.ID, keyID, durNetwork)
				} else if kind != FailureKindClientAbort {
					cooldownSec, _ = s.cooldowns.ApplyCooldown(cand.Provider.ID, cand.TargetModel, keyID, lastStatus, durRateLimit, durServerError, durNetwork, durAuth)
				}
				if !connected.Load() && kind != FailureKindClientAbort && ctx.Err() == nil {
					s.skipUnreachableProvider(candidates[i+1:], cand.Provider.ID, rejectedProviders, durNetwork)
				}
				if switching && kind == FailureKindTimeout {
					candidates = otherProvidersFirst(candidates, i+1, cand.Provider.ID)
				}
				reason, errType := ClassifyFailure(lastStatus, []byte(lastErrSnippet), kind)
				tries = append(tries, types.Try{
					Attempt:            len(tries) + 1,
					Provider:           cand.Provider.ID,
					KeyID:              cand.KeyEntry.Label,
					Model:              cand.TargetModel,
					Status:             lastStatus,
					Millis:             tryElapsed,
					Reason:             reason,
					ErrType:            errType,
					Error:              compressErrorText(lastErrSnippet, usedSecrets),
					CooldownAppliedSec: cooldownSec,
					ErrorSnippet:       obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
				})
				trailParts = append(trailParts, fmt.Sprintf("%s=net_err", cand.KeyTag))
				return
			}

			var tryRespHeaders map[string]string
			if hasObs {
				tryRespHeaders = sanitizeHeaders(resp.Header)
			}
			lastStatus = resp.StatusCode

			if resp.StatusCode != http.StatusOK {
				errBytes, _ := io.ReadAll(io.LimitReader(resp.Body, errorBodyLimit(cand, 4096)))
				_ = resp.Body.Close()
				lastErrSnippet = string(errBytes[:min(len(errBytes), 4096)])

				reason, errType := ClassifyFailure(resp.StatusCode, errBytes, FailureKindHTTP)
				var cooldownSec int
				if !passesErrors(cand) {
					cooldownSec = s.applyUpstreamCooldown(route, orderModelKey, cand, keyID,
						resp.StatusCode, reason, rateLimitHint(resp.Header.Get("Retry-After"), lastErrSnippet), durRateLimit, durServerError, durNetwork, durAuth)
				}
				releaseSlot()

				currAttempt := TryAttempt{
					Provider:     cand.Provider.ID,
					KeyID:        keyID,
					Model:        cand.TargetModel,
					Status:       resp.StatusCode,
					ErrorSnippet: lastErrSnippet,
				}
				tries = append(tries, types.Try{
					Attempt:            len(tries) + 1,
					Provider:           cand.Provider.ID,
					KeyID:              cand.KeyEntry.Label,
					Model:              cand.TargetModel,
					Status:             resp.StatusCode,
					Millis:             tryElapsed,
					Reason:             reason,
					ErrType:            errType,
					Error:              compressErrorText(lastErrSnippet, usedSecrets),
					RequestID:          ExtractRequestID(resp.Header),
					CooldownAppliedSec: cooldownSec,
					ErrorSnippet:       obs.ScrubStringWithSecrets(lastErrSnippet, usedSecrets...),
					RespHeaders:        tryRespHeaders,
				})
				trailParts = append(trailParts, fmt.Sprintf("%s=%d", cand.KeyTag, resp.StatusCode))

				alike := !passesErrors(cand) && CheckForbiddenAlike(attempts, currAttempt, s.cooldowns)
				if alike && skipAlikeProvider(candidates[i+1:], cand.Provider.ID, rejectedProviders) {
					attempts = append(attempts, currAttempt)
					return
				}
				if passesErrors(cand) || alike || (len(allCandidates) == 1 && resp.StatusCode == http.StatusBadRequest) {
					passthrough4xx = &struct {
						status  int
						body    []byte
						headers http.Header
						pass    bool
					}{status: resp.StatusCode, body: obs.ScrubWithSecrets(errBytes, usedSecrets...), headers: resp.Header, pass: passesErrors(cand)}
					abortLoop = true
					return
				}
				attempts = append(attempts, currAttempt)
				return
			}

			respBody, readErr := readReply(resp.Body)
			upstreamMillis := time.Since(sendStart).Milliseconds()
			_ = resp.Body.Close()
			if isOversize(readErr) {
				lastStatus = http.StatusBadGateway
				lastErrSnippet = readErr.Error()
				tries = append(tries, types.Try{
					Attempt: len(tries) + 1, Provider: cand.Provider.ID, KeyID: cand.KeyEntry.Label,
					Model: cand.TargetModel, Status: lastStatus, Reason: ReasonBadResponse,
					Millis: time.Since(tryStart).Milliseconds(), RequestID: ExtractRequestID(resp.Header),
					Error: lastErrSnippet, RespHeaders: tryRespHeaders,
				})
				passthrough4xx = &struct {
					status  int
					body    []byte
					headers http.Header
					pass    bool
				}{status: lastStatus, body: oversizeReply()}
				abortLoop = true
				return
			}
			if readErr != nil {
				lastStatus = http.StatusBadGateway
				lastErrSnippet = readErr.Error()
				kind := classifyTransportError(readErr, ctx)
				var cooldownSec int
				if kind == FailureKindTimeout {
					lastStatus = http.StatusGatewayTimeout
					cooldownSec = s.cooldowns.applyKeyCooldown(cand.Provider.ID, keyID, durNetwork)
				}
				if switching && kind == FailureKindTimeout {
					candidates = otherProvidersFirst(candidates, i+1, cand.Provider.ID)
				}
				reason, errType := ClassifyFailure(lastStatus, []byte(lastErrSnippet), kind)
				tries = append(tries, types.Try{
					Attempt: len(tries) + 1, Provider: cand.Provider.ID, KeyID: cand.KeyEntry.Label,
					Model: cand.TargetModel, Status: lastStatus, Reason: reason, ErrType: errType,
					Millis: time.Since(tryStart).Milliseconds(), CooldownAppliedSec: cooldownSec,
					Error: compressErrorText(lastErrSnippet, usedSecrets),
				})
				trailParts = append(trailParts, fmt.Sprintf("%s=read_err", cand.KeyTag))
				return
			}

			// A 200 can still be an error: a relay that reports failure in the body
			// after its headers are out. Counted as success it would hand the caller an
			// error object — for ingestion that means storing a failure as the answer.
			// It fails as the status the body names, so the walk moves on.
			if errStatus, errSnippet, kind := nonStreamBodyFailure(respBody, spec.Endpoint); kind != "" {
				lastStatus = errStatus
				lastErrSnippet = errSnippet
				reason, errType := ClassifyFailure(errStatus, []byte(errSnippet), kind)
				var cooldownSec int
				if kind == FailureKindHTTP && !passesErrors(cand) {
					cooldownSec = s.applyUpstreamCooldown(route, orderModelKey, cand, keyID,
						errStatus, reason, rateLimitHint(resp.Header.Get("Retry-After"), lastErrSnippet), durRateLimit, durServerError, durNetwork, durAuth)
				}
				releaseSlot()
				currAttempt := TryAttempt{
					Provider:     cand.Provider.ID,
					KeyID:        keyID,
					Model:        cand.TargetModel,
					Status:       errStatus,
					ErrorSnippet: errSnippet,
				}
				tries = append(tries, types.Try{
					Attempt:            len(tries) + 1,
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
				trailParts = append(trailParts, fmt.Sprintf("%s=%d", cand.KeyTag, errStatus))
				alike := kind == FailureKindHTTP && !passesErrors(cand) && CheckForbiddenAlike(attempts, currAttempt, s.cooldowns)
				if alike && skipAlikeProvider(candidates[i+1:], cand.Provider.ID, rejectedProviders) {
					attempts = append(attempts, currAttempt)
					return
				}
				if kind == FailureKindHTTP && (passesErrors(cand) || alike) {
					passthrough4xx = &struct {
						status  int
						body    []byte
						headers http.Header
						pass    bool
					}{status: errStatus, body: respBody, headers: resp.Header, pass: passesErrors(cand)}
					abortLoop = true
					return
				}
				if kind == FailureKindHTTP {
					attempts = append(attempts, currAttempt)
				}
				return
			}

			releaseSlot()
			if spec.TransformBody != nil {
				transformed, transformErr := spec.TransformBody(cand, respBody)
				if transformErr != nil {
					lastStatus = http.StatusBadGateway
					lastErrSnippet = transformErr.Error()
					tries = append(tries, types.Try{
						Attempt: len(tries) + 1, Provider: cand.Provider.ID, KeyID: cand.KeyEntry.Label,
						Model: cand.TargetModel, Status: lastStatus, Reason: ReasonBadResponse,
						Millis: time.Since(tryStart).Milliseconds(), RequestID: ExtractRequestID(resp.Header),
						Error: compressErrorText(lastErrSnippet, usedSecrets), RespHeaders: tryRespHeaders,
					})
					trailParts = append(trailParts, fmt.Sprintf("%s=%d", cand.KeyTag, lastStatus))
					return
				}
				respBody = transformed
			}

			// Only a usable response counts toward latency and session affinity.
			s.latency.Record(routeCandidateID(cand), time.Since(tryStart).Milliseconds())
			s.cooldowns.keyAnswered(cand.Provider.ID, keyID)
			if usesRouteOrder(route, strategy) {
				s.updateStickyKey(orderModelKey, ident, route, fallbackStrat, cand, order.Home)
			}

			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Routed-Via", cand.Provider.ID)
			w.Header().Set("X-Fallback-Attempts", strconv.Itoa(len(tries)+1))
			w.Header().Set("X-Fallback-Trail", strings.Join(append(trailParts, fmt.Sprintf("%s=200", cand.KeyTag)), ";"))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(respBody)

			if hasObs {
				usageTracker := NewStreamUsageTracker(reqStart, tryElapsed)
				if respMap, ok := usageFields(respBody); ok {
					usageTracker.ParseJSON(respMap)
				}
				usageTracker.Finish()

				totalMillis := time.Since(reqStart).Milliseconds()
				ownMillis := gatewayMillis(totalMillis, queuedMillis, upstreamMillis, tries[:priorTries])

				tries = append(tries, types.Try{
					Attempt:     len(tries) + 1,
					Provider:    cand.Provider.ID,
					KeyID:       cand.KeyEntry.Label,
					Model:       cand.TargetModel,
					Status:      http.StatusOK,
					Millis:      tryElapsed,
					TTFTMillis:  tryElapsed,
					RespHeaders: tryRespHeaders,
				})

				s.recordFinalTrace(types.RequestTrace{
					ID:                 traceID,
					Timestamp:          time.Now().Unix(),
					Mode:               spec.TraceMode,
					Endpoint:           spec.Endpoint,
					ReqModel:           orderModelKey,
					ServedModel:        cand.TargetModel,
					WinnerProvider:     cand.Provider.ID,
					WinnerKey:          cand.KeyEntry.Label,
					Status:             http.StatusOK,
					Stream:             false,
					InTokens:           usageTracker.InTokens,
					OutTokens:          usageTracker.OutTokens,
					CacheReadTokens:    usageTracker.CacheReadTokens,
					CacheReadReported:  usageTracker.CacheReadReported,
					CacheWriteTokens:   usageTracker.CacheWriteTokens,
					CacheWrite1hTokens: usageTracker.CacheWrite1hTokens,
					ReasoningTokens:    usageTracker.ReasoningTokens,
					StopReason:         usageTracker.StopReason,
					TTFTMillis:         tryElapsed,
					OwnMillis:          ownMillis,
					QueuedMillis:       queuedMillis,
					SentMillis:         sentMillis,
					TotalMillis:        totalMillis,
					UpBytes:            len(reqBytes),
					DownBytes:          len(respBody),
					ReqHeaders:         reqHeaders,
					Tries:              tries,
				})
			}
			succeeded = true
		}()

		if succeeded {
			return nil
		}
		if abortLoop {
			break
		}
		if hardChatAdmission(strategy) && !options.DisableFailover &&
			len(tries) >= attemptNumber && tries[len(tries)-1].Status == http.StatusTooManyRequests {
			queueStart := time.Now()
			next, err := s.claimRateLimitFallback(ctx, candidates, tries, wait, openingQueued+rpmQueued)
			openingQueued += time.Since(queueStart)
			if next.ClaimRelease == nil {
				if err != nil && ctx.Err() == nil {
					setRetryAfter(w, time.Second)
				}
				break
			}
			candidates, claimTag, claimRel = next.List, next.Claim, next.ClaimRelease
			i = -1
		}
	}

	if passthrough4xx != nil {
		w.Header().Set("Content-Type", "application/json")
		if passthrough4xx.pass {
			writePassedErrorHeaders(w.Header(), passthrough4xx.headers)
		}
		w.WriteHeader(passthrough4xx.status)
		_, _ = w.Write(obs.ScrubWithSecrets(passthrough4xx.body, usedSecrets...))
		s.recordFinalTrace(types.RequestTrace{
			ID:          traceID,
			Timestamp:   time.Now().Unix(),
			Mode:        spec.TraceMode,
			Endpoint:    spec.Endpoint,
			ReqModel:    orderModelKey,
			Status:      passthrough4xx.status,
			TotalMillis: time.Since(reqStart).Milliseconds(),
			ReqHeaders:  reqHeaders,
			Tries:       tries,
		})
		return nil
	}

	status := lastStatus
	if status == 0 {
		status = http.StatusBadGateway
	}
	// Same rule as the streaming path (scheduler.go): every candidate skipped
	// locally means nothing reached the upstream, so the honest answer is 503
	// "try again shortly" rather than 502 "the upstream broke".
	if len(tries) == 0 && len(skips) > 0 {
		status = http.StatusServiceUnavailable
	}
	problemType := "upstream_error"
	if s.exhaustedQuota(w, allCandidates) {
		status = http.StatusTooManyRequests
	}
	if !localRPMRetryAt.IsZero() {
		status = http.StatusTooManyRequests
		setRetryAfter(w, time.Until(localRPMRetryAt))
	}
	if status == http.StatusTooManyRequests {
		problemType = "rate_limit_error"
	}
	reason := lastErrSnippet
	if reason == "" && len(skips) > 0 {
		reason = "skipped: " + strings.Join(skips, "; ")
	}
	if !localRPMRetryAt.IsZero() {
		reason = "local RPM limit: all available OCR sources are at capacity"
		tries = append(tries, types.Try{Status: status, Reason: ReasonRateLimited, Error: reason})
	}

	w.Header().Set("Content-Type", "application/json")
	if len(trailParts) > 0 {
		w.Header().Set("X-Fallback-Trail", strings.Join(trailParts, ";"))
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{
			"message": fmt.Sprintf("all candidate keys failed: %s", obs.ScrubStringWithSecrets(reason, usedSecrets...)),
			"type":    problemType,
		},
	})

	s.recordFinalTrace(types.RequestTrace{
		ID:           traceID,
		Timestamp:    time.Now().Unix(),
		Mode:         spec.TraceMode,
		Endpoint:     spec.Endpoint,
		ReqModel:     orderModelKey,
		Status:       status,
		QueuedMillis: (openingQueued + rpmQueued).Milliseconds(),
		TotalMillis:  time.Since(reqStart).Milliseconds(),
		ReqHeaders:   reqHeaders,
		Tries:        tries,
	})
	return ErrAllRetriesExhausted
}

func resolveCooldownDurations(settings types.RuntimeSettings) (durRateLimit, durServerError, durNetwork, durAuth time.Duration) {
	durRateLimit = time.Duration(settings.CooldownRateLimitSec) * time.Second
	if durRateLimit == 0 {
		durRateLimit = 15 * time.Second
	}
	durServerError = time.Duration(settings.CooldownServerErrorSec) * time.Second
	if durServerError == 0 {
		durServerError = 30 * time.Second
	}
	durNetwork = time.Duration(settings.CooldownNetworkErrorSec) * time.Second
	if durNetwork == 0 {
		durNetwork = 15 * time.Second
	}
	durAuth = time.Duration(settings.CooldownAuthErrorSec) * time.Second
	if durAuth < 0 {
		durAuth = 0
	}
	return
}

// proxyDefaultUA replaces the inbound client's User-Agent when HideClientName is enabled
// (or when the caller sent no User-Agent), matching Magpie's userAgentFor logic.
const proxyDefaultUA = "llmproxy/2"

func resolveUpstreamUserAgent(inboundReq *http.Request, prov *types.ProviderConfig) string {
	if prov != nil && prov.HideClientName {
		return proxyDefaultUA
	}
	if inboundReq != nil {
		if ua := strings.TrimSpace(inboundReq.Header.Get("User-Agent")); ua != "" {
			return ua
		}
	}
	return proxyDefaultUA
}

func applyUpstreamHeaders(upReq *http.Request, inboundReq *http.Request, endpoint string, prov *types.ProviderConfig, rawKey string, extraHeaders map[string]string) {
	authHeader := "Authorization"
	authPrefix := "Bearer "
	customAuthHeader := false
	rules := adapters.ResolveAdapterRules(prov)
	if rules != nil {
		if rules.AuthHeader != "" {
			authHeader = rules.AuthHeader
			customAuthHeader = true
			if rules.AuthPrefix == "" {
				authPrefix = ""
			}
		}
		if strings.EqualFold(rules.AuthPrefix, "none") {
			authPrefix = ""
		} else if rules.AuthPrefix != "" {
			authPrefix = rules.AuthPrefix
		}
	}
	upReq.Header.Set(authHeader, authPrefix+rawKey)

	if strings.Contains(endpoint, "messages") {
		if !customAuthHeader {
			upReq.Header.Set("x-api-key", rawKey)
		}
		anthVer := "2023-06-01"
		if inboundReq != nil {
			if v := strings.TrimSpace(inboundReq.Header.Get("anthropic-version")); v != "" {
				anthVer = v
			}
			if beta := strings.TrimSpace(inboundReq.Header.Get("anthropic-beta")); beta != "" {
				upReq.Header.Set("anthropic-beta", beta)
			}
		}
		upReq.Header.Set("anthropic-version", anthVer)
	}

	forwardClientRequest(upReq, inboundReq, prov)
	upReq.Header.Set("Content-Type", "application/json")
	upReq.Header.Set("User-Agent", resolveUpstreamUserAgent(inboundReq, prov))
	for hk, hv := range extraHeaders {
		upReq.Header.Set(hk, hv)
	}
}

// Engine returns the scheduler's AdapterEngine.
func (s *Scheduler) Engine() types.AdapterEngine {
	return s.engine
}

// ConfigSource returns the scheduler's ConfigSource.
func (s *Scheduler) ConfigSource() types.ConfigSource {
	return s.configSource
}

// OverrideClientForTest overrides cached httpClient for unit testing.
func (s *Scheduler) OverrideClientForTest(client *http.Client) {
	if client == nil {
		return
	}
	s.clientsMu.Lock()
	defer s.clientsMu.Unlock()
	s.httpClient = client
	for k := range s.clients {
		s.clients[k] = client
	}
	s.clients[60] = client
	s.clients[120] = client
}

// SetEngineForTest overrides the adapter engine (or exposes adapters engine).
func (s *Scheduler) SetEngineForTest(engine types.AdapterEngine) {
	if engine != nil {
		s.engine = engine
	} else {
		s.engine = adapters.NewDefaultEngine()
	}
}

// SetObservabilitySink sets obsSink safely.
func (s *Scheduler) SetObservabilitySink(sink types.ObservabilitySink) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.obsSink = sink
}

// SetHTTPClientOverrides sets a shared client used across timeouts (e.g. kb.Pipeline.SetHTTPClient).
func (s *Scheduler) SetHTTPClient(client *http.Client) {
	s.OverrideClientForTest(client)
}

// Latency returns the EWMA LatencyTracker.
func (s *Scheduler) Latency() *LatencyTracker {
	return s.latency
}
