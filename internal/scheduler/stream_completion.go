package scheduler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

var errTruncatedStream = errors.New("upstream stream ended before its completion event")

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
func inspectStreamEvent(event string, payload []byte, opening bool) streamEvent {
	if bytes.Equal(payload, []byte("[DONE]")) {
		return streamEvent{end: true, terminal: true}
	}
	if !opening && event == "" &&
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
	if status, message, found := errInSuccessBody(payload); found {
		return streamEvent{failure: newStreamFailure(status, message, payload)}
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
		if opening {
			result.content = result.content || choice.Text != "" || choice.FinishReason == "content_filter" ||
				hasStreamContent(choice.Delta) || hasStreamContent(choice.Message)
		}
	}
	switch event {
	case "response.created", "response.in_progress":
		result.lifecycle = opening
	case "message_stop", "response.completed", "response.incomplete":
		result.end = true
		result.terminal = true
		if opening {
			result.content = result.content || responseHasStreamOutput(frame.Response)
		}
	case "content_block_start", "content_block_delta":
		result.content = opening && (hasStreamContent(frame.ContentBlock) || hasStreamContent(frame.Delta))
	case "response.output_item.added", "response.output_item.done":
		result.content = opening && hasStreamContent(frame.Item)
	default:
		if opening && strings.HasPrefix(event, "response.") && strings.HasSuffix(event, ".delta") {
			result.content = jsonString(frame.Delta) != ""
		}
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

func hasStreamContent(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var parts map[string]json.RawMessage
	if json.Unmarshal(raw, &parts) != nil {
		return false
	}
	switch jsonString(parts["type"]) {
	case "tool_use", "server_tool_use", "function_call", "custom_tool_call", "redacted_thinking":
		return true
	}
	for _, key := range []string{"text", "thinking", "reasoning", "reasoning_content", "reasoning_details",
		"refusal", "content", "tool_calls", "function_call", "partial_json", "signature", "audio"} {
		value := bytes.TrimSpace(parts[key])
		switch string(value) {
		case "", "null", `""`, "[]", "{}":
		default:
			return true
		}
	}
	return false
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
	tail        []byte
	discard     bool
	event       string
	ended       bool
	pendingStop bool
	terminal    bool
	failure     *streamFailure
}

func (s *streamCompletion) Write(p []byte) (int, error) {
	const maxInspectLine = 64 << 10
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
		s.event = ""
		s.terminal = s.terminal || s.pendingStop
	case bytes.HasPrefix(line, []byte("event:")):
		event := bytes.TrimSpace(line[len("event:"):])
		switch string(event) {
		case "error", "response.failed", "message_stop", "response.completed", "response.incomplete":
			s.event = string(event)
		default:
			s.event = ""
		}
	case bytes.HasPrefix(line, []byte("data:")):
		frame := inspectStreamEvent(s.event, bytes.TrimSpace(line[len("data:"):]), false)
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
