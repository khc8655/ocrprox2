package upstream

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"runtime/debug"
	"strings"
)

type vertexObject = map[string]any

func vertexGenerate(client *http.Client, req *http.Request, base *url.URL) (*http.Response, error) {
	defer req.Body.Close()
	var chat vertexObject
	if err := json.NewDecoder(io.LimitReader(req.Body, 64<<20)).Decode(&chat); err != nil {
		return vertexError(req, http.StatusBadRequest, "Vertex AI Chat 请求格式无效"), nil
	}
	model, _ := chat["model"].(string)
	model = strings.TrimPrefix(model, "google/")
	if !vertexGeminiID.MatchString(model) {
		return vertexError(req, http.StatusBadRequest, "原生 Vertex 接口需要 Gemini 模型 ID"), nil
	}
	body, err := vertexChatBody(chat, model)
	if err != nil {
		return vertexError(req, http.StatusBadRequest, err.Error()), nil
	}
	target := *base
	target.Path += "/publishers/google/models/" + model
	stream, _ := chat["stream"].(bool)
	if stream {
		target.Path += ":streamGenerateContent"
		target.RawQuery = "alt=sse"
	} else {
		target.Path += ":generateContent"
	}
	native, err := http.NewRequestWithContext(req.Context(), http.MethodPost, target.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	native.Header = req.Header.Clone()
	native.Header.Del("Content-Length")
	native.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(native)
	if err != nil || resp.StatusCode != http.StatusOK {
		return resp, err
	}
	candidates, _ := chat["n"].(float64)
	return vertexChatResponse(resp, model, stream, max(1, int(candidates))), nil
}

type vertexReply struct {
	Candidates []struct {
		Index   int `json:"index"`
		Content struct {
			Parts []struct {
				Text             string       `json:"text"`
				Thought          bool         `json:"thought"`
				ThoughtSignature string       `json:"thoughtSignature"`
				FunctionCall     vertexObject `json:"functionCall"`
			} `json:"parts"`
		} `json:"content"`
		FinishReason string `json:"finishReason"`
	} `json:"candidates"`
	Usage *struct {
		Prompt     int64 `json:"promptTokenCount"`
		Completion int64 `json:"candidatesTokenCount"`
		Thoughts   int64 `json:"thoughtsTokenCount"`
		Total      int64 `json:"totalTokenCount"`
		Cached     int64 `json:"cachedContentTokenCount"`
	} `json:"usageMetadata"`
	PromptFeedback struct {
		BlockReason string `json:"blockReason"`
	} `json:"promptFeedback"`
	Error vertexObject `json:"error"`
}

type vertexReplyEncoder struct {
	id, model string
	stream    bool
	finished  map[int]bool
	expected  int
	toolIndex map[int]int
}

func (e *vertexReplyEncoder) encode(payload []byte) ([]byte, error) {
	var reply vertexReply
	if err := json.Unmarshal(payload, &reply); err != nil {
		return nil, fmt.Errorf("Vertex AI 返回无效的 Gemini 响应")
	}
	if reply.Error != nil {
		return json.Marshal(vertexObject{"error": reply.Error})
	}
	choices := make([]vertexObject, 0, len(reply.Candidates))
	object, field := "chat.completion", "message"
	if e.stream {
		object, field = "chat.completion.chunk", "delta"
	}
	for _, candidate := range reply.Candidates {
		var text, thoughts strings.Builder
		var calls []vertexObject
		for _, part := range candidate.Content.Parts {
			if part.Thought {
				thoughts.WriteString(part.Text)
			} else {
				text.WriteString(part.Text)
			}
			if fn := part.FunctionCall; fn != nil {
				args, _ := json.Marshal(fn["args"])
				if string(args) == "null" {
					args = []byte(`{}`)
				}
				index := e.toolIndex[candidate.Index]
				call := vertexObject{
					"id": fmt.Sprintf("call_%s_%d_%d", e.id, candidate.Index, index), "type": "function",
					"function": vertexObject{"name": vertexCallName(fn["name"]), "arguments": string(args)},
				}
				if e.stream {
					call["index"] = index
				}
				if part.ThoughtSignature != "" {
					call["id"] = call["id"].(string) + vertexSignatureSep + part.ThoughtSignature
					call["extra_content"] = vertexObject{"google": vertexObject{"thought_signature": part.ThoughtSignature}}
				}
				e.toolIndex[candidate.Index]++
				calls = append(calls, call)
			}
		}
		message := vertexObject{"role": "assistant"}
		if text.Len() > 0 || !e.stream {
			message["content"] = text.String()
		}
		if thoughts.Len() > 0 {
			message["reasoning_content"] = thoughts.String()
		}
		if len(calls) > 0 {
			message["tool_calls"] = calls
		}
		var finish any
		switch candidate.FinishReason {
		case "":
		case "STOP", "FINISH_REASON_UNSPECIFIED", "OTHER", "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL":
			finish = "stop"
			if e.toolIndex[candidate.Index] > 0 {
				finish = "tool_calls"
			}
		case "MAX_TOKENS":
			finish = "length"
		default:
			finish = "content_filter"
		}
		if finish != nil {
			e.finished[candidate.Index] = true
		}
		choices = append(choices, vertexObject{"index": candidate.Index, field: message, "finish_reason": finish})
	}
	// A refused prompt has no candidate: say so as a filtered answer.
	if len(choices) == 0 && reply.PromptFeedback.BlockReason != "" {
		for index := range e.expected {
			message := vertexObject{"role": "assistant", "content": ""}
			choices = append(choices, vertexObject{"index": index, field: message, "finish_reason": "content_filter"})
			e.finished[index] = true
		}
	}
	out := vertexObject{"id": "chatcmpl-vertex-" + e.id, "object": object, "model": e.model, "choices": choices}
	if usage := reply.Usage; usage != nil {
		out["usage"] = vertexObject{
			"prompt_tokens": usage.Prompt, "completion_tokens": usage.Completion + usage.Thoughts, "total_tokens": usage.Total,
			"completion_tokens_details": vertexObject{"reasoning_tokens": usage.Thoughts},
			"prompt_tokens_details":     vertexObject{"cached_tokens": usage.Cached},
		}
	}
	return json.Marshal(out)
}

type vertexConvertedBody struct {
	*io.PipeReader
	native io.ReadCloser
}

func (b vertexConvertedBody) Close() error {
	_ = b.PipeReader.Close()
	return b.native.Close()
}

func vertexChatResponse(resp *http.Response, model string, stream bool, expected int) *http.Response {
	native := resp.Body
	reader, writer := io.Pipe()
	resp.Body = vertexConvertedBody{reader, native}
	resp.ContentLength = -1
	resp.Header.Del("Content-Length")
	resp.Header.Del("Content-Encoding")
	var id [12]byte
	_, _ = rand.Read(id[:])
	encoder := vertexReplyEncoder{
		id: hex.EncodeToString(id[:]), model: model, stream: stream, expected: expected,
		finished: make(map[int]bool), toolIndex: make(map[int]int),
	}
	if stream {
		resp.Header.Set("Content-Type", "text/event-stream")
	} else {
		resp.Header.Set("Content-Type", "application/json")
	}
	go func() {
		defer native.Close()
		// A panic here would end the process; the reader is told instead.
		defer func() {
			if p := recover(); p != nil {
				log.Printf("upstream: converting a Vertex reply broke: %v\n%s", p, debug.Stack())
				_ = writer.CloseWithError(errors.New("Vertex AI 响应转换失败"))
			}
		}()
		if stream {
			_ = writer.CloseWithError(encoder.convertStream(native, writer))
			return
		}
		const limit = 16 << 20
		payload, err := io.ReadAll(io.LimitReader(native, limit+1))
		if err == nil && len(payload) > limit {
			err = fmt.Errorf("Vertex AI 返回的 Gemini 响应过大")
		}
		if err == nil {
			var converted []byte
			converted, err = encoder.encode(payload)
			if err == nil {
				_, err = writer.Write(converted)
			}
		}
		_ = writer.CloseWithError(err)
	}()
	return resp
}

func (e *vertexReplyEncoder) convertStream(native io.Reader, output io.Writer) error {
	scanner := bufio.NewScanner(native)
	scanner.Buffer(make([]byte, 8192), 4<<20)
	for scanner.Scan() {
		line, ok := bytes.CutPrefix(scanner.Bytes(), []byte("data:"))
		if !ok || len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		line = bytes.TrimSpace(line)
		if bytes.Equal(line, []byte("[DONE]")) {
			break
		}
		converted, err := e.encode(line)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(output, "data: %s\n\n", converted); err != nil {
			return err
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if len(e.finished) < e.expected {
		return io.ErrUnexpectedEOF
	}
	_, err := io.WriteString(output, "data: [DONE]\n\n")
	return err
}
