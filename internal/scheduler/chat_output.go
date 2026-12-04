package scheduler

import (
	"bytes"
	"encoding/json"

	"github.com/khc8655/llmproxy2/internal/adapters"
)

type chatOutput struct {
	Choices json.RawMessage `json:"choices"`
	Usage   json.RawMessage `json:"usage"`
}

// Only classify replies with evidence of thinking. A refusal, audio reply or
// tool call may legitimately have a null or empty message.content.
func (o chatOutput) reasoningOnly() bool {
	var choices []struct {
		Message      map[string]json.RawMessage `json:"message"`
		Text         json.RawMessage            `json:"text"`
		FinishReason string                     `json:"finish_reason"`
	}
	if json.Unmarshal(o.Choices, &choices) != nil || len(choices) == 0 {
		return false
	}
	hasReasoning := false
	for _, choice := range choices {
		switch choice.FinishReason {
		case "tool_calls", "function_call", "content_filter":
			return false
		}
		if hasChatValue(choice.Text) {
			return false
		}
		for _, field := range []string{"tool_calls", "function_call", "audio", "refusal"} {
			if hasChatValue(choice.Message[field]) {
				return false
			}
		}
		var extra map[string]any
		if raw := choice.Message["extra_content"]; len(raw) != 0 && json.Unmarshal(raw, &extra) == nil &&
			adapters.IsMarkedGeminiThought(map[string]any{"extra_content": extra}) {
			hasReasoning = hasReasoning || hasChatValue(choice.Message["content"])
		} else if visible, reasoning := chatContent(choice.Message["content"]); visible {
			return false
		} else {
			hasReasoning = hasReasoning || reasoning
		}
		for _, field := range []string{"reasoning_content", "reasoning", "reasoning_details", "thinking"} {
			hasReasoning = hasReasoning || hasChatValue(choice.Message[field])
		}
	}
	if hasReasoning {
		return true
	}
	var usage struct {
		ReasoningTokens int `json:"reasoning_tokens"`
		Completion      struct {
			ReasoningTokens int `json:"reasoning_tokens"`
		} `json:"completion_tokens_details"`
	}
	return json.Unmarshal(o.Usage, &usage) == nil &&
		(usage.ReasoningTokens > 0 || usage.Completion.ReasoningTokens > 0)
}

func chatContent(raw json.RawMessage) (visible, reasoning bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '[' {
		return hasChatValue(raw), false
	}
	var parts []json.RawMessage
	if json.Unmarshal(raw, &parts) != nil {
		return true, false
	}
	for _, part := range parts {
		if !hasChatValue(part) {
			continue
		}
		var block struct {
			Type string          `json:"type"`
			Text json.RawMessage `json:"text"`
		}
		if json.Unmarshal(part, &block) != nil {
			return true, reasoning
		}
		switch block.Type {
		case "thinking", "redacted_thinking", "reasoning", "reasoning_text":
			reasoning = true
		case "text", "output_text":
			if hasChatValue(block.Text) {
				return true, reasoning
			}
		default:
			return true, reasoning
		}
	}
	return false, reasoning
}

func hasChatValue(raw json.RawMessage) bool {
	b := bytes.TrimSpace(raw)
	switch string(b) {
	case "", "null", "false", "0":
		return false
	}
	switch b[0] {
	case '"':
		return jsonString(b) != ""
	case '{', '[':
		return len(b) >= 2 && len(bytes.TrimSpace(b[1:len(b)-1])) > 0
	}
	return true
}
