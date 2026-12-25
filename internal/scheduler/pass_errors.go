package scheduler

import (
	"net/http"
	"strings"
)

// passErrorBodyLimit caps how much of an upstream error body a pass_errors
// provider hands to the client (magpie's errors=pass reads the same 1 MiB).
const passErrorBodyLimit = 1 << 20

// passesErrors reports whether the user leaves this provider's HTTP errors to
// the client (pass_errors): asked once, no cooldown, no failover, the error
// returned as the upstream wrote it.
func passesErrors(cand *CandidateKey) bool {
	return cand != nil && cand.Provider != nil && cand.Provider.PassErrors
}

// errorBodyLimit is how much of a non-2xx body to read for cand.
func errorBodyLimit(cand *CandidateKey, normal int64) int64 {
	if passesErrors(cand) {
		return passErrorBodyLimit
	}
	return normal
}

// writePassedErrorHeaders copies the headers a client needs to act on a passed
// error: its Content-Type (JSON when the upstream named none), Retry-After and
// any rate-limit header.
func writePassedErrorHeaders(dst http.Header, src http.Header) {
	ct := src.Get("Content-Type")
	if ct == "" {
		ct = "application/json"
	}
	dst.Set("Content-Type", ct)
	for k, vs := range src {
		if l := strings.ToLower(k); l == "retry-after" || strings.Contains(l, "ratelimit") {
			dst[k] = append([]string(nil), vs...)
		}
	}
}
