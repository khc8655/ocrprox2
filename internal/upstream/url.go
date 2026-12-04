// Package upstream provides URL resolution, HTTP transport with netguard Happy Eyeballs,
// and SSE scanning utilities.
package upstream

import (
	"net/url"
	"regexp"
	"strings"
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

// JoinUpstream builds upstream URL, handling version paths and custom base URLs automatically.
// Ported 1:1 from Gen 1 upstream.py.
func JoinUpstream(baseURL, path string) string {
	base := strings.TrimRight(baseURL, "/")
	cleanPath := strings.TrimLeft(path, "/")
	cleanPath = strings.TrimPrefix(cleanPath, "api/v1/")
	cleanPath = strings.TrimPrefix(cleanPath, "v1/")

	if strings.HasSuffix(base, "/"+cleanPath) {
		return base
	}

	// If base already contains /v1, /v1beta/openai, /endpoints/openapi, or any API version segment
	if strings.HasSuffix(base, "/v1") ||
		strings.Contains(base, "/v1/") ||
		strings.HasSuffix(base, "/v1beta/openai") ||
		strings.Contains(base, "/endpoints/openapi") ||
		apiVersionRegex.MatchString(base) {
		return base + "/" + cleanPath
	}

	// Default to injecting /v1/
	return base + "/v1/" + cleanPath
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
