package scheduler

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

// Bound requests parked behind upstream slots. Each parked request can retain
// a parsed body until it is admitted, especially on the inference endpoints.
const maxLaneQueueDepth = 32
const maxNodeQueueDepth = 256

var (
	errLaneQueueFull    = errors.New("local upstream concurrency queue is full")
	errLaneQueueTimeout = errors.New("local upstream concurrency queue wait expired")
)

// Lane represents concurrency state for a key or provider lane.
// Direct reference to Lane in magpie internal/gateway/concurrency.go; the queueing semantics
// (a request at a full lane waits, it is not failed) and the move-to-a-free-mate behaviour
// (laneMate/waitMate) follow the same file. Upstream anchors are in
// docs/MAGPIE_UPSTREAM_SYNC.md §3.4.
type Lane struct {
	Busy    int `json:"busy"`
	Waiting int `json:"waiting"`
	Limit   int `json:"limit"`
}

// LaneTracker serializes admission and hands a free slot directly to the
// oldest eligible request. Unrelated lanes can still make progress.
type LaneTracker struct {
	mu    sync.RWMutex
	lanes map[string]*laneState
	queue []*laneWaiter
}

type laneState struct {
	busy    int
	waiting int
	limit   int
}

type laneWaiter struct {
	ctx             context.Context
	pref            string
	choices         []LaneChoice
	refresh         func() ([]LaneChoice, time.Time)
	skipUnavailable bool
	ready           chan laneGrant
}

type laneGrant struct {
	tag     string
	release func()
}

func NewLaneTracker() *LaneTracker {
	return &LaneTracker{lanes: make(map[string]*laneState)}
}

// StartWaiting increments waiting count for a lane and returns a completion func.
func (lt *LaneTracker) StartWaiting(who string) func() {
	lt.mu.Lock()
	st, ok := lt.lanes[who]
	if !ok {
		st = &laneState{}
		lt.lanes[who] = st
	}
	st.waiting++
	lt.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			lt.mu.Lock()
			st.waiting--
			if st.waiting < 0 {
				st.waiting = 0
			}
			lt.cleanupLocked(who, st)
			lt.mu.Unlock()
		})
	}
}

// LaneChoice is one key a new request may be placed on: its lane tag and the
// concurrency cap (0 = unlimited).
type LaneChoice struct {
	Tag string
	Cap int
}

// TryAcquire picks and occupies a lane in one step, so two simultaneous arrivals
// cannot both see room under the last free slot. It walks choices in preference
// order and takes the first lane still under its cap. Legacy callers may
// exceed the cap on the least-busy lane when nobody eligible is queued.
//
// The taken slot is an ordinary busy slot: the caller passes the returned release
// func to the request. One lane count is therefore the only accounting, for both
// admitted and reserved traffic, and nothing can be counted twice.
func (lt *LaneTracker) TryAcquire(choices []LaneChoice) (string, func(), bool) {
	if lt == nil || len(choices) == 0 {
		return "", nil, false
	}
	lt.mu.Lock()
	defer lt.mu.Unlock()

	lt.grantQueuedLocked()
	bestTag, bestLoad := "", -1
	for _, ch := range choices {
		if ch.Tag == "" || lt.queuedForLocked(ch.Tag) {
			continue
		}
		n := 0
		if st := lt.lanes[ch.Tag]; st != nil {
			// Only held slots count. `waiting` covers a request still preparing its
			// call, and a request that already holds a slot also sits in `waiting`
			// while it prepares — counting both would halve every cap.
			n = st.busy
		}
		if ch.Cap <= 0 || n < ch.Cap {
			return ch.Tag, lt.acquireLocked(ch.Tag, ch.Cap), true
		}
		if bestLoad < 0 || n < bestLoad {
			bestTag, bestLoad = ch.Tag, n
		}
	}
	if bestTag == "" {
		return "", nil, false
	}
	return bestTag, lt.acquireLocked(bestTag, capFor(choices, bestTag)), true
}

func capFor(choices []LaneChoice, tag string) int {
	for _, ch := range choices {
		if ch.Tag == tag {
			return ch.Cap
		}
	}
	return 0
}

// TryAcquireFirst takes the first lane in choices that is still under its cap and
// reports failure when every lane is at its cap.
//
// Unlike TryAcquire it has no least-busy fallback: a full lane is a lane the
// upstream will reject, so the caller must move on to another candidate. That is
// the knowledge-base case, where max_concurrency is a limit the provider counts
// per key and exceeding it earns a 429 rather than a slightly slower answer.
func (lt *LaneTracker) TryAcquireFirst(choices []LaneChoice) (string, func(), bool) {
	if lt == nil || len(choices) == 0 {
		return "", nil, false
	}
	lt.mu.Lock()
	defer lt.mu.Unlock()
	lt.grantQueuedLocked()
	return lt.tryAcquireDirectLocked(choices)
}

func (lt *LaneTracker) tryAcquireDirectLocked(choices []LaneChoice) (string, func(), bool) {
	for _, ch := range choices {
		if lt.hasRoomLocked(ch) && !lt.queuedForLocked(ch.Tag) {
			return ch.Tag, lt.acquireLocked(ch.Tag, ch.Cap), true
		}
	}
	return "", nil, false
}

// TryAcquireOne takes a slot on one named lane, refusing when it is already at
// limit. A simple, explicit form for a caller that has already chosen the lane.
func (lt *LaneTracker) TryAcquireOne(who string, limit int) (func(), bool) {
	if lt == nil || who == "" {
		return nil, false
	}
	lt.mu.Lock()
	defer lt.mu.Unlock()

	lt.grantQueuedLocked()
	if !lt.hasRoomLocked(LaneChoice{Tag: who, Cap: limit}) || lt.queuedForLocked(who) {
		return nil, false
	}
	return lt.acquireLocked(who, limit), true
}

// WaitAcquire takes a slot on who, waiting for one to free up rather than
// overfilling the lane. It is WaitAcquireChoices with a single candidate.
func (lt *LaneTracker) WaitAcquire(ctx context.Context, who string, limit int, maxWait time.Duration) (func(), bool) {
	_, rel, ok := lt.WaitAcquireChoices(ctx, []LaneChoice{{Tag: who, Cap: limit}}, maxWait)
	return rel, ok
}

// WaitAcquireChoices waits for a slot on any of the requested lanes. The
// queue retains arrival order across sibling lanes and skips older requests
// only when none of their eligible lanes can take them.
func (lt *LaneTracker) WaitAcquireChoices(ctx context.Context, choices []LaneChoice, maxWait time.Duration) (string, func(), bool) {
	tag, release, _ := lt.waitAcquireChoices(ctx, choices, maxWait, nil, false)
	return tag, release, release != nil
}

// refresh supplies cooldown/RPM eligibility and the next known recovery time.
// It must not enter the lane tracker. Grants recheck it under the lane lock.
func (lt *LaneTracker) waitAcquireChoices(ctx context.Context, choices []LaneChoice, maxWait time.Duration, refresh func() ([]LaneChoice, time.Time), skipUnavailable bool) (string, func(), error) {
	if lt == nil || len(choices) == 0 {
		return "", nil, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	waitCtx := ctx
	if maxWait > 0 {
		var cancel context.CancelFunc
		waitCtx, cancel = context.WithTimeout(ctx, maxWait)
		defer cancel()
	}

	pref := slices.IndexFunc(choices, func(ch LaneChoice) bool { return ch.Tag != "" })
	if pref < 0 {
		return "", nil, nil
	}
	w := &laneWaiter{ctx: waitCtx, pref: choices[pref].Tag, choices: choices, refresh: refresh,
		skipUnavailable: skipUnavailable, ready: make(chan laneGrant, 1)}
	lt.mu.Lock()
	if waitCtx.Err() != nil {
		lt.mu.Unlock()
		return "", nil, waitLaneError(ctx)
	}
	lt.grantQueuedLocked()
	ready, recovery := w.eligible()
	if skipUnavailable && len(ready) == 0 {
		lt.mu.Unlock()
		return "", nil, nil
	}
	if tag, release, ok := lt.tryAcquireDirectLocked(ready); ok {
		lt.mu.Unlock()
		return tag, release, nil
	}
	if len(lt.queue) >= maxNodeQueueDepth || (lt.lanes[w.pref] != nil && lt.lanes[w.pref].waiting >= maxLaneQueueDepth) {
		lt.mu.Unlock()
		return "", nil, errLaneQueueFull
	}
	lt.queue = append(lt.queue, w)
	lt.stateLocked(w.pref).waiting++
	lt.mu.Unlock()

	var timer *time.Timer
	if refresh != nil {
		timer = time.NewTimer(nextLaneCheck(recovery))
		defer timer.Stop()
	}

	for {
		var tick <-chan time.Time
		if timer != nil {
			tick = timer.C
		}
		select {
		case grant := <-w.ready:
			if waitCtx.Err() != nil {
				if grant.release != nil {
					grant.release()
				}
				return "", nil, waitLaneError(ctx)
			}
			return grant.tag, grant.release, nil
		case <-tick:
			lt.mu.Lock()
			lt.grantQueuedLocked()
			_, recovery = w.eligible()
			lt.mu.Unlock()
			timer.Reset(nextLaneCheck(recovery))
		case <-waitCtx.Done():
			lt.mu.Lock()
			if i := slices.Index(lt.queue, w); i >= 0 {
				lt.removeWaiterLocked(i)
			}
			lt.mu.Unlock()
			select {
			case grant := <-w.ready:
				if grant.release != nil {
					grant.release()
				}
			default:
			}
			return "", nil, waitLaneError(ctx)
		}
	}
}

func waitLaneError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return errLaneQueueTimeout
}

func nextLaneCheck(ready time.Time) time.Duration {
	// Also recheck earlier when an operator clears a cooldown manually.
	const interval = time.Second
	if ready.IsZero() {
		return interval
	}
	return min(interval, max(time.Millisecond, time.Until(ready)))
}

func (w *laneWaiter) eligible() ([]LaneChoice, time.Time) {
	if w.refresh != nil {
		return w.refresh()
	}
	return w.choices, time.Time{}
}

func (lt *LaneTracker) removeWaiterLocked(index int) {
	w := lt.queue[index]
	lt.queue = slices.Delete(lt.queue, index, index+1)
	st := lt.lanes[w.pref]
	st.waiting--
	lt.cleanupLocked(w.pref, st)
}

func (lt *LaneTracker) queuedForLocked(tag string) bool {
	return lt.olderQueuedForLocked(tag, len(lt.queue))
}

func (lt *LaneTracker) olderQueuedForLocked(tag string, end int) bool {
	matches := func(ch LaneChoice) bool { return ch.Tag == tag }
	for _, w := range lt.queue[:end] {
		if w.ctx.Err() == nil && slices.ContainsFunc(w.choices, matches) {
			ready, _ := w.eligible()
			if slices.ContainsFunc(ready, matches) {
				return true
			}
		}
	}
	return false
}

// The grant owns its slot before the waiter wakes. New arrivals cannot steal
// it, and releases never wake unrelated waiters to compete for it.
func (lt *LaneTracker) grantQueuedLocked() {
	for i := 0; i < len(lt.queue); {
		w := lt.queue[i]
		if w.ctx.Err() != nil {
			lt.removeWaiterLocked(i)
			continue
		}
		if !w.skipUnavailable && !slices.ContainsFunc(w.choices, lt.hasRoomLocked) {
			i++
			continue
		}
		choices, _ := w.eligible()
		if w.skipUnavailable && len(choices) == 0 {
			lt.removeWaiterLocked(i)
			w.ready <- laneGrant{}
			continue
		}
		choice := slices.IndexFunc(choices, func(ch LaneChoice) bool {
			return lt.hasRoomLocked(ch) && !lt.olderQueuedForLocked(ch.Tag, i)
		})
		if choice >= 0 {
			ch := choices[choice]
			release := lt.acquireLocked(ch.Tag, ch.Cap)
			lt.removeWaiterLocked(i)
			w.ready <- laneGrant{tag: ch.Tag, release: release}
			continue
		}
		i++
	}
}

func (lt *LaneTracker) hasRoomLocked(ch LaneChoice) bool {
	if ch.Tag == "" {
		return false
	}
	st := lt.lanes[ch.Tag]
	if st == nil || st.busy == 0 {
		return true
	}
	limit := ch.Cap
	// Routes can share a lane with different caps. An uncapped arrival
	// still observes the tighter limit of work already admitted to it.
	if st.limit > 0 && (limit <= 0 || st.limit < limit) {
		limit = st.limit
	}
	return limit <= 0 || st.busy < limit
}

// busyLocked is the held-slot count of a lane; mu must be held. Only held slots
// count towards a cap — `waiting` must never halve it.
func (lt *LaneTracker) busyLocked(who string) int {
	if st := lt.lanes[who]; st != nil {
		return st.busy
	}
	return 0
}

// stateLocked returns the lane's state, creating it when absent; mu must be held.
func (lt *LaneTracker) stateLocked(who string) *laneState {
	st, ok := lt.lanes[who]
	if !ok {
		st = &laneState{}
		lt.lanes[who] = st
	}
	return st
}

// acquireLocked increments busy for who, recording limit when it is set.
func (lt *LaneTracker) acquireLocked(who string, limit int) func() {
	st, ok := lt.lanes[who]
	if !ok {
		st = &laneState{}
		lt.lanes[who] = st
	}
	st.busy++
	if limit > 0 && (st.limit == 0 || limit < st.limit) {
		st.limit = limit
	}

	var once sync.Once
	return func() {
		once.Do(func() {
			lt.mu.Lock()
			st.busy--
			if st.busy < 0 {
				st.busy = 0
			}
			if st.busy == 0 {
				st.limit = 0
			}
			lt.cleanupLocked(who, st)
			lt.grantQueuedLocked()
			lt.mu.Unlock()
		})
	}
}

// Acquire increments busy count and sets lane limit. Returns a release func.
func (lt *LaneTracker) Acquire(who string, limit int) func() {
	lt.mu.Lock()
	defer lt.mu.Unlock()
	return lt.acquireLocked(who, limit)
}

func (lt *LaneTracker) cleanupLocked(who string, st *laneState) {
	if st.busy <= 0 && st.waiting <= 0 {
		delete(lt.lanes, who)
	}
}

// BusyCount returns the number of slots a lane has handed out: requests admitted
// to it, whether they are being prepared or already on the wire. This is the
// count caps are enforced against.
func (lt *LaneTracker) BusyCount(who string) int {
	lt.mu.RLock()
	defer lt.mu.RUnlock()
	if st, ok := lt.lanes[who]; ok && st != nil {
		return st.busy
	}
	return 0
}

// ActiveCount returns busy + waiting request count for a lane.
func (lt *LaneTracker) ActiveCount(who string) int {
	lt.mu.RLock()
	defer lt.mu.RUnlock()
	st, ok := lt.lanes[who]
	if !ok || st == nil {
		return 0
	}
	return st.busy + st.waiting
}

// Snapshot returns a copy of all current lanes with non-zero activity or limits.
func (lt *LaneTracker) Snapshot() map[string]Lane {
	lt.mu.RLock()
	defer lt.mu.RUnlock()

	res := make(map[string]Lane, len(lt.lanes))
	for k, st := range lt.lanes {
		res[k] = Lane{
			Busy:    st.busy,
			Waiting: st.waiting,
			Limit:   st.limit,
		}
	}
	return res
}
