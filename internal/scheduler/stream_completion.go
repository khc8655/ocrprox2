package scheduler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/khc8655/llmproxy2/internal/adapters"
)

var errTruncatedStream = errors.New("upstream stream ended before its completion event")
var errNoAnswer = errors.New("upstream stream ended with reasoning but no answer or tool call")

type streamFailure struct {
	status  int
	message string
}

func (f *streamFailure) Error() string { return f.message }

type streamEvent struct {
	content   bool
	end       bool
	terminal  bool
	lifecycle bool
	failure   *streamFailure
}

// Inspect the opening for real output and the closing for protocol completion.
// As in Magpie's fallback.go, an error frame is an upstream failure even under 200.
func inspectStreamEvent(event string, payload []byte, opening *streamOpening) streamEvent {
	if bytes.Equal(payload, []byte("[DONE]")) {
		return streamEvent{end: true, terminal: true}
	}
	if opening == nil && event == "" &&
		!bytes.Contains(payload, []byte(`"error"`)) &&
		!bytes.Contains(payload, []byte(`"finish_reason"`)) &&
		!bytes.Contains(payload, []byte(`"message_stop"`)) &&
		!bytes.Contains(payload, []byte(`"response.completed"`)) &&
		!bytes.Contains(payload, []byte(`"response.incomplete"`)) &&
		!bytes.Contains(payload, []byte(`"response.failed"`)) &&
		!bytes.Contains(payload, []byte(`"code"`)) {
		return streamEvent{}
	}

	var frame struct {
		Type         string
		Delta        json.RawMessage
		ContentBlock json.RawMessage `json:"content_block"`
		Item         json.RawMessage
		Response     json.RawMessage
		Choices      []struct {
			Index        int
			Delta        json.RawMessage
			Message      json.RawMessage
			Text         string
			FinishReason string `json:"finish_reason"`
		}
	}
	parsed := json.Unmarshal(payload, &frame) == nil
	if event == "" {
		event = frame.Type
	}
	if bytes.Contains(payload, []byte(`"error"`)) || bytes.Contains(payload, []byte(`"code"`)) || bytes.Contains(payload, []byte(`"failed"`)) {
		if status, message, found := errInSuccessBody(payload); found {
			return streamEvent{failure: newStreamFailure(status, message, payload)}
		}
	}
	if event == "error" || event == "response.failed" {
		if status, message, found := errInSuccessBody(frame.Response); found {
			return streamEvent{failure: newStreamFailure(status, message, frame.Response)}
		}
		return streamEvent{failure: newStreamFailure(http.StatusBadGateway, "upstream returned a stream error event", payload)}
	}
	if !parsed && event != "message_stop" {
		return streamEvent{}
	}

	var result streamEvent
	for _, choice := range frame.Choices {
		if choice.FinishReason == "error" {
			return streamEvent{failure: &streamFailure{http.StatusBadGateway, "upstream finished the stream with an error"}}
		}
		result.end = result.end || choice.FinishReason != ""
		if opening != nil && !result.content {
			result.content = strings.TrimSpace(choice.Text) != "" ||
				opening.chatOutput(choice.Delta, choice.Index, choice.FinishReason != "") ||
				opening.chatOutput(choice.Message, choice.Index, choice.FinishReason != "")
		}
	}
	switch event {
	case "response.created", "response.in_progress":
		result.lifecycle = opening != nil
	case "message_stop", "response.completed", "response.incomplete":
		result.end = true
		result.terminal = true
		if opening != nil {
			result.content = result.content || responseHasStreamOutput(frame.Response)
		}
	case "content_block_start", "content_block_delta":
		result.content = opening != nil && (hasStreamContent(frame.ContentBlock) || hasStreamContent(frame.Delta) ||
			opening.liveThinking && (hasThinking(frame.ContentBlock) || hasThinking(frame.Delta)))
	case "response.output_item.added", "response.output_item.done":
		result.content = opening != nil && hasStreamContent(frame.Item)
	case "response.output_text.delta", "response.refusal.delta", "response.function_call_arguments.delta",
		"response.custom_tool_call_input.delta", "response.output_audio.delta", "response.audio.delta":
		result.content = opening != nil && strings.TrimSpace(jsonString(frame.Delta)) != ""
	case "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
		result.content = opening != nil && opening.liveThinking && strings.TrimSpace(jsonString(frame.Delta)) != ""
	}
	return result
}

func newStreamFailure(status int, message string, payload []byte) *streamFailure {
	if status == http.StatusBadGateway {
		if named := namedStatusOf(payload); named != 0 {
			status = named
		} else {
			switch strings.ToLower(extractErrType(payload)) {
			case "rate_limit_error", "rate_limit_exceeded", "too_many_requests", "resource_exhausted":
				status = http.StatusTooManyRequests
			}
		}
	}
	return &streamFailure{status: status, message: message}
}

type streamOutput struct {
	Type, Text, Refusal string
	PartialJSON         string `json:"partial_json"`
	Content, Audio      json.RawMessage
	ToolCalls           []streamToolCall `json:"tool_calls"`
	FunctionCall        streamToolCall   `json:"function_call"`
	ID, Name            string
	CallID              string `json:"call_id"`
	ExtraContent        struct {
		Google struct{ Thought bool }
	} `json:"extra_content"`
}

type streamToolCall struct {
	ID, Name, Arguments string
	Function            struct{ Name, Arguments string }
}

func (call streamToolCall) present() bool {
	return call.ID != "" || call.Name != "" || call.Function.Name != "" ||
		strings.TrimSpace(call.Arguments) != "" || strings.TrimSpace(call.Function.Arguments) != ""
}

func (o streamOutput) hasOutputPart() bool {
	if o.ExtraContent.Google.Thought {
		return false
	}
	switch o.Type {
	case "", "message", "text", "text_delta", "output_text", "refusal":
		return strings.TrimSpace(o.Text) != "" || strings.TrimSpace(o.Refusal) != "" || hasChatValue(o.Audio)
	case "audio", "output_audio":
		return hasChatValue(o.Audio)
	case "tool_use", "server_tool_use", "function_call", "custom_tool_call":
		return o.ID != "" || o.CallID != "" || o.Name != ""
	case "input_json_delta":
		return strings.TrimSpace(o.PartialJSON) != ""
	default:
		return false
	}
}

func hasStreamOutputParts(raw json.RawMessage) bool {
	if len(raw) == 0 || raw[0] != '[' {
		return false
	}
	var parts []streamOutput
	if json.Unmarshal(raw, &parts) != nil {
		return false
	}
	for _, part := range parts {
		if part.hasOutputPart() {
			return true
		}
	}
	return false
}

func hasStreamContent(raw json.RawMessage) bool {
	var output streamOutput
	if len(raw) == 0 || json.Unmarshal(raw, &output) != nil {
		return false
	}
	return output.hasOutputPart() || (output.Type == "message" && !output.ExtraContent.Google.Thought &&
		hasStreamOutputParts(output.Content))
}

// hasThinking reports reasoning text a client can be shown. Signatures, empty
// thinking blocks and redacted blocks carry nothing to read.
func hasThinking(raw json.RawMessage) bool {
	var fields map[string]json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &fields) != nil {
		return false
	}
	for _, key := range []string{"reasoning_content", "reasoning", "reasoning_details", "thinking"} {
		value := bytes.TrimSpace(fields[key])
		if len(value) != 0 && value[0] == '"' {
			if strings.TrimSpace(jsonString(value)) != "" {
				return true
			}
		} else if hasChatValue(value) {
			return true
		}
	}
	_, thought := chatContent(fields["content"])
	return thought
}

// Track adapted thought tags across frames without transforming the buffered
// upstream bytes. The selected attempt still uses the normal output filter.
type streamOpening struct {
	thoughtMarker string
	// liveThinking releases the stream on the first reasoning text, for a client
	// that is reading it as it comes. Every other caller waits for an answer, so
	// a reply that only thought can still move to another source.
	liveThinking bool
	splitters    map[int]*adapters.ThoughtStreamSplitter
}

func (s *streamOpening) chatOutput(raw json.RawMessage, index int, finished bool) bool {
	var output streamOutput
	if len(raw) != 0 && json.Unmarshal(raw, &output) != nil {
		return false
	}
	if output.FunctionCall.present() {
		return true
	}
	for _, call := range output.ToolCalls {
		if call.present() {
			return true
		}
	}
	var text string
	if len(output.Content) != 0 && output.Content[0] == '"' {
		_ = json.Unmarshal(output.Content, &text)
	}
	splitter := s.splitters[index]
	if splitter == nil && s.thoughtMarker != "" && strings.Contains(text, "<") {
		if s.splitters == nil {
			s.splitters = make(map[int]*adapters.ThoughtStreamSplitter)
		}
		splitter = adapters.NewThoughtStreamSplitter(s.thoughtMarker)
		s.splitters[index] = splitter
	}
	var thought string
	if splitter != nil {
		thought, text = splitter.Feed(text)
		if finished {
			held, tail := splitter.Flush()
			thought += held
			text += tail
		}
	}
	if s.liveThinking && (hasThinking(raw) || strings.TrimSpace(thought) != "" ||
		output.ExtraContent.Google.Thought && strings.TrimSpace(text) != "") {
		return true
	}
	return output.hasOutputPart() || (!output.ExtraContent.Google.Thought &&
		(strings.TrimSpace(text) != "" || hasStreamOutputParts(output.Content)))
}

func responseHasStreamOutput(raw json.RawMessage) bool {
	var response struct{ Output []json.RawMessage }
	if json.Unmarshal(raw, &response) == nil {
		for _, item := range response.Output {
			if hasStreamContent(item) {
				return true
			}
		}
	}
	return false
}

// streamCompletion observes the forwarded bytes without delaying writes. Normal
// chunks require only a scan for event markers; a line split across reads is
// bounded like the usage tracker. A protocol end marker distinguishes a normal
// close from a 200 stream that simply disappeared.
type streamCompletion struct {
	usage       *StreamUsageTracker
	hourUsage   *StreamUsageTracker // nil unless backup cache evidence is needed without observability
	tail        []byte
	discard     bool
	event       string
	ended       bool
	pendingStop bool
	terminal    bool
	failure     *streamFailure
	// answer is set for a stream released on its thinking: it keeps looking for
	// the answer, so that one which never came still counts against the source.
	answer   *streamOpening
	answered bool
	name     string // any event name, for frames that carry their type only there
}

func (s *streamCompletion) unanswered() bool { return s.answer != nil && !s.answered }

func (s *streamCompletion) Write(p []byte) (int, error) {
	const maxInspectLine = MaxPeekBufferBytes
	n := len(p)
	for len(p) > 0 && s.failure == nil {
		line, rest, newline := bytes.Cut(p, []byte("\n"))
		if len(s.tail)+len(line) > maxInspectLine {
			s.tail = s.tail[:0]
			s.discard = true
		}
		if !newline {
			if !s.discard {
				s.tail = append(s.tail, line...)
			}
			break
		}
		if !s.discard {
			if len(s.tail) != 0 {
				s.tail = append(s.tail, line...)
				line = s.tail
			}
			s.inspectLine(line)
		} else if s.event != "" {
			// Preserve an explicit terminal/error event even beyond the inspection budget.
			s.inspectLine([]byte("data: {}"))
		}
		if cap(s.tail) > 64<<10 {
			s.tail = nil
		}
		s.tail = s.tail[:0]
		s.discard = false
		p = rest
	}
	if s.failure != nil {
		return n, s.failure
	}
	return n, nil
}

func (s *streamCompletion) inspectLine(line []byte) {
	line = bytes.TrimSpace(line)
	switch {
	case len(line) == 0:
		s.event, s.name = "", ""
		s.terminal = s.terminal || s.pendingStop
	case bytes.HasPrefix(line, []byte("event:")):
		event := bytes.TrimSpace(line[len("event:"):])
		if s.unanswered() {
			s.name = string(event)
		}
		switch string(event) {
		case "error", "response.failed", "message_stop", "response.completed", "response.incomplete":
			s.event = string(event)
		default:
			s.event = ""
		}
	case bytes.HasPrefix(line, []byte("data:")):
		payload := bytes.TrimSpace(line[len("data:"):])
		if s.usage != nil {
			s.usage.observePayload(payload)
		}
		if s.hourUsage != nil {
			s.hourUsage.parseHourUsage(payload)
		}
		event := s.event
		var opening *streamOpening
		if s.unanswered() {
			opening = s.answer
			if event == "" {
				event = s.name
			}
		}
		frame := inspectStreamEvent(event, payload, opening)
		s.answered = s.answered || frame.content
		s.ended = s.ended || frame.end
		s.pendingStop = s.pendingStop || frame.terminal
		s.failure = frame.failure
	case bytes.HasPrefix(line, []byte("{")):
		if status, message, found := errInSuccessBody(line); found {
			s.failure = newStreamFailure(status, message, line)
		}
	}
}

func (s *streamCompletion) result(readErr error) error {
	if s.failure == nil && len(s.tail) != 0 {
		s.inspectLine(s.tail)
	}
	if s.failure != nil {
		return s.failure
	}
	if s.ended {
		return nil
	}
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return readErr
	}
	return errTruncatedStream
}
