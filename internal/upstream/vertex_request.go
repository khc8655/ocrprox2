package upstream

// The OpenAI Chat to Gemini generateContent conversion, following magpie
// (github.com/yetone/magpie, commit 0de610722, internal/gateway), MIT
// License, Copyright (c) 2026 yetone. The licence text is in
// docs/EXTERNAL_REFERENCES.md.

import (
	"encoding/json"
	"fmt"
	"mime"
	"net/url"
	"path"
	"strings"
)

const (
	// A call's thought signature travels in its id, behind adapters.SigSep,
	// for clients that drop extra_content.
	vertexSignatureSep  = ":::"
	vertexSkipSignature = "skip_thought_signature_validator"
	// A tool name Gemini would refuse (it must start with a letter or an
	// underscore) goes out behind this, and the reply takes it off again.
	vertexNameLead    = "_x_"
	vertexOpeningTurn = "[Continuing from previous AI thoughts...]"
	vertexClosingTurn = "Please continue."
	vertexNoResult    = "[The result of this tool call is unavailable: the turn was interrupted.]"
	vertexUnnamedTool = "unknown_tool"
)

type vertexTurn struct {
	role     string
	parts    []vertexObject
	responds bool // holds function responses, which never share a turn with words
}

type vertexTurns []vertexTurn

func (t *vertexTurns) add(role string, parts []vertexObject, responds bool) {
	if len(parts) == 0 {
		return
	}
	if n := len(*t); n > 0 && (*t)[n-1].role == role && (*t)[n-1].responds == responds {
		(*t)[n-1].parts = append((*t)[n-1].parts, parts...)
		return
	}
	*t = append(*t, vertexTurn{role: role, parts: parts, responds: responds})
}

func vertexChatBody(chat vertexObject, model string) ([]byte, error) {
	var system []vertexObject
	var turns vertexTurns
	// Tool results arrive one message each and go out as one turn, with the
	// pictures and recordings they returned in a turn of their own after it.
	var responses, returned []vertexObject
	flush := func() {
		turns.add("user", responses, true)
		turns.add("user", returned, false)
		responses, returned = nil, nil
	}
	names := make(map[string]string)
	messages, _ := chat["messages"].([]any)
	for _, raw := range messages {
		message, _ := raw.(vertexObject)
		role, _ := message["role"].(string)
		parts, err := vertexChatParts(message["content"])
		if err != nil {
			return nil, err
		}
		if role == "tool" {
			id, _ := message["tool_call_id"].(string)
			name := names[id]
			if name == "" {
				if said, _ := message["name"].(string); said != "" {
					name = vertexFuncName(said)
				} else {
					name = vertexUnnamedTool
				}
			}
			var text []string
			for _, part := range parts {
				if s, ok := part["text"].(string); ok {
					text = append(text, s)
				} else {
					returned = append(returned, part)
				}
			}
			response := vertexObject{"name": name, "response": vertexObject{"output": strings.Join(text, "\n")}}
			if id != "" {
				response["id"] = id
			}
			responses = append(responses, vertexObject{"functionResponse": response})
			continue
		}
		flush()
		switch role {
		case "system", "developer":
			system = append(system, parts...)
		case "user":
			turns.add("user", parts, false)
		case "assistant":
			calls, err := vertexChatCalls(message, names)
			if err != nil {
				return nil, err
			}
			turns.add("model", append(parts, calls...), false)
		default:
			return nil, fmt.Errorf("Vertex AI Chat 消息角色无效")
		}
	}
	flush()
	if len(turns) == 0 {
		return nil, fmt.Errorf("Vertex AI Chat 请求缺少消息内容")
	}
	body := vertexObject{"contents": vertexContents(turns)}
	if len(system) > 0 {
		body["systemInstruction"] = vertexObject{"role": "user", "parts": system}
	}
	if err := vertexChatTools(chat, body); err != nil {
		return nil, err
	}
	if config := vertexGenerationConfig(chat, model); len(config) > 0 {
		body["generationConfig"] = config
	}
	return json.Marshal(body)
}

// vertexContents repairs the orderings Gemini turns away: a call with no
// response, and a history that opens or ends with the model's turn.
func vertexContents(turns vertexTurns) []vertexObject {
	answered := make(map[any]bool)
	for _, turn := range turns {
		for _, part := range turn.parts {
			if response, ok := part["functionResponse"].(vertexObject); ok {
				answered[response["id"]] = true
			}
		}
	}
	var repaired vertexTurns
	for i := 0; i < len(turns); i++ {
		turn := turns[i]
		repaired = append(repaired, turn)
		if turn.role != "model" {
			continue
		}
		var missing []vertexObject
		for _, part := range turn.parts {
			call, ok := part["functionCall"].(vertexObject)
			if !ok || answered[call["id"]] {
				continue
			}
			response := vertexObject{"name": call["name"], "response": vertexObject{"output": vertexNoResult}}
			if id, ok := call["id"]; ok {
				response["id"] = id
			}
			missing = append(missing, vertexObject{"functionResponse": response})
		}
		if len(missing) == 0 {
			continue
		}
		if i+1 < len(turns) && turns[i+1].responds {
			turns[i+1].parts = append(missing, turns[i+1].parts...)
			continue
		}
		repaired = append(repaired, vertexTurn{role: "user", parts: missing, responds: true})
	}
	if repaired[0].role == "model" {
		repaired = append(vertexTurns{{role: "user", parts: []vertexObject{{"text": vertexOpeningTurn}}}}, repaired...)
	}
	if repaired[len(repaired)-1].role == "model" {
		repaired = append(repaired, vertexTurn{role: "user", parts: []vertexObject{{"text": vertexClosingTurn}}})
	}
	contents := make([]vertexObject, len(repaired))
	for i, turn := range repaired {
		contents[i] = vertexObject{"role": turn.role, "parts": turn.parts}
	}
	return contents
}

func vertexChatCalls(message vertexObject, names map[string]string) ([]vertexObject, error) {
	calls, _ := message["tool_calls"].([]any)
	var parts []vertexObject
	signed := false
	for _, item := range calls {
		call, _ := item.(vertexObject)
		id, _ := call["id"].(string)
		fn, _ := call["function"].(vertexObject)
		name, _ := fn["name"].(string)
		text, _ := fn["arguments"].(string)
		arguments := vertexObject{}
		if name == "" || (strings.TrimSpace(text) != "" && (json.Unmarshal([]byte(text), &arguments) != nil || arguments == nil)) {
			return nil, fmt.Errorf("Vertex AI 工具调用的名称或参数无效")
		}
		name = vertexFuncName(name)
		functionCall := vertexObject{"name": name, "args": arguments}
		if id != "" {
			names[id], functionCall["id"] = name, id
		}
		part := vertexObject{"functionCall": functionCall}
		extra, _ := call["extra_content"].(vertexObject)
		google, _ := extra["google"].(vertexObject)
		if signature, ok := google["thought_signature"].(string); ok && signature != "" {
			part["thoughtSignature"], signed = signature, true
		}
		parts = append(parts, part)
	}
	// Gemini checks the first call of a step. A history from another model
	// carries no signature, so that call takes Google's placeholder.
	if !signed && len(parts) > 0 {
		parts[0]["thoughtSignature"] = vertexSkipSignature
	}
	return parts, nil
}

func vertexFuncName(name string) string {
	if name != "" && strings.ContainsRune("0123456789-.:", rune(name[0])) {
		return vertexNameLead + name
	}
	return name
}

// vertexCallName is a reply's tool name as the client declared it.
func vertexCallName(value any) any {
	name, ok := value.(string)
	if !ok {
		return value
	}
	name = strings.TrimPrefix(name, "default_api:")
	if rest, ok := strings.CutPrefix(name, vertexNameLead); ok && vertexFuncName(rest) != rest {
		return rest
	}
	return name
}

func vertexChatParts(content any) ([]vertexObject, error) {
	if text, ok := content.(string); ok {
		if text == "" {
			return nil, nil
		}
		return []vertexObject{{"text": text}}, nil
	}
	var parts []vertexObject
	items, _ := content.([]any)
	for _, item := range items {
		part, _ := item.(vertexObject)
		switch part["type"] {
		case "text":
			if text, _ := part["text"].(string); text != "" {
				parts = append(parts, vertexObject{"text": text})
			}
		case "refusal":
			if text, _ := part["refusal"].(string); text != "" {
				parts = append(parts, vertexObject{"text": text})
			}
		case "image_url", "video_url":
			kind, _ := part["type"].(string)
			source, _ := part[kind].(vertexObject)
			link, _ := source["url"].(string)
			fallback := "image/jpeg"
			if kind == "video_url" {
				fallback = "video/mp4"
			}
			media, err := vertexLinked(link, fallback)
			if err != nil {
				return nil, err
			}
			parts = append(parts, media)
		case "file":
			file, _ := part["file"].(vertexObject)
			data, _ := file["file_data"].(string)
			name, _ := file["filename"].(string)
			kind := vertexExtensionType(name, "application/octet-stream")
			if data == "" {
				return nil, fmt.Errorf("原生 Vertex AI 的文件需要 file_data，不支持 file_id")
			}
			if strings.HasPrefix(data, "data:") || strings.Contains(data, "://") {
				media, err := vertexLinked(data, kind)
				if err != nil {
					return nil, err
				}
				parts = append(parts, media)
			} else {
				parts = append(parts, vertexInline(kind, data))
			}
		case "input_audio":
			audio, _ := part["input_audio"].(vertexObject)
			data, _ := audio["data"].(string)
			format, _ := audio["format"].(string)
			if data == "" {
				return nil, fmt.Errorf("原生 Vertex AI 的音频需要 Base64 数据")
			}
			parts = append(parts, vertexInline(vertexAudioType(format), data))
		default:
			return nil, fmt.Errorf("原生 Vertex AI 不支持此消息内容类型")
		}
	}
	return parts, nil
}

func vertexInline(kind, data string) vertexObject {
	return vertexObject{"inlineData": vertexObject{"mimeType": kind, "data": data}}
}

// vertexLinked reads a data URL inline, and hands any other address to
// Google to fetch.
func vertexLinked(link, fallback string) (vertexObject, error) {
	if rest, ok := strings.CutPrefix(link, "data:"); ok {
		header, data, ok := strings.Cut(rest, ",")
		kind, encoded := strings.CutSuffix(header, ";base64")
		if !ok || !encoded || data == "" {
			return nil, fmt.Errorf("原生 Vertex AI 的 data URL 需要 Base64 编码")
		}
		if kind == "" {
			kind = fallback
		}
		return vertexInline(kind, data), nil
	}
	u, err := url.Parse(link)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http" && u.Scheme != "gs") || u.Host == "" {
		return nil, fmt.Errorf("原生 Vertex AI 的媒体地址需要 data、http、https 或 gs URL")
	}
	return vertexObject{"fileData": vertexObject{"fileUri": link, "mimeType": vertexExtensionType(u.Path, fallback)}}, nil
}

func vertexExtensionType(name, fallback string) string {
	kind, _, _ := strings.Cut(mime.TypeByExtension(strings.ToLower(path.Ext(name))), ";")
	if kind == "" {
		return fallback
	}
	return kind
}

func vertexAudioType(format string) string {
	format = strings.ToLower(strings.TrimSpace(format))
	switch {
	case format == "":
		return "audio/wav"
	case strings.Contains(format, "/"):
		return format
	case format == "mpeg":
		return "audio/mp3"
	}
	return "audio/" + format
}

func vertexChatTools(chat, body vertexObject) error {
	if chat["tool_choice"] == "none" {
		return nil
	}
	var declarations []vertexObject
	tools, _ := chat["tools"].([]any)
	for _, raw := range tools {
		tool, _ := raw.(vertexObject)
		fn, _ := tool["function"].(vertexObject)
		if tool["type"] != "function" || fn == nil {
			return fmt.Errorf("原生 Vertex AI Chat 只支持 function 工具")
		}
		name, _ := fn["name"].(string)
		declaration := vertexObject{"name": vertexFuncName(name)}
		if description, ok := fn["description"].(string); ok {
			declaration["description"] = description
		}
		schema, ok := fn["parameters"].(vertexObject)
		if !ok || len(schema) == 0 {
			schema = vertexObject{"type": "object", "properties": vertexObject{}}
		}
		// Gemini takes JSON Schema as it is, except a $ref that leads back
		// to itself.
		vertexBreakRefLoops(schema, schema, map[string]int{"#": 1})
		declaration["parametersJsonSchema"] = schema
		declarations = append(declarations, declaration)
	}
	if len(declarations) == 0 {
		return nil
	}
	body["tools"] = []vertexObject{{"functionDeclarations": declarations}}
	calling := vertexObject{"mode": "AUTO"}
	switch choice := chat["tool_choice"].(type) {
	case string:
		if choice == "required" {
			calling["mode"] = "ANY"
		}
	case vertexObject:
		fn, _ := choice["function"].(vertexObject)
		if name, ok := fn["name"].(string); ok {
			calling["mode"], calling["allowedFunctionNames"] = "ANY", []string{vertexFuncName(name)}
		}
	}
	body["toolConfig"] = vertexObject{"functionCallingConfig": calling}
	return nil
}

// vertexBreakRefLoops walks a schema depth first and turns each $ref that
// returns to one still being walked into a plain object.
func vertexBreakRefLoops(root vertexObject, node any, state map[string]int) {
	switch value := node.(type) {
	case vertexObject:
		if ref, ok := value["$ref"].(string); ok && strings.HasPrefix(ref, "#") {
			switch state[ref] {
			case 1:
				delete(value, "$ref")
				value["type"] = "object"
			case 0:
				state[ref] = 1
				vertexBreakRefLoops(root, vertexPointer(root, ref), state)
				state[ref] = 2
			}
		}
		for key, child := range value {
			// Definitions are walked where something refers to them.
			if key != "$defs" && key != "definitions" {
				vertexBreakRefLoops(root, child, state)
			}
		}
	case []any:
		for _, child := range value {
			vertexBreakRefLoops(root, child, state)
		}
	}
}

func vertexPointer(root vertexObject, ref string) any {
	var node any = root
	for _, step := range strings.Split(strings.TrimPrefix(ref, "#"), "/") {
		if step == "" {
			continue
		}
		object, ok := node.(vertexObject)
		if !ok {
			return nil
		}
		node = object[strings.ReplaceAll(strings.ReplaceAll(step, "~1", "/"), "~0", "~")]
	}
	return node
}

func vertexGenerationConfig(chat vertexObject, model string) vertexObject {
	config := vertexObject{}
	for from, to := range map[string]string{"temperature": "temperature", "top_p": "topP", "max_tokens": "maxOutputTokens", "max_completion_tokens": "maxOutputTokens", "n": "candidateCount", "seed": "seed"} {
		if value, ok := chat[from]; ok && value != nil && (from != "max_tokens" || chat["max_completion_tokens"] == nil) {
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
			named, _ := format["json_schema"].(vertexObject)
			config["responseMimeType"] = "application/json"
			if schema, ok := named["schema"].(vertexObject); ok {
				config["responseJsonSchema"] = schema
			}
		}
	}
	if thinking := vertexThinkingConfig(chat, model); len(thinking) != 0 {
		config["thinkingConfig"] = thinking
	}
	return config
}

// vertexThinkingConfig says nothing unless the caller did, which leaves the
// model's own default. Gemini 2.5 takes a budget, later models a level.
func vertexThinkingConfig(chat vertexObject, model string) vertexObject {
	model = strings.ToLower(model)
	if strings.HasPrefix(model, "gemini-1") || strings.HasPrefix(model, "gemini-2.0") {
		return nil
	}
	extra, _ := chat["extra_body"].(vertexObject)
	google, _ := extra["google"].(vertexObject)
	given, _ := google["thinking_config"].(vertexObject)
	effort, _ := chat["reasoning_effort"].(string)
	effort = strings.ToLower(strings.TrimSpace(effort))
	include, said := given["include_thoughts"].(bool)
	off := effort == "none" || (said && !include)
	config := vertexObject{}
	if said {
		config["includeThoughts"] = include
	} else if effort != "" {
		config["includeThoughts"] = !off
	}
	if strings.HasPrefix(model, "gemini-2.5") {
		least, most, none := 1, 24576, 0
		switch {
		case strings.HasPrefix(model, "gemini-2.5-pro"):
			least, most, none = 128, 32768, 128
		case strings.HasPrefix(model, "gemini-2.5-flash-lite"):
			least = 512
		}
		if budget, ok := given["thinking_budget"]; ok {
			config["thinkingBudget"] = budget
		} else if off {
			config["thinkingBudget"] = none
		} else if effort != "" {
			budget := 10000
			switch effort {
			case "minimal", "low":
				budget = 4096
			case "high":
				budget = 24000
			case "xhigh", "max":
				budget = 32000
			}
			config["thinkingBudget"] = min(max(budget, least), most)
		}
		return config
	}
	if level, ok := given["thinking_level"].(string); ok {
		config["thinkingLevel"] = strings.ToUpper(level)
		return config
	}
	switch {
	case off, effort == "minimal", effort == "low":
		config["thinkingLevel"] = "LOW"
	case effort == "medium":
		config["thinkingLevel"] = "MEDIUM"
	case effort != "":
		config["thinkingLevel"] = "HIGH"
	}
	return config
}
