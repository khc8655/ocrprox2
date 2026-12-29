package scheduler

import (
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/khc8655/llmproxy2/internal/types"
)

// Request headers that are part of the API call itself go upstream as sent.
// Credentials and cookies never do, and neither do OpenAI-Organization or
// OpenAI-Project, which name the caller's account rather than the upstream key's.
var (
	forwardedHeaders = []string{"OpenAI-Beta", "X-Request-Id", "X-Client-Request-Id"}
	// These name the client program, so hide_client_name keeps them back.
	clientNameHeaders = []string{"X-App"}
)

const clientNamePrefix = "X-Stainless-"

// credentialParams are the query names a caller's key can travel under.
var credentialParams = []string{"key", "token", "password", "api_key", "apikey", "api-key", "access_token"}

func forwardClientRequest(upReq, inbound *http.Request, prov *types.ProviderConfig) {
	if inbound == nil {
		return
	}
	for name, values := range inbound.Header {
		named := slices.Contains(clientNameHeaders, name) || strings.HasPrefix(name, clientNamePrefix)
		if named && prov != nil && prov.HideClientName {
			continue
		}
		if named || slices.ContainsFunc(forwardedHeaders, func(h string) bool { return strings.EqualFold(h, name) }) {
			upReq.Header[name] = slices.Clone(values)
		}
	}
	if inbound.URL != nil && inbound.URL.RawQuery != "" {
		upReq.URL.RawQuery = forwardedQuery(upReq.URL.RawQuery, inbound.URL.RawQuery)
	}
}

// forwardedQuery appends the caller's parameters, in order and as spelled, to
// the ones the provider's base URL already has. Those win over the caller's.
func forwardedQuery(configured, inbound string) string {
	own, _ := url.ParseQuery(configured)
	parts := make([]string, 0, 4)
	if configured != "" {
		parts = append(parts, configured)
	}
	for _, part := range strings.Split(inbound, "&") {
		raw, _, _ := strings.Cut(part, "=")
		name, err := url.QueryUnescape(raw)
		if part == "" || err != nil || own.Has(name) || slices.Contains(credentialParams, strings.ToLower(name)) {
			continue
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, "&")
}

// gatewayMillis is the part of a request the gateway itself took: all of it,
// less the wait in queue, the upstream that answered and the attempts before it.
func gatewayMillis(total, queued, upstream int64, earlier []types.Try) int64 {
	own := total - queued - upstream
	for _, try := range earlier {
		own -= try.Millis
	}
	return max(own, 0)
}
