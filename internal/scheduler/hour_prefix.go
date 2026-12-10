package scheduler

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"strings"
	"time"
)

// hourPrefix is immutable once published with its overflow entry. No prompt,
// response, or credential is saved. The long window belongs to a concrete
// model on a concrete upstream, not to a similarly named key after rotation.
type hourPrefix struct {
	owner          [sha256.Size]byte
	tokens         int
	until, started time.Time
}

// Hash separately length-framed fields: names and session IDs can contain
// separators. Keep only this digest; neither a long-lived secret nor a URL
// containing credentials remains attached to the prefix.
func hourOwner(route string, id SessionIdentity, c *CandidateKey) (out [sha256.Size]byte) {
	h := sha256.New()
	var size [8]byte
	for _, part := range [...]string{route, id.Key, id.AgentID, c.Provider.ID, c.TargetModel, c.KeyTag,
		c.KeyEntry.ID, c.KeyEntry.Key, c.Provider.BaseURL, c.Provider.AnthropicBaseURL} {
		binary.LittleEndian.PutUint64(size[:], uint64(len(part)))
		h.Write(size[:])
		h.Write([]byte(part))
	}
	h.Sum(out[:0])
	return out
}

func explicitHourSession(id SessionIdentity) bool {
	// A provider cache key or shared opening prompt is not a conversation id.
	return strings.HasPrefix(id.Key, "hdr:") || strings.HasPrefix(id.Key, "conv:") || strings.HasPrefix(id.Key, "meta:")
}

func (h *hourPrefix) live(now time.Time) bool { return h != nil && now.Before(h.until) }

func (h *hourPrefix) matches(route string, id SessionIdentity, c *CandidateKey) bool {
	return h != nil && c != nil && c.Provider != nil && c.KeyEntry != nil && h.owner == hourOwner(route, id, c)
}

// The prior read plus a one-hour write is the measurable protected prefix.
// Only a read covering that whole prefix renews it. A smaller reported read
// means compaction/a different prefix. Missing usage never renews the clock.
func (h *hourPrefix) after(route string, id SessionIdentity, c *CandidateKey, u *StreamUsageTracker, now time.Time) *hourPrefix {
	if u != nil && u.hourWrite > 0 && c != nil && c.KeyEntry != nil && c.Provider != nil {
		n := u.hourRead + u.hourWrite
		if n < 1024 {
			return nil
		}
		return &hourPrefix{owner: hourOwner(route, id, c), tokens: n, until: now.Add(time.Hour), started: id.started}
	}
	if !h.live(now) || !h.matches(route, id, c) {
		return nil
	}
	if u == nil || !u.hourReadReported {
		return h
	}
	if u.hourRead < h.tokens {
		return nil
	}
	fresh := *h
	fresh.until = now.Add(time.Hour)
	fresh.started = id.started
	return &fresh
}

// Called on eligible backup Messages replies only, when the normal usage
// observer isn't already parsing them. Large model output isn't decoded:
// ignore non-usage frames, then expose only the envelope's usage object to
// the existing Anthropic counter parser. A quoted "usage" in text is not data.
func (t *StreamUsageTracker) parseHourUsage(payload []byte) {
	if !bytes.Contains(payload, []byte(`"usage"`)) {
		return
	}
	m := scanTopLevelJSONFields(payload)
	var usage []byte
	switch string(m["type"]) {
	case `"message"`, `"message_delta"`:
		usage = m["usage"]
	case `"message_start"`:
		usage = scanTopLevelJSONFields(m["message"])["usage"]
	default:
		return
	}
	if !bytes.Contains(usage, []byte("cache_")) && !bytes.Contains(usage, []byte("ephemeral_1h")) {
		return
	}
	var u map[string]any
	if json.Unmarshal(usage, &u) == nil {
		t.extractAnthropicUsage(u)
	}
}
