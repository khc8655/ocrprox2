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

func vertexChatBody(chat vertexObject, model string) ([]byte, error) {
	var system, contents []vertexObject
	toolNames := make(map[string]string)
	messages, _ := chat["messages"].([]any)
	for _, raw := range messages {
		message, _ := raw.(vertexObject)
		role, _ := message["role"].(string)
		parts, err := vertexChatParts(message["content"])
		if err != nil {
			return nil, err
		}
		switch role {
		case "system", "developer":
			system = append(system, parts...)
			continue
		case "assistant":
			role = "model"
			calls, _ := message["tool_calls"].([]any)
			for _, item := range calls {
				call, _ := item.(vertexObject)
				id, _ := call["id"].(string)
				fn, _ := call["function"].(vertexObject)
				name, _ := fn["name"].(string)
				args, _ := fn["arguments"].(string)
				var arguments vertexObject
				if name == "" || json.Unmarshal([]byte(args), &arguments) != nil || arguments == nil {
					return nil, fmt.Errorf("Vertex AI 工具调用的名称或参数无效")
				}
				toolNames[id] = name
				part := vertexObject{"functionCall": vertexObject{"name": name, "args": arguments}}
				extra, _ := call["extra_content"].(vertexObject)
				google, _ := extra["google"].(vertexObject)
				if signature, ok := google["thought_signature"].(string); ok && signature != "" {
					part["thoughtSignature"] = signature
				}
				parts = append(parts, part)
			}
		case "tool":
			role = "user"
			id, _ := message["tool_call_id"].(string)
			name := toolNames[id]
			if name == "" {
				return nil, fmt.Errorf("Vertex AI 工具响应缺少对应的调用")
			}
			result, isText := message["content"].(string)
			if !isText {
				return nil, fmt.Errorf("Vertex AI 工具响应需要文本内容")
			}
			parts = []vertexObject{{"functionResponse": vertexObject{"name": name, "response": vertexObject{"output": result}}}}
		case "user":
		default:
			return nil, fmt.Errorf("Vertex AI Chat 消息角色无效")
		}
		if len(parts) > 0 {
			if len(contents) > 0 && contents[len(contents)-1]["role"] == role {
				last := contents[len(contents)-1]
				last["parts"] = append(last["parts"].([]vertexObject), parts...)
			} else {
				contents = append(contents, vertexObject{"role": role, "parts": parts})
			}
		}
	}
	if len(contents) == 0 {
		return nil, fmt.Errorf("Vertex AI Chat 请求缺少消息内容")
	}
	body := vertexObject{"contents": contents}
	if len(system) > 0 {
		body["systemInstruction"] = vertexObject{"parts": system}
	}
	if err := vertexChatTools(chat, body); err != nil {
		return nil, err
	}
	config := vertexObject{}
	for from, to := range map[string]string{"temperature": "temperature", "top_p": "topP", "max_tokens": "maxOutputTokens", "max_completion_tokens": "maxOutputTokens", "n": "candidateCount", "seed": "seed"} {
		if value, ok := chat[from]; ok && (from != "max_tokens" || chat["max_completion_tokens"] == nil) {
			config[to] = value
		}
	}
	if stop, ok := chat["stop"].(string); ok {
		config["stopSequences"] = []string{stop}
	} else if stops, ok := chat["stop"].([]any); ok {
		config["stopSequences"] = stops
	}
	if format, _ := chat["response_format"].(vertexObject); format != nil {
		switch format["type"] {
		case "json_object":
			config["responseMimeType"] = "application/json"
		case "json_schema":
			schema, _ := format["json_schema"].(vertexObject)
			config["responseMimeType"], config["responseJsonSchema"] = "application/json", schema["schema"]
		}
	}
	if thinking := vertexThinkingConfig(chat, model); len(thinking) != 0 {
		config["thinkingConfig"] = thinking
	}
	if len(config) > 0 {
		body["generationConfig"] = config
	}
	return json.Marshal(body)
}

func vertexChatParts(content any) ([]vertexObject, error) {
	if text, ok := content.(string); ok && text != "" {
		return []vertexObject{{"text": text}}, nil
	}
	var parts []vertexObject
	items, _ := content.([]any)
	for _, item := range items {
		part, _ := item.(vertexObject)
		switch part["type"] {
		case "text":
			parts = append(parts, vertexObject{"text": part["text"]})
		case "image_url":
			image, _ := part["image_url"].(vertexObject)
			imageURL, _ := image["url"].(string)
			header, data, hasData := strings.Cut(imageURL, ",")
			if !hasData || !strings.HasPrefix(header, "data:image/") || !strings.HasSuffix(header, ";base64") || data == "" {
				return nil, fmt.Errorf("原生 Vertex AI 图片需要 Base64 data URL")
			}
			mime := strings.TrimSuffix(strings.TrimPrefix(header, "data:"), ";base64")
			parts = append(parts, vertexObject{"inlineData": vertexObject{"mimeType": mime, "data": data}})
		default:
			return nil, fmt.Errorf("原生 Vertex AI 不支持此消息内容类型")
		}
	}
	return parts, nil
}

func vertexChatTools(chat, body vertexObject) error {
	var declarations []vertexObject
	tools, _ := chat["tools"].([]any)
	for _, raw := range tools {
		tool, _ := raw.(vertexObject)
		fn, _ := tool["function"].(vertexObject)
		if tool["type"] != "function" || fn == nil {
			return fmt.Errorf("原生 Vertex AI Chat 只支持 function 工具")
		}
		declaration := vertexObject{"name": fn["name"]}
		if description, ok := fn["description"].(string); ok {
			declaration["description"] = description
		}
		if params, ok := fn["parameters"].(vertexObject); ok {
			declaration["parametersJsonSchema"] = params
		}
		declarations = append(declarations, declaration)
	}
	if len(declarations) == 0 {
		return nil
	}
	body["tools"] = []vertexObject{{"functionDeclarations": declarations}}
	var mode vertexObject
	switch choice := chat["tool_choice"].(type) {
	case string:
		if choice == "required" {
			mode = vertexObject{"mode": "ANY"}
		} else if choice == "none" {
			mode = vertexObject{"mode": "NONE"}
		}
	case vertexObject:
		fn, _ := choice["function"].(vertexObject)
		if name, ok := fn["name"].(string); ok {
			mode = vertexObject{"mode": "ANY", "allowedFunctionNames": []string{name}}
		}
	}
	if mode != nil {
		body["toolConfig"] = vertexObject{"functionCallingConfig": mode}
	}
	return nil
}

func vertexThinkingConfig(chat vertexObject, model string) vertexObject {
	extra, _ := chat["extra_body"].(vertexObject)
	google, _ := extra["google"].(vertexObject)
	thinking, _ := google["thinking_config"].(vertexObject)
	config := vertexObject{}
	effort, _ := chat["reasoning_effort"].(string)
	if strings.HasPrefix(model, "gemini-2.5-") {
		if budget, ok := thinking["thinking_budget"]; ok {
			config["thinkingBudget"] = budget
		} else if effort == "low" {
			config["thinkingBudget"] = 0
			if strings.HasPrefix(model, "gemini-2.5-pro") {
				config["thinkingBudget"] = 128
			}
		}
	} else if strings.HasPrefix(model, "gemini-3") || strings.HasPrefix(model, "gemini-4") {
		if level, ok := thinking["thinking_level"].(string); ok {
			config["thinkingLevel"] = strings.ToUpper(level)
		} else if thinking["include_thoughts"] == false || effort == "low" {
			config["thinkingLevel"] = "LOW"
		}
	}
	if thinking["include_thoughts"] == true {
		config["includeThoughts"] = true
	}
	return config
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
	} `json:"usageMetadata"`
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
					"function": vertexObject{"name": fn["name"], "arguments": string(args)},
				}
				if e.stream {
					call["index"] = index
				}
				if part.ThoughtSignature != "" {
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
		case "STOP":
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
	out := vertexObject{"id": "chatcmpl-vertex-" + e.id, "object": object, "model": e.model, "choices": choices}
	if usage := reply.Usage; usage != nil {
		out["usage"] = vertexObject{
			"prompt_tokens": usage.Prompt, "completion_tokens": usage.Completion + usage.Thoughts, "total_tokens": usage.Total,
			"completion_tokens_details": vertexObject{"reasoning_tokens": usage.Thoughts},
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
