// Package upstream provides URL resolution, HTTP transport with netguard Happy Eyeballs,
// and SSE scanning utilities.
package upstream

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/khc8655/llmproxy2/internal/types"
)

var apiVersionRegex = regexp.MustCompile(`/v\d+[^/]*/|/v\d+(\.[^/]+)?(/.*)?$`)

var vertexProjectEndpoint = regexp.MustCompile(`^/v1(?:beta1)?/projects/[^/]+/locations/[^/]+$`)

// IsVertexOpenAI identifies Google's project-scoped Gemini chat endpoint.
func IsVertexOpenAI(baseURL string) bool {
	u := vertexURL(baseURL)
	return u != nil && strings.HasSuffix(u.Path, "/endpoints/openapi") && vertexProjectEndpoint.MatchString(strings.TrimSuffix(u.Path, "/endpoints/openapi"))
}

func IsVertexProject(baseURL string) bool {
	u := vertexURL(baseURL)
	return u != nil && vertexProjectEndpoint.MatchString(strings.TrimSuffix(u.Path, "/endpoints/openapi"))
}

func IsVertexExpress(baseURL string) bool {
	u := vertexURL(baseURL)
	return u != nil && u.Hostname() == "aiplatform.googleapis.com" && u.Path == "/v1"
}

func IsVertexNative(baseURL string) bool {
	return IsVertexExpress(baseURL) || (IsVertexProject(baseURL) && !IsVertexOpenAI(baseURL))
}

func vertexURL(baseURL string) *url.URL {
	u, err := url.Parse(baseURL)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Port() != "" && u.Port() != "443") {
		return nil
	}
	host := strings.ToLower(u.Hostname())
	if host != "aiplatform.googleapis.com" && !strings.HasSuffix(host, "-aiplatform.googleapis.com") && host != "aiplatform.us.rep.googleapis.com" && host != "aiplatform.eu.rep.googleapis.com" {
		return nil
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u
}

// VertexGeminiModel converts a Gemini ID to the publisher-qualified chat ID.
func VertexGeminiModel(model string) string {
	if strings.HasPrefix(strings.ToLower(model), "gemini-") {
		return "google/" + model
	}
	return model
}

var endpointSuffix = regexp.MustCompile(`/(chat/completions|responses|messages|embeddings|rerank|ocr|models)$`)

func endpointPath(path string) string {
	return strings.TrimPrefix(strings.TrimPrefix(strings.TrimLeft(path, "/"), "api/v1/"), "v1/")
}

// JoinUpstream replaces a known endpoint, leaving a query after the new path.
func JoinUpstream(baseURL, path string) string {
	base, query, hasQuery := strings.Cut(strings.TrimSpace(baseURL), "?")
	base = strings.TrimRight(base, "/")
	suffix := "/" + endpointPath(path)
	_, hostPath, _ := strings.Cut(base, "://")
	if match := endpointSuffix.FindString(hostPath); match != "" {
		base = strings.TrimSuffix(base, match)
	} else if strings.HasSuffix(hostPath, suffix) {
		suffix = ""
	} else if !apiVersionRegex.MatchString(hostPath) && !strings.Contains(hostPath, "/endpoints/openapi") {
		base += "/v1"
	}
	if hasQuery {
		suffix += "?" + query
	}
	return base + suffix
}

// Resolve uses an optional probe base, but always takes overrides from saved config.
func Resolve(p *types.ProviderConfig, base, path string) string {
	if p == nil {
		return JoinUpstream(base, path)
	}
	if base == "" {
		base = p.BaseURL
	}
	name := endpointPath(path)
	if name == "chat/completions" {
		name = "chat"
	}
	if name == "messages" && p.AnthropicBaseURL != "" {
		base = p.AnthropicBaseURL
	}
	if raw := p.Endpoint(name); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.User != nil || strings.ContainsAny(raw, "#\\") {
			return ""
		}
		if strings.HasPrefix(raw, "/") && !strings.HasPrefix(raw, "//") {
			b, err := url.Parse(base)
			if err != nil || b.Host == "" || b.User != nil || (b.Scheme != "http" && b.Scheme != "https") {
				return ""
			}
			return b.Scheme + "://" + b.Host + raw
		}
		if (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" {
			return raw
		}
		return ""
	}
	auto := p.AutoComplete
	if auto == nil && p.AdapterRules != nil {
		auto = p.AdapterRules.AutoComplete
	}
	if auto != nil && !*auto {
		return strings.TrimSpace(base)
	}
	if name == "messages" {
		return BuildMessagesUpstream(base, p.AnthropicBaseURL, p.ID)
	}
	return JoinUpstream(base, path)
}

func OCRTarget(p *types.ProviderConfig, native bool) string {
	if native || p.Endpoint("ocr") != "" {
		return Resolve(p, "", "ocr")
	}
	return Resolve(p, "", "chat/completions")
}

// BuildMessagesUpstream builds upstream URL for Anthropic Messages API (/v1/messages).
// Ported 1:1 from Gen 1 upstream.py.
func BuildMessagesUpstream(baseURL, anthropicBaseURL, provider string) string {
	if anthropicBaseURL != "" {
		return JoinUpstream(anthropicBaseURL, "messages")
	}

	p := strings.ToLower(strings.TrimSpace(provider))
	if p == "minimax" {
		b := strings.ToLower(baseURL)
		if strings.Contains(b, "minimax.io") {
			return "https://api.minimax.io/anthropic/v1/messages"
		}
		return "https://api.minimaxi.com/anthropic/v1/messages"
	}

	return JoinUpstream(baseURL, "messages")
}

func isNativeOCRModelKeyword(model string) bool {
	m := strings.TrimSpace(strings.ToLower(model))
	if m == "" {
		return false
	}
	return m == "native_ocr" || m == "native" ||
		strings.Contains(m, "mistral-ocr") || strings.Contains(m, "paddleocr")
}

func IsNativeOCR(targetModel string, prov *types.ProviderConfig, reqModel string) bool {
	if prov != nil {
		if strings.EqualFold(prov.APIType, "ocr") || strings.EqualFold(prov.APIType, "native_ocr") || strings.EqualFold(prov.APIType, "native") {
			return true
		}
		for _, p := range prov.Protocols {
			if strings.EqualFold(p, "ocr") || strings.EqualFold(p, "native_ocr") {
				return true
			}
		}
	}
	if isNativeOCRModelKeyword(targetModel) {
		return true
	}
	if (targetModel == "" || strings.EqualFold(targetModel, "ocr")) && isNativeOCRModelKeyword(reqModel) {
		return true
	}
	return false
}
