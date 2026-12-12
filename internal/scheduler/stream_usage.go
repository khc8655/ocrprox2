package scheduler

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
)

// StreamUsageTracker inspects SSE event streams in real time as bytes flow to the client,
// extracting usage tokens (input, output, cache read/write, reasoning) and stop reasons
// for OpenAI chat, OpenAI /v1/responses, and Anthropic messages protocols with zero buffering delay.
type StreamUsageTracker struct {
	StartTime       time.Time
	FirstChunkTime  time.Time
	FirstTextTime   time.Time
	TTFTMillis      int64
	FirstTextMillis int64
	FlowMillis      int64

	InTokens           int
	OutTokens          int
	TotalTokens        int
	CacheReadTokens    int
	CacheReadReported  bool
	CacheWriteTokens   int
	CacheWrite1hTokens int
	// Canonical Anthropic counters only, collected from the same usage pass.
	hourWrite, hourRead int
	hourReadReported    bool
	ReasoningTokens     int
	StopReason          string

	lines           streamCompletion
	hasRecordedTTFT bool
	lastOutputTime  time.Time
	sawReasoning    bool
	opening         streamOpening
}

// NewStreamUsageTracker creates a StreamUsageTracker initialized with request start time and pre-computed TTFT.
func NewStreamUsageTracker(reqStart time.Time, ttftMillis int64) *StreamUsageTracker {
	if reqStart.IsZero() {
		reqStart = time.Now()
	}
	return &StreamUsageTracker{
		StartTime:       reqStart,
		TTFTMillis:      ttftMillis,
		hasRecordedTTFT: ttftMillis > 0,
		FirstChunkTime:  time.Now(),
	}
}

func (t *StreamUsageTracker) Write(chunk []byte) (int, error) {
	t.FeedChunk(chunk)
	return len(chunk), nil
}

// FeedChunk inspects an arbitrary streamed byte slice as it flows through the proxy.
func (t *StreamUsageTracker) FeedChunk(chunk []byte) {
	if len(chunk) == 0 {
		return
	}

	if !t.hasRecordedTTFT {
		trimmed := bytes.TrimSpace(chunk)
		if len(trimmed) > 0 && !bytes.HasPrefix(trimmed, []byte(":")) {
			t.FirstChunkTime = time.Now()
			t.TTFTMillis = time.Since(t.StartTime).Milliseconds()
			t.hasRecordedTTFT = true
		}
	}

	t.lines.usage = t
	_, _ = t.lines.Write(chunk)
}

// The scheduler shares one bounded line reader with completion tracking.
// Skip metadata, heartbeats and terminal markers before decoding JSON.
func (t *StreamUsageTracker) observePayload(payload []byte) {
	if !bytes.Contains(payload, []byte(`"usage"`)) && !bytes.Contains(payload, []byte(`"choices"`)) &&
		!bytes.Contains(payload, []byte(`"delta"`)) && !bytes.Contains(payload, []byte(`"content_block"`)) &&
		!bytes.Contains(payload, []byte(`"item"`)) && !bytes.Contains(payload, []byte(`"response"`)) &&
		!bytes.Contains(payload, []byte(`"stop_reason"`)) {
		return
	}
	var obj map[string]any
	if json.Unmarshal(payload, &obj) != nil {
		return
	}
	t.ParseJSON(obj)
	t.observeOutput(obj, payload, time.Now())
}

func (t *StreamUsageTracker) observeOutput(obj map[string]any, payload []byte, observed time.Time) {
	typ, _ := obj["type"].(string)
	visible := false
	complex := false
	switch typ {
	case "":
		choices, _ := obj["choices"].([]any)
		if len(choices) == 0 {
			return
		}
		for _, entry := range choices {
			choice, _ := entry.(map[string]any)
			delta, _ := choice["delta"].(map[string]any)
			reasoning, _ := delta["reasoning_content"].(string)
			altReasoning, _ := delta["reasoning"].(string)
			content, isText := delta["content"].(string)
			// Plain chat deltas are already decoded. Only structured or tagged output
			// needs the full opening parser.
			complex = complex || t.opening.thoughtMarker != "" || len(delta) != 1 || !isText
			visible = visible || strings.TrimSpace(content) != ""
			t.sawReasoning = t.sawReasoning || reasoning != "" || altReasoning != "" ||
				(t.opening.thoughtMarker != "" && strings.Contains(content, "<"+t.opening.thoughtMarker))
		}
	case "content_block_start", "content_block_delta", "response.output_item.added":
		for _, field := range []string{"content_block", "delta", "item"} {
			part, _ := obj[field].(map[string]any)
			if part["type"] == "text_delta" {
				text, _ := part["text"].(string)
				visible = strings.TrimSpace(text) != ""
			}
			switch part["type"] {
			case "thinking", "thinking_delta", "redacted_thinking", "reasoning":
				t.sawReasoning = true
				return
			}
		}
	case "response.output_text.delta", "response.refusal.delta", "response.function_call_arguments.delta",
		"response.custom_tool_call_input.delta", "response.output_audio.delta", "response.audio.delta":
		text, _ := obj["delta"].(string)
		visible = strings.TrimSpace(text) != ""
	case "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
		t.sawReasoning = true
		return
	default:
		return // Lifecycle events and complete snapshots do not advance the output window.
	}
	if complex || (typ != "" && !visible) {
		visible = inspectStreamEvent("", payload, &t.opening).content
	}
	if !visible {
		return
	}
	if t.FirstTextTime.IsZero() {
		t.FirstTextTime = observed
		t.FirstTextMillis = observed.Sub(t.StartTime).Milliseconds()
	}
	t.lastOutputTime = observed
}

// outputWindowMillis follows Magpie's internal/usage/usage.go DecodeOf: a short
// burst after a long wait cannot tell us the upstream's generation speed.
func (t *StreamUsageTracker) outputWindowMillis() int64 {
	window := t.lastOutputTime.Sub(t.FirstTextTime).Milliseconds()
	out := t.OutTokens - t.ReasoningTokens
	if window < 100 || out <= 0 || (t.sawReasoning && t.ReasoningTokens == 0) ||
		(window < 1000 && t.FirstTextMillis > 4*window) || float64(out)*1000 > 10000*float64(window) {
		return 0
	}
	return window
}

// ParseJSON parses a single parsed JSON event object or non-streaming response body.
func (t *StreamUsageTracker) ParseJSON(obj map[string]any) {
	// 1. OpenAI Chat Completions choices finish_reason and text detection
	if chs, ok := obj["choices"].([]any); ok && len(chs) > 0 {
		if ch, ok := chs[0].(map[string]any); ok {
			if fr, ok := ch["finish_reason"].(string); ok && fr != "" {
				t.StopReason = fr
			}
		}
	}

	// 2. OpenAI Chat Completions top-level usage
	if u, ok := obj["usage"].(map[string]any); ok {
		if obj["object"] == "response" {
			t.extractResponsesUsage(u)
		} else {
			t.extractOpenAIUsage(u)
		}
	}

	// 3. OpenAI Responses API (/v1/responses)
	if resp, ok := obj["response"].(map[string]any); ok {
		if u, ok := resp["usage"].(map[string]any); ok {
			t.extractResponsesUsage(u)
		}
		if st, ok := resp["status"].(string); ok && st != "" && t.StopReason == "" {
			t.StopReason = st
		}
	}

	// 4. Anthropic Messages API
	typ, _ := obj["type"].(string)
	switch typ {
	case "message_start":
		if msg, ok := obj["message"].(map[string]any); ok {
			if u, ok := msg["usage"].(map[string]any); ok {
				t.extractAnthropicUsage(u)
			}
		}
	case "message_delta":
		if u, ok := obj["usage"].(map[string]any); ok {
			t.extractAnthropicUsage(u)
		}
		if delta, ok := obj["delta"].(map[string]any); ok {
			if sr, ok := delta["stop_reason"].(string); ok && sr != "" {
				t.StopReason = sr
			}
		}
	case "message":
		// Non-streaming Anthropic response
		if sr, ok := obj["stop_reason"].(string); ok && sr != "" {
			t.StopReason = sr
		}
		if u, ok := obj["usage"].(map[string]any); ok {
			t.extractAnthropicUsage(u)
		}
	}
}

func (t *StreamUsageTracker) extractOpenAIUsage(u map[string]any) {
	if pt := toInt(u["prompt_tokens"]); pt > t.InTokens {
		t.InTokens = pt
	}
	if ct := toInt(u["completion_tokens"]); ct > t.OutTokens {
		t.OutTokens = ct
	}
	if tt := toInt(u["total_tokens"]); tt > t.TotalTokens {
		t.TotalTokens = tt
	}
	if ptd, ok := u["prompt_tokens_details"].(map[string]any); ok {
		t.recordCacheRead(ptd["cached_tokens"])
	}
	t.recordCacheRead(u["prompt_cache_hit_tokens"])
	if ctd, ok := u["completion_tokens_details"].(map[string]any); ok {
		if rt := toInt(ctd["reasoning_tokens"]); rt > t.ReasoningTokens {
			t.ReasoningTokens = rt
		}
	}
}

func (t *StreamUsageTracker) extractResponsesUsage(u map[string]any) {
	if it := toInt(u["input_tokens"]); it > t.InTokens {
		t.InTokens = it
	}
	if ot := toInt(u["output_tokens"]); ot > t.OutTokens {
		t.OutTokens = ot
	}
	if tt := toInt(u["total_tokens"]); tt > t.TotalTokens {
		t.TotalTokens = tt
	}
	if itd, ok := u["input_tokens_details"].(map[string]any); ok {
		t.recordCacheRead(itd["cached_tokens"])
	}
	if otd, ok := u["output_tokens_details"].(map[string]any); ok {
		if rt := toInt(otd["reasoning_tokens"]); rt > t.ReasoningTokens {
			t.ReasoningTokens = rt
		}
	}
}

func (t *StreamUsageTracker) extractAnthropicUsage(u map[string]any) {
	if it := toInt(u["input_tokens"]); it > t.InTokens {
		t.InTokens = it
	}
	if ot := toInt(u["output_tokens"]); ot > t.OutTokens {
		t.OutTokens = ot
	}
	if count, ok := cacheCount(u["cache_read_input_tokens"]); ok {
		t.CacheReadReported, t.hourReadReported = true, true
		t.CacheReadTokens = max(t.CacheReadTokens, count)
		t.hourRead = max(t.hourRead, count)
	}
	if cw := toInt(u["cache_creation_input_tokens"]); cw > t.CacheWriteTokens {
		t.CacheWriteTokens = cw
	}
	if cc, ok := u["cache_creation"].(map[string]any); ok {
		if c1h, ok := cacheCount(cc["ephemeral_1h_input_tokens"]); ok && c1h > 0 {
			t.hourWrite = max(t.hourWrite, c1h)
			t.CacheWrite1hTokens = max(t.CacheWrite1hTokens, c1h)
		}
	}
	if c1h := toInt(u["cache_creation_1h_input_tokens"]); c1h > t.CacheWrite1hTokens {
		t.CacheWrite1hTokens = c1h
	}
	if c1h := toInt(u["ephemeral_1h_input_tokens"]); c1h > t.CacheWrite1hTokens {
		t.CacheWrite1hTokens = c1h
	}
}

func (t *StreamUsageTracker) recordCacheRead(raw any) {
	if count, ok := cacheCount(raw); ok {
		t.CacheReadReported = true
		t.CacheReadTokens = max(t.CacheReadTokens, count)
	}
}

func cacheCount(raw any) (int, bool) {
	switch v := raw.(type) {
	case float64:
		return int(v), v >= 0 && v == float64(int(v))
	case int:
		return v, v >= 0
	case int64:
		return int(v), v >= 0 && int64(int(v)) == v
	case json.Number:
		n, err := v.Int64()
		return int(n), err == nil && n >= 0 && int64(int(n)) == n
	default:
		return 0, false
	}
}

// Finish flushes any trailing buffer and calculates final flow metrics.
func (t *StreamUsageTracker) Finish() {
	if len(t.lines.tail) > 0 {
		t.FeedChunk([]byte("\n"))
		t.lines.tail = nil
	}
	if t.TotalTokens == 0 && (t.InTokens > 0 || t.OutTokens > 0) {
		t.TotalTokens = t.InTokens + t.OutTokens
	}
	if !t.FirstTextTime.IsZero() {
		t.FlowMillis = time.Since(t.FirstTextTime).Milliseconds()
	} else if !t.FirstChunkTime.IsZero() {
		t.FlowMillis = time.Since(t.FirstChunkTime).Milliseconds()
	} else if t.TTFTMillis > 0 {
		total := time.Since(t.StartTime).Milliseconds()
		t.FlowMillis = total - t.TTFTMillis
	}
	if t.FlowMillis < 0 {
		t.FlowMillis = 0
	}
}

func toInt(v any) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	default:
		return 0
	}
}
