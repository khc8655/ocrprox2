// Package scheduler provides routing strategies, multi-level cooldowns,
// the Magpie forbiddenAlike algorithm, persistent long bans, and streaming first-byte peeking.
// Upstream anchors: magpie internal/gateway/routing.go `forbiddenAlike`. Everything here is our
// own implementation; the full table is docs/MAGPIE_UPSTREAM_SYNC.md §3.4.
package scheduler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/khc8655/llmproxy2/internal/filelock"
	"github.com/khc8655/llmproxy2/internal/obs"
	"github.com/khc8655/llmproxy2/internal/steady"
)

// CooldownManager tracks temporary, persistent, and permanent cooldowns.
type CooldownManager struct {
	saveMu    sync.Mutex
	mu        sync.RWMutex
	cooldowns map[string]time.Time // key: "p:{provider}:k:{keyID}" or "p:{provider}:m:{model}" -> expiresAt
	permanent map[string]bool      // for 410 Gone
	auth      map[string]authStrikes
	banFile   string // path to key_bans.json (empty for RoleLite, non-empty for RoleFull)
}

// PersistedBan represents a single persistent ban entry written to key_bans.json.
type PersistedBan struct {
	Target    string `json:"target"`
	ExpiresAt string `json:"expires_at,omitempty"` // RFC3339
	Permanent bool   `json:"permanent,omitempty"`
	Reason    string `json:"reason,omitempty"`
	Provider  string `json:"provider,omitempty"`
	KeyID     string `json:"key_id,omitempty"`
	Model     string `json:"model,omitempty"`
}

// PersistedBansData represents the JSON envelope for key_bans.json.
type PersistedBansData struct {
	Version int                     `json:"_version"`
	Bans    map[string]PersistedBan `json:"bans"`
}

// NewCooldownManager creates a CooldownManager.
// If banFile is non-empty (RoleFull), it loads valid unexpired bans from disk.
// If banFile is omitted or empty (RoleLite), zero disk I/O occurs.
func NewCooldownManager(banFile ...string) *CooldownManager {
	filePath := ""
	if len(banFile) > 0 {
		filePath = banFile[0]
	}
	cm := &CooldownManager{
		cooldowns: make(map[string]time.Time),
		permanent: make(map[string]bool),
		auth:      make(map[string]authStrikes),
		banFile:   filePath,
	}
	if filePath != "" {
		_ = cm.loadBansLocked()
	}
	return cm
}

// SetBanFile configures the persistent ban file path and reloads valid bans.
// If path is empty, persistent disk I/O is disabled.
func (m *CooldownManager) SetBanFile(path string) error {
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.banFile = path
	if path != "" {
		return m.loadBansLocked()
	}
	return nil
}

// BanFile returns the active ban file path.
func (m *CooldownManager) BanFile() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.banFile
}

// LoadBans reloads unexpired bans from the configured ban file.
func (m *CooldownManager) LoadBans() error {
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.loadBansLocked()
}

func (m *CooldownManager) loadBansLocked() error {
	if m.banFile == "" {
		return nil
	}
	// Reads may use the last complete snapshot even when the advisory lock
	// times out: writers replace the file by atomic rename, never in place.
	unlock, _ := filelock.Lock(m.banFile+".lock", filelock.Wait)
	defer unlock()

	data, err := steady.ReadFile(m.banFile)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}

	var envelope PersistedBansData
	if err := json.Unmarshal(data, &envelope); err != nil {
		return err
	}

	now := time.Now()
	for target, ban := range envelope.Bans {
		if ban.Permanent {
			m.permanent[target] = true
			continue
		}
		if ban.ExpiresAt != "" {
			exp, err := time.Parse(time.RFC3339, ban.ExpiresAt)
			if err == nil && now.Before(exp) {
				m.cooldowns[target] = exp
				if ban.Reason == authBanReason {
					m.auth[target] = authStrikes{count: 1, until: exp}
				}
			}
		}
	}
	return nil
}

// SaveBans persists active bans (>= 300s or permanent) to key_bans.json.
func (m *CooldownManager) SaveBans() error {
	// Serialize before taking a snapshot so an older write cannot win.
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	m.mu.RLock()
	path := m.banFile
	if path == "" {
		m.mu.RUnlock()
		return nil
	}
	now := time.Now()
	bans := make(map[string]PersistedBan)

	// Persist active cooldowns >= 300s, and auth rests of any length
	for target, exp := range m.cooldowns {
		if now.Before(exp) {
			dur := exp.Sub(now)
			auth := now.Before(m.auth[target].until)
			if dur >= 300*time.Second || auth {
				entry := parseCooldownTarget(target)
				bans[target] = PersistedBan{
					Target:    target,
					ExpiresAt: exp.Format(time.RFC3339),
					Permanent: false,
					Provider:  entry.Provider,
					KeyID:     entry.KeyID,
					Model:     entry.Model,
				}
				if auth {
					ban := bans[target]
					ban.Reason = authBanReason
					bans[target] = ban
				}
			}
		}
	}

	// Persist permanent bans (410 Gone)
	for target := range m.permanent {
		entry := parseCooldownTarget(target)
		bans[target] = PersistedBan{
			Target:    target,
			Permanent: true,
			Provider:  entry.Provider,
			KeyID:     entry.KeyID,
			Model:     entry.Model,
		}
	}

	m.mu.RUnlock()
	dir := filepath.Dir(path)
	if dir != "" && dir != "." {
		_ = os.MkdirAll(dir, 0o700)
	}

	unlock, held := filelock.Lock(path+".lock", filelock.Wait)
	defer unlock()
	if !held && !unsupportedBanLock(path+".lock") {
		// A contended lock now times out sooner after the first wait. Never
		// replace another writer's snapshot merely because that wait expired.
		return errors.New("cooldown state file lock unavailable: bans retained in memory, not saved")
	}

	envelope := PersistedBansData{
		Version: 1,
		Bans:    bans,
	}

	b, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		return err
	}
	return steady.WriteFile(path, b, 0o600)
}

// KeyTarget returns key-level target identifier.
func KeyTarget(provider, keyID string) string {
	return "p:" + provider + ":k:" + keyID
}

// KeyModelTarget returns key-and-model-level target identifier.
func KeyModelTarget(provider, keyID, model string) string {
	return "p:" + provider + ":k:" + keyID + ":m:" + model
}

// ModelTarget returns model-level target identifier.
func ModelTarget(provider, model string) string {
	return "p:" + provider + ":m:" + model
}

// IsCooledDown checks if either the key, key-model, or the model is currently cooled down.
func (m *CooldownManager) IsCooledDown(provider, model, keyID string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()

	kt := KeyTarget(provider, keyID)
	if m.permanent[kt] {
		return true
	}
	if until, ok := m.cooldowns[kt]; ok && time.Now().Before(until) {
		return true
	}

	kmt := KeyModelTarget(provider, keyID, model)
	if until, ok := m.cooldowns[kmt]; ok && time.Now().Before(until) {
		return true
	}
	// An empty model marks account-wide quota exhaustion (HTTP 402).
	if time.Now().Before(m.cooldowns[KeyModelTarget(provider, keyID, "")]) {
		return true
	}

	mt := ModelTarget(provider, model)
	if until, ok := m.cooldowns[mt]; ok && time.Now().Before(until) {
		return true
	}

	return false
}

// RemainingFor returns how long the key/model stays cooled down (0 when not cooled).
// Used to explain why a request skipped a candidate instead of dialing it.
func (m *CooldownManager) RemainingFor(provider, model, keyID string) time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()

	return max(0, time.Until(m.temporaryUntilLocked(provider, model, keyID))).Round(time.Second)
}

// readyAt returns zero for an immediately eligible source and false for a
// permanently disabled Key. The exact expiry lets queues wake without polling.
func (m *CooldownManager) readyAt(provider, model, keyID string, now time.Time) (time.Time, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	if len(m.permanent) > 0 && m.permanent[KeyTarget(provider, keyID)] {
		return time.Time{}, false
	}
	if len(m.cooldowns) > 0 {
		if until := m.temporaryUntilLocked(provider, model, keyID); until.After(now) {
			return until, true
		}
	}
	return time.Time{}, true
}

func (m *CooldownManager) temporaryUntilLocked(provider, model, keyID string) time.Time {
	var latest time.Time
	for _, target := range []string{
		KeyTarget(provider, keyID),
		KeyModelTarget(provider, keyID, model),
		KeyModelTarget(provider, keyID, ""),
		ModelTarget(provider, model),
	} {
		if until := m.cooldowns[target]; until.After(latest) {
			latest = until
		}
	}
	return latest
}

func (m *CooldownManager) rateLimitRemaining(provider, model, keyID string) time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	now := time.Now()
	return max(0, m.cooldowns[KeyModelTarget(provider, keyID, model)].Sub(now),
		m.cooldowns[KeyModelTarget(provider, keyID, "")].Sub(now))
}

// A slow or broken stream on one credential does not establish a provider-wide failure.
func (m *CooldownManager) applyKeyCooldown(provider, keyID string, wait time.Duration) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	target := KeyTarget(provider, keyID)
	deadline := time.Now().Add(wait)
	if deadline.After(m.cooldowns[target]) {
		m.cooldowns[target] = deadline
	}
	return int(wait.Seconds())
}

// ParseNextQuotaReset parses a daily reset time string (e.g. "00:00+08:00", "08:00", "08:00:00", "12:00-05:00")
// and returns the next upcoming time.Time for that daily reset.
func ParseNextQuotaReset(resetAt string, now time.Time) (time.Time, error) {
	resetAt = strings.TrimSpace(resetAt)
	if resetAt == "" {
		return time.Time{}, errors.New("scheduler: empty quota_reset_at")
	}

	var hour, min, sec int
	var loc *time.Location

	if t, err := time.Parse("15:04:05-07:00", resetAt); err == nil {
		hour, min, sec = t.Hour(), t.Minute(), t.Second()
		loc = t.Location()
	} else if t, err := time.Parse("15:04-07:00", resetAt); err == nil {
		hour, min, sec = t.Hour(), t.Minute(), t.Second()
		loc = t.Location()
	} else if t, err := time.Parse("15:04:05", resetAt); err == nil {
		hour, min, sec = t.Hour(), t.Minute(), t.Second()
		loc = now.Location()
	} else if t, err := time.Parse("15:04", resetAt); err == nil {
		hour, min, sec = t.Hour(), t.Minute(), t.Second()
		loc = now.Location()
	} else {
		return time.Time{}, fmt.Errorf("scheduler: unrecognized quota_reset_at format: %q", resetAt)
	}

	nowInLoc := now.In(loc)
	target := time.Date(nowInLoc.Year(), nowInLoc.Month(), nowInLoc.Day(), hour, min, sec, 0, loc)
	if !target.After(now) {
		target = target.AddDate(0, 0, 1)
	}
	return target, nil
}

// Snapshot only after releasing the scheduler lock. Lite never takes the disk path.
func (m *CooldownManager) unlockAndSave(persist bool) {
	save := persist && m.banFile != ""
	m.mu.Unlock()
	if save {
		_ = m.SaveBans()
	}
}

// ApplyQuotaCooldown applies a cooldown until the next daily quota reset specified by resetAt (e.g. "00:00+08:00").
func (m *CooldownManager) ApplyQuotaCooldown(provider, model, keyID, resetAt string) (appliedSec int, target string, err error) {
	now := time.Now()
	nextReset, err := ParseNextQuotaReset(resetAt, now)
	if err != nil {
		return 0, "", err
	}

	m.mu.Lock()
	defer func() { m.unlockAndSave(appliedSec >= 300) }()

	target = KeyModelTarget(provider, keyID, model)
	if nextReset.After(m.cooldowns[target]) {
		m.cooldowns[target] = nextReset
	}
	appliedSec = int(nextReset.Sub(now).Seconds())
	return appliedSec, target, nil
}

// ApplyCooldown applies cooldown according to status code and error type.
func (m *CooldownManager) ApplyCooldown(
	provider, model, keyID string,
	status int,
	durRateLimit, durServerError, durNetwork, durAuth time.Duration,
) (appliedSec int, target string) {
	m.mu.Lock()
	// An auth rest is saved however short: a restart must not bring a refused key back early.
	struck := false
	defer func() { m.unlockAndSave(struck || appliedSec >= 300) }()

	now := time.Now()

	switch {
	case status == 410: // Permanent Gone
		target = KeyTarget(provider, keyID)
		m.permanent[target] = true
		return 86400 * 365, target

	case status == 401 || status == 403: // Key-level auth, resting longer each time
		target = KeyTarget(provider, keyID)
		if durAuth <= 0 {
			// Explicitly disabled (cooldown_auth_error_sec = 0): no ban, no entry.
			return 0, target
		}
		struck = true
		return int(m.strikeLocked(target, durAuth, now).Seconds()), target

	case status == 402: // Key-level billing
		target = KeyTarget(provider, keyID)
		if durAuth <= 0 {
			// Explicitly disabled (cooldown_auth_error_sec = 0): no ban, no entry.
			return 0, target
		}
		sec := int(durAuth.Seconds())
		m.cooldowns[target] = now.Add(durAuth)
		return sec, target

	case status == http.StatusBadRequest || status == http.StatusUnprocessableEntity:
		// Rejecting a payload tells us nothing about the next request on this key.
		return 0, ""

	case status == 429: // Rate limit is per Key/Model quota (RPM/TPM), NOT entire provider model!
		target = KeyModelTarget(provider, keyID, model)
		deadline := now.Add(durRateLimit)
		if deadline.After(m.cooldowns[target]) {
			m.cooldowns[target] = deadline
		}
		sec := int(m.cooldowns[target].Sub(now).Seconds())
		return sec, target

	case status >= 500 && status != 504: // Model-level server error
		target = ModelTarget(provider, model)
		sec := int(durServerError.Seconds())
		m.cooldowns[target] = now.Add(durServerError)
		return sec, target

	default: // Network timeout / connection error (e.g. 504)
		target = ModelTarget(provider, model)
		sec := int(durNetwork.Seconds())
		m.cooldowns[target] = now.Add(durNetwork)
		return sec, target
	}
}

// Clear removes cooldown for a specific target.
func (m *CooldownManager) Clear(target string) {
	m.mu.Lock()

	hadPerm := m.permanent[target]
	_, hadExp := m.cooldowns[target]
	delete(m.cooldowns, target)
	delete(m.permanent, target)
	delete(m.auth, target)

	m.unlockAndSave(hadPerm || hadExp)
}

// ClearKey removes cooldown for a specific key (including all model variants).
func (m *CooldownManager) ClearKey(provider, keyID string) {
	m.mu.Lock()

	kt := KeyTarget(provider, keyID)
	_, hadChanges := m.auth[kt]
	delete(m.auth, kt)
	if m.permanent[kt] {
		delete(m.permanent, kt)
		hadChanges = true
	}
	if exp, ok := m.cooldowns[kt]; ok {
		delete(m.cooldowns, kt)
		if time.Until(exp) >= 300*time.Second {
			hadChanges = true
		}
	}
	prefix := kt + ":"
	for k, exp := range m.cooldowns {
		if strings.HasPrefix(k, prefix) {
			delete(m.cooldowns, k)
			if time.Until(exp) >= 300*time.Second {
				hadChanges = true
			}
		}
	}
	m.unlockAndSave(hadChanges)
}

// CooldownEntry represents an active or permanent cooldown status.
type CooldownEntry struct {
	Target       string `json:"target"`
	Provider     string `json:"provider,omitempty"`
	Model        string `json:"model,omitempty"`
	KeyID        string `json:"key_id,omitempty"`
	ExpiresAt    string `json:"expires_at,omitempty"`
	RemainingSec int    `json:"remaining_sec"`
	Permanent    bool   `json:"permanent,omitempty"`
}

func parseCooldownTarget(target string) CooldownEntry {
	entry := CooldownEntry{Target: target}
	// e.g. "p:minimax:k:hk-01:m:m2" or "p:minimax:k:hk-01" or "p:minimax:m:m2"
	parts := strings.Split(target, ":")
	for i := 0; i < len(parts)-1; i++ {
		switch parts[i] {
		case "p":
			entry.Provider = parts[i+1]
		case "k":
			entry.KeyID = parts[i+1]
		case "m":
			entry.Model = parts[i+1]
		}
	}
	return entry
}

// Snapshot returns a snapshot of active cooldowns for models and keys.
func (m *CooldownManager) Snapshot() map[string]any {
	m.mu.RLock()
	defer m.mu.RUnlock()

	now := time.Now()
	var allItems []CooldownEntry
	var modelList []CooldownEntry
	var keyList []CooldownEntry

	for target, until := range m.cooldowns {
		if now.Before(until) {
			rem := int(until.Sub(now).Seconds())
			entry := parseCooldownTarget(target)
			entry.ExpiresAt = until.Format(time.RFC3339)
			entry.RemainingSec = rem
			entry.Permanent = false
			allItems = append(allItems, entry)
			if entry.KeyID != "" {
				keyList = append(keyList, entry)
			} else if entry.Model != "" {
				modelList = append(modelList, entry)
			}
		}
	}

	for target := range m.permanent {
		entry := parseCooldownTarget(target)
		entry.RemainingSec = -1
		entry.Permanent = true
		allItems = append(allItems, entry)
		if entry.KeyID != "" {
			keyList = append(keyList, entry)
		} else if entry.Model != "" {
			modelList = append(modelList, entry)
		}
	}

	return map[string]any{
		"ok":        true,
		"total":     len(allItems),
		"cooldowns": allItems,
		"models":    modelList,
		"keys":      keyList,
	}
}

// TryAttempt records an attempted key call during a single request.
type TryAttempt struct {
	Provider     string
	KeyID        string
	Model        string
	Status       int
	ErrorSnippet string
}

// CheckForbiddenAlike inspects failed attempts within a single request.
// If two different keys from the same provider fail with the exact same 400/403/422 status
// and similar error snippets, it indicates the client's request payload itself is invalid.
// Signals the scheduler to stop retrying. Only 403 can have applied a key cooldown.
// skipAlikeProvider decides what an alike client error (CheckForbiddenAlike) means
// in a route with several providers. Two keys of one provider rejecting a request
// alike may mean the request is wrong, or only that those keys lack the model or
// plan. While a later candidate of another provider remains, provider is marked
// rejected for this request and the walk goes on; otherwise the caller returns
// the error as before.
func skipAlikeProvider(rest []*CandidateKey, provider string, rejected map[string]bool) bool {
	for _, c := range rest {
		if c != nil && c.Provider != nil && c.Provider.ID != provider && !rejected[c.Provider.ID] {
			rejected[provider] = true
			return true
		}
	}
	return false
}

// traceConnected reports through connected whether req ever got a connection.
// A request that failed without one says nothing about the key: every key of
// that provider dials the same address.
func traceConnected(req *http.Request, connected *atomic.Bool) *http.Request {
	trace := &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { connected.Store(true) }}
	return req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
}

// skipUnreachableProvider drops the rest of an unreachable provider from this
// request when another provider can still answer, and cools its other keys so
// the next requests do not each wait out the same dial.
func (s *Scheduler) skipUnreachableProvider(rest []*CandidateKey, provider string, rejected map[string]bool, d time.Duration) {
	if !skipAlikeProvider(rest, provider, rejected) {
		return
	}
	for _, c := range rest {
		if c != nil && c.Provider != nil && c.Provider.ID == provider && c.KeyEntry != nil {
			s.cooldowns.applyKeyCooldown(provider, c.KeyEntry.Label, d)
		}
	}
}

func CheckForbiddenAlike(attempts []TryAttempt, curr TryAttempt, cm *CooldownManager) bool {
	if curr.Status == 403 && classifyHTTPStatus(curr.Status, []byte(curr.ErrorSnippet)) != ReasonAuthInvalid {
		return false
	}
	if curr.Status != 400 && curr.Status != 403 && curr.Status != 422 {
		return false
	}

	for _, prev := range attempts {
		if prev.Provider == curr.Provider && prev.KeyID != curr.KeyID && prev.Status == curr.Status {
			// Compare error snippet fingerprints (similarity)
			prevWords := cleanWords(prev.ErrorSnippet)
			currWords := cleanWords(curr.ErrorSnippet)
			isAlike := false
			if prevWords == currWords {
				isAlike = true
			} else if prevWords != "" && currWords != "" && (strings.Contains(currWords, prevWords) || strings.Contains(prevWords, currWords)) {
				isAlike = true
			} else if prev.ErrorSnippet == curr.ErrorSnippet {
				isAlike = true
			}

			if isAlike {
				if curr.Status == http.StatusForbidden {
					cm.ClearKey(prev.Provider, prev.KeyID)
					cm.ClearKey(curr.Provider, curr.KeyID)
				}
				return true
			}
		}
	}
	return false
}

func cleanWords(s string) string {
	s = strings.ToLower(obs.ScrubString(s))
	// Keep alphanumeric words only
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// The frozen filelock helper returns false for both contention and unsupported
// filesystems. Only degrade to atomic replacement for explicit lack of support.
func unsupportedBanLock(path string) bool {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	held, err := filelock.TryLock(f)
	if held {
		filelock.Unlock(f)
	}
	return errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.ENOSYS) || errors.Is(err, syscall.ENOLCK)
}
