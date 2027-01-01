package adapters

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	providerpkg "github.com/khc8655/llmproxy2/internal/provider"
	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/upstream"
)

const (
	maxAggregateScannerToken = 4 << 20 // 4 MiB max single SSE line
)

var jsonBlockRegex = regexp.MustCompile("(?s)```(?:json)?\\s*([\\{\\[].*?[\\]\\}])\\s*```")

// DefaultEngine implements types.AdapterEngine.
type DefaultEngine struct{}

// NewDefaultEngine creates an AdapterEngine.
func NewDefaultEngine() *DefaultEngine {
	return &DefaultEngine{}
}

// ResolveAdapterRules returns provider.AdapterRules when present, or falls back to
// built-in preset rules when provider.PresetID is set.
func ResolveAdapterRules(prov *types.ProviderConfig) *types.AdapterRules {
	rules := configuredRules(prov)
	if rules == nil || prov == nil || !upstream.IsVertexNative(prov.BaseURL) {
		return rules
	}
	// Native Vertex has its own converter (internal/upstream), so the rules
	// that reshape OpenAI-compatible traffic are off. Headers, endpoints,
	// aliases and parameter settings still apply.
	native := *rules
	native.GeminiCompat, native.RescueFromText, native.NormalizeChoiceToString = false, false, false
	native.ThoughtTagMarker, native.ReasoningFields = "", nil
	return &native
}

func configuredRules(prov *types.ProviderConfig) *types.AdapterRules {
	if prov == nil {
		return nil
	}
	if prov.AdapterRules != nil {
		return prov.AdapterRules
	}
	if prov.PresetID != "" && prov.PresetID != "custom" {
		return providerpkg.DefaultPresetAdapterRules(prov.PresetID)
	}
	// The generic provider form can still recognize the actual Google endpoint.
	// Restrict automatic adaptation to the official hosts and compatible paths.
	if prov.AnthropicBaseURL == "" && strings.Contains(prov.BaseURL, "googleapis.com/") {
		if base, err := url.Parse(prov.BaseURL); err == nil {
			host := strings.ToLower(base.Hostname())
			path := strings.TrimRight(base.Path, "/")
			switch {
			case host == "generativelanguage.googleapis.com" && strings.HasSuffix(path, "/openai"):
				return providerpkg.DefaultPresetAdapterRules("google")
			case (host == "aiplatform.googleapis.com" || strings.HasSuffix(host, "-aiplatform.googleapis.com")) &&
				strings.HasSuffix(path, "/endpoints/openapi"):
				return providerpkg.DefaultPresetAdapterRules("vertex")
			}
		}
	}
	return nil
}

func resolveEffectiveModel(targetModel, currentModel string, prov *types.ProviderConfig, rules *types.AdapterRules) string {
	effective := targetModel
	if effective == "" {
		effective = currentModel
	}
	if effective == "" {
		return ""
	}

	if targetModel == "" || targetModel == currentModel {
		matched := false
		if prov != nil && prov.ModelAliases != nil {
			if alias, exists := prov.ModelAliases[effective]; exists && alias != "" {
				effective = alias
				matched = true
			}
		}
		if !matched && rules != nil && rules.ModelAliases != nil {
			if alias, exists := rules.ModelAliases[effective]; exists && alias != "" {
				effective = alias
			}
		}
	}

	if rules != nil && rules.EnsureGooglePrefix {
		effective = upstream.VertexGeminiModel(effective)
	}
	return effective
}

func parseJSONInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	case json.Number:
		if i, err := strconv.Atoi(n.String()); err == nil {
			return i, true
		}
		if f, err := strconv.ParseFloat(n.String(), 64); err == nil {
			return int(f), true
		}
	}
	return 0, false
}

// StripThinkingControls removes caller-selected reasoning without discarding
// unrelated chat template options. The post-adapter pass keeps an explicit
// vendor toggle that the adapter inserted after the caller's fields were removed.
func StripThinkingControls(body map[string]any, keepDisabledToggle bool) bool {
	changed := false
	for _, field := range []string{"reasoning_effort", "reasoning", "thinking", "thinking_config"} {
		if _, ok := body[field]; ok {
			delete(body, field)
			changed = true
		}
	}
	if val, ok := body["enable_thinking"]; ok && (!keepDisabledToggle || val != false) {
		delete(body, "enable_thinking")
		changed = true
	}
	if kwargs, ok := body["chat_template_kwargs"].(map[string]any); ok {
		if val, ok := kwargs["enable_thinking"]; ok && (!keepDisabledToggle || val != false) {
			delete(kwargs, "enable_thinking")
			if len(kwargs) == 0 {
				delete(body, "chat_template_kwargs")
			}
			changed = true
		}
	}
	return changed
}

// PrepareRequest adapts client request body and headers according to provider rules.
func (e *DefaultEngine) PrepareRequest(
	endpoint string,
	reqBody []byte,
	provider *types.ProviderConfig,
	targetModel string,
	clientForcedStream bool,
) ([]byte, map[string]string, bool, error) {
	extraHeaders := make(map[string]string)
	rules := ResolveAdapterRules(provider)

	// Splice path: only the model name is replaced and every other byte goes out
	// as sent. A provider with no rules takes it at any size; with rules, only a
	// large body does, which also avoids AST heap expansion in 64MB containers.
	// A second "model" member would survive the splice, so that body is parsed.
	large := len(reqBody) > 512*1024
	vertex := provider != nil && upstream.IsVertexNative(provider.BaseURL)
	if !vertex && (large || rules == nil && bytes.Count(reqBody, []byte(`"model"`)) == 1 && json.Valid(reqBody)) {
		needsComplex := false
		if rules != nil {
			if rules.GeminiCompat || rules.StripReasoningEnabled || len(rules.StripParams) > 0 || len(rules.RenameParams) > 0 || len(rules.OverrideParams) > 0 ||
				rules.DenyDeveloperRole || rules.SystemFirstOnly || rules.MergeSystem || rules.StripEmpty || rules.ThinkingPolicy != "" ||
				rules.AnthropicStrictSig || rules.AnthropicPassbackReq || rules.MaxTokensCeiling > 0 || rules.NormalizeChoiceToString {
				needsComplex = true
			}
		}
		if !needsComplex && strings.Contains(strings.ToLower(targetModel), "gemini") {
			needsComplex = true
		}
		if !needsComplex {
			currentModel, vStart, vEnd, found := findTopLevelString(reqBody, "model")
			if found {
				var decoded string
				if json.Unmarshal(reqBody[vStart-1:vEnd+1], &decoded) == nil {
					currentModel = decoded
				}
			}
			if found && strings.Contains(strings.ToLower(currentModel), "gemini") {
				needsComplex = true
			}
			if bytes.Contains(reqBody, []byte(SigSep)) {
				needsComplex = true
			}

			if !needsComplex && (large || found) {
				// Fast path: zero JSON AST expansion
				if rules != nil && rules.ExtraHeaders != nil {
					for k, v := range rules.ExtraHeaders {
						extraHeaders[k] = v
					}
				}

				upstreamStream := clientForcedStream
				if rules != nil && rules.StreamOnly {
					upstreamStream = true
				} else if bVal, _, _, bFound := findTopLevelBool(reqBody, "stream"); bFound {
					upstreamStream = bVal
				}

				effectiveModel := resolveEffectiveModel(targetModel, currentModel, provider, rules)

				mutated := reqBody
				if effectiveModel != "" && effectiveModel != currentModel {
					if found {
						var name bytes.Buffer
						writeValue(&name, effectiveModel)
						var buf bytes.Buffer
						buf.Grow(len(reqBody) - (vEnd - vStart) + name.Len())
						buf.Write(reqBody[:vStart])
						buf.Write(name.Bytes()[1 : name.Len()-1])
						buf.Write(reqBody[vEnd:])
						mutated = buf.Bytes()
					} else if idx := bytes.IndexByte(mutated, '{'); idx >= 0 {
						inject := fmt.Sprintf(`"model":%q,`, effectiveModel)
						var buf bytes.Buffer
						buf.Grow(len(mutated) + len(inject))
						buf.Write(mutated[:idx+1])
						buf.WriteString(inject)
						buf.Write(mutated[idx+1:])
						mutated = buf.Bytes()
					}
				}

				if rules != nil && rules.StreamOnly {
					if bVal, bStart, bEnd, bFound := findTopLevelBool(mutated, "stream"); bFound {
						if !bVal {
							var buf bytes.Buffer
							buf.Grow(len(mutated) - (bEnd - bStart) + 4)
							buf.Write(mutated[:bStart])
							buf.WriteString("true")
							buf.Write(mutated[bEnd:])
							mutated = buf.Bytes()
						}
					} else if idx := bytes.IndexByte(mutated, '{'); idx >= 0 {
						rest := bytes.TrimSpace(mutated[idx+1:])
						inject := `"stream":true,`
						if len(rest) > 0 && rest[0] == '}' {
							inject = `"stream":true`
						}
						var buf bytes.Buffer
						buf.Grow(len(mutated) + len(inject))
						buf.Write(mutated[:idx+1])
						buf.WriteString(inject)
						buf.Write(mutated[idx+1:])
						mutated = buf.Bytes()
					}
				}

				return mutated, extraHeaders, upstreamStream, nil
			}
		}
	}

	var bodyMap map[string]any
	if len(reqBody) > 0 {
		if err := json.Unmarshal(reqBody, &bodyMap); err != nil {
			return nil, nil, false, fmt.Errorf("adapters: json unmarshal request: %w", err)
		}
	} else {
		bodyMap = make(map[string]any)
	}

	// 1. Model Alias, Preset Alias, EnsureGooglePrefix, and Target Model override
	currentModel, _ := bodyMap["model"].(string)
	if effectiveModel := resolveEffectiveModel(targetModel, currentModel, provider, rules); effectiveModel != "" {
		bodyMap["model"] = effectiveModel
	}

	// 2. Extra Headers
	if rules != nil && rules.ExtraHeaders != nil {
		for k, v := range rules.ExtraHeaders {
			extraHeaders[k] = v
		}
	}

	upstreamStream := clientForcedStream
	if clientStream, ok := bodyMap["stream"].(bool); ok {
		upstreamStream = clientStream
	}

	if rules != nil {
		// 3. StreamOnly: upstream requires stream=true
		if rules.StreamOnly {
			upstreamStream = true
			bodyMap["stream"] = true
		}

		// 4. Strip Parameters
		for _, param := range rules.StripParams {
			delete(bodyMap, param)
		}

		// 5. Strip Reasoning Enabled (AMD Cloud)
		if rules.StripReasoningEnabled {
			if rObj, ok := bodyMap["reasoning"].(map[string]any); ok {
				delete(rObj, "enabled")
				if len(rObj) == 0 {
					delete(bodyMap, "reasoning")
				}
			}
			delete(bodyMap, "reasoning_effort")
		}

		// 6. Rename Parameters
		for oldKey, newKey := range rules.RenameParams {
			if val, exists := bodyMap[oldKey]; exists {
				bodyMap[newKey] = val
				delete(bodyMap, oldKey)
			}
		}

		// 7. Override Parameters
		for k, v := range rules.OverrideParams {
			bodyMap[k] = v
		}

		// 7b. MaxTokensCeiling: clamp max_tokens / max_completion_tokens
		if rules.MaxTokensCeiling > 0 {
			for _, tk := range []string{"max_tokens", "max_completion_tokens"} {
				if raw, exists := bodyMap[tk]; exists {
					if n, ok := parseJSONInt(raw); ok && n > rules.MaxTokensCeiling {
						bodyMap[tk] = rules.MaxTokensCeiling
					}
				}
			}
		}

		// 7c. NormalizeChoiceToString: coerce map tool_choice to "auto"
		if rules.NormalizeChoiceToString {
			if _, isMap := bodyMap["tool_choice"].(map[string]any); isMap {
				bodyMap["tool_choice"] = "auto"
			}
		}

		// 8. Messages normalization & Thinking Policy
		if msgs, ok := bodyMap["messages"].([]any); ok && len(msgs) > 0 {
			activeModel, _ := bodyMap["model"].(string)
			bodyMap["messages"] = NormalizeMessages(msgs, rules, activeModel)
		}
	}

	// 9. Gemini Compatibility & Signature Restoration
	activeModel, _ := bodyMap["model"].(string)
	isGeminiCompat := !vertex && ((rules != nil && rules.GeminiCompat) || strings.Contains(strings.ToLower(activeModel), "gemini"))
	keepSigs := isGeminiCompat || (rules != nil && (rules.ThinkingPolicy == "passback_required" || rules.AnthropicPassbackReq))
	if isGeminiCompat {
		ApplyGeminiThinking(bodyMap, activeModel)
		RestoreSignatures(bodyMap, true)

		// Clean tool schemas for Gemini
		if tools, ok := bodyMap["tools"].([]any); ok {
			for _, tObj := range tools {
				if tMap, ok := tObj.(map[string]any); ok {
					if fn, ok := tMap["function"].(map[string]any); ok {
						if params, ok := fn["parameters"].(map[string]any); ok {
							fn["parameters"] = SanitizeGeminiSchema(params)
						}
					}
				}
			}
		}
	} else if vertex {
		// The converter still needs the signatures carried in tool call ids.
		RestoreSignatures(bodyMap, true)
	} else if rules != nil || bytes.Contains(reqBody, []byte(SigSep)) {
		RestoreSignatures(bodyMap, keepSigs)
	}

	mutated, err := json.Marshal(bodyMap)
	if err != nil {
		return nil, nil, false, fmt.Errorf("adapters: json marshal request: %w", err)
	}

	return KeepOriginal(reqBody, mutated), extraHeaders, upstreamStream, nil
}

// TransformNonStreamResponse transforms upstream non-streaming response body.
func (e *DefaultEngine) TransformNonStreamResponse(
	endpoint string,
	respBody []byte,
	provider *types.ProviderConfig,
	reqModel string,
) ([]byte, error) {
	if len(respBody) == 0 {
		return respBody, nil
	}

	rules := ResolveAdapterRules(provider)
	reqIsGemini := strings.Contains(strings.ToLower(reqModel), "gemini")
	hasSigInBody := bytes.Contains(respBody, []byte("thought_signature"))
	if rules == nil && !reqIsGemini && !hasSigInBody {
		return respBody, nil
	}
	// Every other rule rewrites chat choices. Vectors and scores have none, and
	// decoding them into maps costs many times their size.
	if (strings.HasSuffix(endpoint, "/embeddings") || strings.HasSuffix(endpoint, "/rerank")) && (rules == nil || rules.UnwrapRoot == "") {
		return respBody, nil
	}

	var data map[string]any
	if err := json.Unmarshal(respBody, &data); err != nil {
		return respBody, nil
	}

	// 1. UnwrapRoot (e.g. data in {code: 0, data: {...}})
	if rules != nil && rules.UnwrapRoot != "" {
		if inner, ok := data[rules.UnwrapRoot].(map[string]any); ok {
			if inner["choices"] != nil || inner["id"] != nil {
				data = inner
			}
		}
	}

	// 2. Rescue From Text: extract markdown JSON tool call blocks into standard tool_calls
	if rules != nil && rules.RescueFromText {
		rescueToolCalls(data)
	}

	// 3. ReasoningFields: normalize e.g. message["reasoning"] -> message["reasoning_content"]
	if rules != nil && len(rules.ReasoningFields) > 0 {
		normalizeReasoningFields(data, rules.ReasoningFields)
	}

	// 4. Gemini Thought Splitting for non-stream
	if rules != nil && (rules.ThoughtTagMarker != "" || rules.GeminiCompat) {
		marker := rules.ThoughtTagMarker
		if marker == "" {
			marker = "thought"
		}
		splitNonStreamThoughts(data, marker)
	}

	// 5. Non-stream Gemini tool_calls thought_signature encoding & caching
	respModel, _ := data["model"].(string)
	isGemini := (rules != nil && (rules.GeminiCompat || rules.ThinkingPolicy == "passback_required" || rules.AnthropicPassbackReq)) ||
		reqIsGemini || strings.Contains(strings.ToLower(respModel), "gemini")
	if isGemini {
		encodeNonStreamToolSignatures(data)
	}

	out, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	return KeepOriginal(respBody, out), nil
}

func normalizeReasoningFields(data map[string]any, fields []string) {
	choices, ok := data["choices"].([]any)
	if !ok {
		return
	}
	for _, chObj := range choices {
		ch, ok := chObj.(map[string]any)
		if !ok {
			continue
		}
		msg, ok := ch["message"].(map[string]any)
		if !ok {
			continue
		}
		if existing, ok := msg["reasoning_content"].(string); ok && strings.TrimSpace(existing) != "" {
			continue
		}
		for _, field := range fields {
			if field == "" || field == "reasoning_content" {
				continue
			}
			if val, ok := msg[field].(string); ok && strings.TrimSpace(val) != "" {
				msg["reasoning_content"] = val
				break
			}
		}
	}
}

func encodeNonStreamToolSignatures(data map[string]any) {
	choices, ok := data["choices"].([]any)
	if !ok {
		return
	}
	for _, chObj := range choices {
		ch, ok := chObj.(map[string]any)
		if !ok {
			continue
		}
		msg, ok := ch["message"].(map[string]any)
		if !ok {
			continue
		}
		tcs, ok := msg["tool_calls"].([]any)
		if !ok || len(tcs) == 0 {
			continue
		}
		for _, tcObj := range tcs {
			tc, ok := tcObj.(map[string]any)
			if !ok {
				continue
			}
			idStr, _ := tc["id"].(string)
			if idStr == "" {
				continue
			}
			var sig string
			if s, ok := tc["thought_signature"].(string); ok && s != "" {
				sig = s
			} else if ec, ok := tc["extra_content"].(map[string]any); ok {
				if g, ok := ec["google"].(map[string]any); ok {
					if s, ok := g["thought_signature"].(string); ok && s != "" {
						sig = s
					}
				}
			}
			if sig == "" {
				if strings.Contains(idStr, SigSep) {
					parts := strings.SplitN(idStr, SigSep, 2)
					DefaultSigCache.Put(parts[0], parts[1])
				}
				continue
			}
			baseID := idStr
			if strings.Contains(idStr, SigSep) {
				baseID = strings.SplitN(idStr, SigSep, 2)[0]
			}
			DefaultSigCache.Put(baseID, sig)
			tc["id"] = baseID + SigSep + sig
		}
	}
}

func rescueToolCalls(data map[string]any) {
	choices, ok := data["choices"].([]any)
	if !ok {
		return
	}

	for _, chObj := range choices {
		ch, ok := chObj.(map[string]any)
		if !ok {
			continue
		}
		msg, ok := ch["message"].(map[string]any)
		if !ok {
			continue
		}

		content, ok := msg["content"].(string)
		if !ok || !strings.Contains(content, "```") {
			continue
		}

		match := jsonBlockRegex.FindStringSubmatch(content)
		if len(match) < 2 {
			continue
		}

		jsonStr := strings.TrimSpace(match[1])
		var parsed any
		if err := json.Unmarshal([]byte(jsonStr), &parsed); err != nil {
			continue
		}

		var toolCalls []map[string]any
		switch p := parsed.(type) {
		case map[string]any:
			if name, ok := p["name"].(string); ok {
				argsBytes, _ := json.Marshal(p["arguments"])
				toolCalls = append(toolCalls, map[string]any{
					"id":   "call_rescued_0",
					"type": "function",
					"function": map[string]any{
						"name":      name,
						"arguments": string(argsBytes),
					},
				})
			}
		case []any:
			for idx, item := range p {
				if itemMap, ok := item.(map[string]any); ok {
					if name, ok := itemMap["name"].(string); ok {
						argsBytes, _ := json.Marshal(itemMap["arguments"])
						toolCalls = append(toolCalls, map[string]any{
							"id":   fmt.Sprintf("call_rescued_%d", idx),
							"type": "function",
							"function": map[string]any{
								"name":      name,
								"arguments": string(argsBytes),
							},
						})
					}
				}
			}
		}

		if len(toolCalls) > 0 {
			cleanedContent := strings.TrimSpace(jsonBlockRegex.ReplaceAllString(content, ""))
			msg["content"] = cleanedContent
			msg["tool_calls"] = toolCalls
			ch["finish_reason"] = "tool_calls"
		}
	}
}

func splitNonStreamThoughts(data map[string]any, marker string) {
	choices, ok := data["choices"].([]any)
	if !ok {
		return
	}

	if marker == "" {
		marker = "thought"
	}
	marker = strings.Trim(marker, "<>/")
	openTag := "<" + marker + ">"

	for _, chObj := range choices {
		ch, ok := chObj.(map[string]any)
		if !ok {
			continue
		}
		msg, ok := ch["message"].(map[string]any)
		if !ok {
			continue
		}
		content, ok := msg["content"].(string)
		if !ok || content == "" {
			continue
		}
		marked := IsMarkedGeminiThought(msg)
		if !marked && !strings.Contains(content, openTag) {
			continue
		}
		r, a := SplitThoughtsWithMarker(content, marker)
		if marked {
			r += a
			a = ""
		}
		if r != "" {
			if marked {
				existing, _ := msg["reasoning_content"].(string)
				r = existing + r
			}
			msg["reasoning_content"] = r
		}
		msg["content"] = a
	}
}

// NormalizeMessages applies DenyDeveloperRole, SystemFirstOnly, StripEmpty, MergeSystem, and ThinkingPolicy to messages.
func NormalizeMessages(msgs []any, rules *types.AdapterRules, modelName string) []any {
	if rules == nil || len(msgs) == 0 {
		return msgs
	}

	denyDev := rules.DenyDeveloperRole
	sysFirstOnly := rules.SystemFirstOnly
	mergeSys := rules.MergeSystem
	stripEmpty := rules.StripEmpty
	thinkingPolicy := rules.ThinkingPolicy
	if thinkingPolicy == "" {
		if rules.AnthropicStrictSig {
			thinkingPolicy = "strict_signature"
		} else if rules.AnthropicPassbackReq {
			thinkingPolicy = "passback_required"
		}
	}

	var systemParts []string
	var intermediate []map[string]any

	for _, mObj := range msgs {
		m, ok := mObj.(map[string]any)
		if !ok {
			continue
		}

		mCopy := make(map[string]any, len(m))
		for k, v := range m {
			mCopy[k] = v
		}

		role, _ := mCopy["role"].(string)
		if denyDev && role == "developer" {
			role = "system"
			mCopy["role"] = "system"
		}

		if role == "assistant" && thinkingPolicy != "" {
			applyThinkingPolicy(mCopy, thinkingPolicy)
		}

		if stripEmpty && isMessageEmpty(mCopy) {
			continue
		}

		if mergeSys && role == "system" {
			contentStr := extractTextFromContent(mCopy["content"])
			if strings.TrimSpace(contentStr) != "" {
				systemParts = append(systemParts, strings.TrimSpace(contentStr))
			}
		} else {
			if sysFirstOnly && role == "system" && len(intermediate) > 0 {
				mCopy["role"] = "user"
			}
			intermediate = append(intermediate, mCopy)
		}
	}

	if mergeSys {
		var result []any
		if len(systemParts) > 0 {
			result = append(result, map[string]any{
				"role":    "system",
				"content": strings.Join(systemParts, "\n\n"),
			})
		}
		for _, m := range intermediate {
			result = append(result, m)
		}
		return result
	}

	result := make([]any, len(intermediate))
	for i, m := range intermediate {
		result[i] = m
	}
	return result
}

// isMessageEmpty checks if a message should be stripped under StripEmpty rule.
// It drops empty text messages while preserving messages with tool_calls or non-text parts (e.g. images).
func isMessageEmpty(m map[string]any) bool {
	// Preserve if message has tool calls
	if tcs, ok := m["tool_calls"].([]any); ok && len(tcs) > 0 {
		return false
	}

	content := m["content"]
	if content == nil {
		return true
	}

	switch c := content.(type) {
	case string:
		return strings.TrimSpace(c) == ""
	case []any:
		var nonEmpties []any
		for _, part := range c {
			switch p := part.(type) {
			case string:
				if strings.TrimSpace(p) != "" {
					nonEmpties = append(nonEmpties, p)
				}
			case map[string]any:
				partType, _ := p["type"].(string)
				if partType == "text" {
					txt, _ := p["text"].(string)
					if strings.TrimSpace(txt) != "" {
						nonEmpties = append(nonEmpties, p)
					}
				} else {
					// image_url, input_audio, document, etc.
					nonEmpties = append(nonEmpties, p)
				}
			default:
				nonEmpties = append(nonEmpties, p)
			}
		}
		if len(nonEmpties) == 0 {
			return true
		}
		m["content"] = nonEmpties
		return false
	default:
		return false
	}
}

// applyThinkingPolicy handles "strip", "strict_signature", and "passback_required".
func applyThinkingPolicy(m map[string]any, policy string) {
	switch policy {
	case "strip":
		delete(m, "reasoning_content")
		delete(m, "reasoning")
		if contentList, ok := m["content"].([]any); ok {
			var newContent []any
			for _, part := range contentList {
				if pMap, ok := part.(map[string]any); ok {
					if pType, _ := pMap["type"].(string); pType == "thinking" {
						continue
					}
				}
				newContent = append(newContent, part)
			}
			m["content"] = newContent
		}
	case "strict_signature":
		if contentList, ok := m["content"].([]any); ok {
			var newContent []any
			for _, part := range contentList {
				if pMap, ok := part.(map[string]any); ok {
					if pType, _ := pMap["type"].(string); pType == "thinking" {
						sig, _ := pMap["signature"].(string)
						if strings.TrimSpace(sig) == "" {
							continue // drop unsigned thinking block
						}
					}
				}
				newContent = append(newContent, part)
			}
			m["content"] = newContent
		}
	case "passback_required":
		// Preserves thinking blocks and required signatures {id}:::{sig}
	}
}

// extractTextFromContent extracts textual representation from content (string or slice of parts).
func extractTextFromContent(c any) string {
	if c == nil {
		return ""
	}
	switch v := c.(type) {
	case string:
		return v
	case []any:
		var sb strings.Builder
		for _, part := range v {
			switch p := part.(type) {
			case string:
				if sb.Len() > 0 {
					sb.WriteString("\n")
				}
				sb.WriteString(strings.TrimSpace(p))
			case map[string]any:
				if pType, _ := p["type"].(string); pType == "text" {
					txt, _ := p["text"].(string)
					if strings.TrimSpace(txt) != "" {
						if sb.Len() > 0 {
							sb.WriteString("\n")
						}
						sb.WriteString(strings.TrimSpace(txt))
					}
				}
			}
		}
		return sb.String()
	default:
		return ""
	}
}

// WrapStreamTransformer attaches stream transformations (ThoughtSplitter, Signature preservation).
func (e *DefaultEngine) WrapStreamTransformer(
	endpoint string,
	upstreamReader http.Flusher,
	provider *types.ProviderConfig,
	reqModel string,
) {
	// Handled at scheduler / peek level
}

// MaxAggregateBytes bounds the text and tool arguments gathered from a stream.
// A variable so that tests can lower it.
var MaxAggregateBytes = 64 << 20

// ErrReplyTooLarge is a reply longer than the gateway holds whole.
var ErrReplyTooLarge = errors.New("upstream reply is longer than the gateway holds")

// AggregateStreamToJSON converts an upstream SSE event stream into a complete non-streaming chat.completion JSON response.
func AggregateStreamToJSON(r io.Reader) ([]byte, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), maxAggregateScannerToken)
	var finalID string
	var finalModel string
	var contentBuilder strings.Builder
	var reasoningBuilder strings.Builder
	var role string
	var finishReason string
	var usage any
	var calls []*streamedCall
	callAt := map[int]*streamedCall{}
	used := 0

	// appendCapped adds to one gathered string and reports a reply over the limit.
	appendCapped := func(dst *strings.Builder, s string) bool {
		if used += len(s); used > MaxAggregateBytes {
			return true
		}
		dst.WriteString(s)
		return false
	}

	capped := false
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(line[5:])
		if payload == "" || payload == "[DONE]" {
			continue
		}

		var chunk map[string]any
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			continue
		}

		if id, ok := chunk["id"].(string); ok && id != "" {
			finalID = id
		}
		if model, ok := chunk["model"].(string); ok && model != "" {
			finalModel = model
		}

		if u, ok := chunk["usage"].(map[string]any); ok {
			usage = u
		}
		choices, ok := chunk["choices"].([]any)
		if !ok || len(choices) == 0 {
			continue
		}

		ch, ok := choices[0].(map[string]any)
		if !ok {
			continue
		}

		if fr, ok := ch["finish_reason"].(string); ok && fr != "" {
			finishReason = fr
		}

		delta, ok := ch["delta"].(map[string]any)
		if !ok {
			continue
		}

		if rStr, ok := delta["role"].(string); ok && rStr != "" {
			role = rStr
		}
		if c, ok := delta["content"].(string); ok {
			if appendCapped(&contentBuilder, c) {
				capped = true
				break
			}
		}
		rc, _ := delta["reasoning_content"].(string)
		if rc == "" {
			rc, _ = delta["reasoning"].(string)
		}
		if appendCapped(&reasoningBuilder, rc) {
			capped = true
			break
		}
		fragments, _ := delta["tool_calls"].([]any)
		for _, entry := range fragments {
			fragment, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			// Fragments of one call share its index; a call with none is whole.
			index, indexed := fragment["index"].(float64)
			call := callAt[int(index)]
			id, _ := fragment["id"].(string)
			if call == nil || !indexed && id != "" {
				call = &streamedCall{kind: "function"}
				calls = append(calls, call)
				callAt[int(index)] = call
			}
			if id != "" {
				call.id = id
			}
			if kind, _ := fragment["type"].(string); kind != "" {
				call.kind = kind
			}
			if extra, ok := fragment["extra_content"]; ok {
				call.extra = extra
			}
			function, _ := fragment["function"].(map[string]any)
			if name, _ := function["name"].(string); name != "" {
				call.name = name
			}
			arguments, _ := function["arguments"].(string)
			if appendCapped(&call.arguments, arguments) {
				capped = true
				break
			}
		}
		if capped {
			break
		}
	}
	// A reply cut at the limit is not an answer.
	if capped {
		return nil, ErrReplyTooLarge
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}

	if role == "" {
		role = "assistant"
	}
	if finishReason == "" {
		finishReason = "stop"
	}

	msg := map[string]any{
		"role":    role,
		"content": contentBuilder.String(),
	}
	if reasoningBuilder.Len() > 0 {
		msg["reasoning_content"] = reasoningBuilder.String()
	}
	if len(calls) > 0 {
		gathered := make([]any, 0, len(calls))
		for _, call := range calls {
			entry := map[string]any{"id": call.id, "type": call.kind,
				"function": map[string]any{"name": call.name, "arguments": call.arguments.String()}}
			if call.extra != nil {
				entry["extra_content"] = call.extra
			}
			gathered = append(gathered, entry)
		}
		msg["tool_calls"] = gathered
		if contentBuilder.Len() == 0 {
			msg["content"] = nil
		}
	}

	result := map[string]any{
		"id":     finalID,
		"object": "chat.completion",
		"model":  finalModel,
		"choices": []any{
			map[string]any{
				"index":         0,
				"message":       msg,
				"finish_reason": finishReason,
			},
		},
	}

	if usage != nil {
		result["usage"] = usage
	}
	return json.Marshal(result)
}

// streamedCall is a tool call being gathered from its stream fragments.
type streamedCall struct {
	id, kind, name string
	arguments      strings.Builder
	extra          any
}

// findTopLevelString scans a JSON object for a top-level string field like "model": "gpt-4o".
// It returns the string value, the index of the start of the value (after quote),
// the index of the end of the value (before quote), and whether it was found.
func findTopLevelString(data []byte, key string) (val string, valStart, valEnd int, found bool) {
	depth := 0
	inString := false
	escape := false
	n := len(data)

	for i := 0; i < n; i++ {
		b := data[i]
		if escape {
			escape = false
			continue
		}
		if b == '\\' && inString {
			escape = true
			continue
		}
		if b == '"' {
			inString = !inString
			if inString && depth == 1 {
				kStart := i + 1
				kEnd := -1
				for j := kStart; j < n; j++ {
					if data[j] == '\\' {
						j++
						continue
					}
					if data[j] == '"' {
						kEnd = j
						break
					}
				}
				if kEnd != -1 && string(data[kStart:kEnd]) == key {
					idx := kEnd + 1
					for idx < n && (data[idx] == ' ' || data[idx] == '\t' || data[idx] == '\r' || data[idx] == '\n' || data[idx] == ':') {
						idx++
					}
					if idx < n && data[idx] == '"' {
						vStart := idx + 1
						vEnd := -1
						for j := vStart; j < n; j++ {
							if data[j] == '\\' {
								j++
								continue
							}
							if data[j] == '"' {
								vEnd = j
								break
							}
						}
						if vEnd != -1 {
							return string(data[vStart:vEnd]), vStart, vEnd, true
						}
					}
				}
				if kEnd != -1 {
					i = kEnd
					inString = false
				}
			}
			continue
		}
		if inString {
			continue
		}
		if b == '{' {
			depth++
		} else if b == '}' {
			depth--
			if depth == 0 {
				break
			}
		}
	}
	return "", 0, 0, false
}

// findTopLevelBool scans a JSON object for a top-level boolean field like "stream": true.
// It returns the bool value, the start index of the literal, the end index of the literal,
// and whether it was found.
func findTopLevelBool(data []byte, key string) (val bool, valStart, valEnd int, found bool) {
	depth := 0
	inString := false
	escape := false
	n := len(data)

	for i := 0; i < n; i++ {
		b := data[i]
		if escape {
			escape = false
			continue
		}
		if b == '\\' && inString {
			escape = true
			continue
		}
		if b == '"' {
			inString = !inString
			if inString && depth == 1 {
				kStart := i + 1
				kEnd := -1
				for j := kStart; j < n; j++ {
					if data[j] == '\\' {
						j++
						continue
					}
					if data[j] == '"' {
						kEnd = j
						break
					}
				}
				if kEnd != -1 && string(data[kStart:kEnd]) == key {
					idx := kEnd + 1
					for idx < n && (data[idx] == ' ' || data[idx] == '\t' || data[idx] == '\r' || data[idx] == '\n' || data[idx] == ':') {
						idx++
					}
					if idx+4 <= n && string(data[idx:idx+4]) == "true" {
						return true, idx, idx + 4, true
					}
					if idx+5 <= n && string(data[idx:idx+5]) == "false" {
						return false, idx, idx + 5, true
					}
				}
				if kEnd != -1 {
					i = kEnd
					inString = false
				}
			}
			continue
		}
		if inString {
			continue
		}
		if b == '{' {
			depth++
		} else if b == '}' {
			depth--
			if depth == 0 {
				break
			}
		}
	}
	return false, 0, 0, false
}

// SynthesizeSSEFromJSON converts a complete non-streaming completion body into a
// minimal OpenAI-compatible SSE stream. It exists for upstreams that ignore
// stream=true: the gateway would otherwise forward raw JSON under a
// text/event-stream header, which breaks every SSE client and loses usage stats.
//
// Output: one delta chunk carrying the message content/tool calls, one final chunk
// carrying finish_reason plus usage, then "data: [DONE]".
func SynthesizeSSEFromJSON(body []byte) []byte {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return []byte("data: [DONE]\n\n")
	}

	var payload map[string]any
	if err := json.Unmarshal(trimmed, &payload); err != nil {
		// Not JSON we understand: emit it as a single opaque data frame so the client
		// still gets a well-formed SSE stream.
		return []byte("data: " + string(trimmed) + "\n\ndata: [DONE]\n\n")
	}

	id, _ := payload["id"].(string)
	if id == "" {
		id = "chatcmpl-synth"
	}
	model, _ := payload["model"].(string)
	created := int64(0)
	switch v := payload["created"].(type) {
	case float64:
		created = int64(v)
	case int64:
		created = v
	}
	if created == 0 {
		created = time.Now().Unix()
	}

	var content string
	finishReason := "stop"
	var toolCalls any
	var reasoning string
	if choices, ok := payload["choices"].([]any); ok && len(choices) > 0 {
		if choice, ok := choices[0].(map[string]any); ok {
			if msg, ok := choice["message"].(map[string]any); ok {
				if s, ok := msg["content"].(string); ok {
					content = s
				}
				if tc, ok := msg["tool_calls"]; ok {
					toolCalls = tc
				}
				if reasoning, _ = msg["reasoning_content"].(string); reasoning == "" {
					reasoning, _ = msg["reasoning"].(string)
				}
			}
			if fr, ok := choice["finish_reason"].(string); ok && fr != "" {
				finishReason = fr
			}
		}
	}

	var buf bytes.Buffer
	emit := func(obj map[string]any) {
		raw, err := json.Marshal(obj)
		if err != nil {
			return
		}
		buf.WriteString("data: ")
		buf.Write(raw)
		buf.WriteString("\n\n")
	}

	delta := map[string]any{"role": "assistant"}
	if reasoning != "" {
		// Thinking goes in its own frame ahead of the answer, as a stream sends it.
		emit(map[string]any{
			"id": id, "object": "chat.completion.chunk", "created": created, "model": model,
			"choices": []any{map[string]any{"index": 0, "delta": map[string]any{"role": "assistant", "reasoning_content": reasoning}, "finish_reason": nil}},
		})
		delta = map[string]any{}
	}
	if content != "" {
		delta["content"] = content
	}
	if toolCalls != nil {
		delta["tool_calls"] = toolCalls
	}
	emit(map[string]any{
		"id": id, "object": "chat.completion.chunk", "created": created, "model": model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": nil}},
	})

	final := map[string]any{
		"id": id, "object": "chat.completion.chunk", "created": created, "model": model,
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": finishReason}},
	}
	if usage, ok := payload["usage"]; ok && usage != nil {
		final["usage"] = usage
	}
	emit(final)

	buf.WriteString("data: [DONE]\n\n")
	return buf.Bytes()
}
