package upstream

import (
	"bytes"
	"io"
	"net/http"
	"strings"
)

// googleKeyStatus makes Google's answers to a bad API key read as what they
// are. Google sends 400 INVALID_ARGUMENT, which would otherwise count as the
// caller's own mistake: the key would never rest and no other key be tried.
// The OpenAI-compatible endpoint also wraps its error in an array.
func googleKeyStatus(resp *http.Response, err error) (*http.Response, error) {
	if err != nil || resp == nil || resp.StatusCode != http.StatusBadRequest {
		return resp, err
	}
	const limit = 64 << 10
	head, readErr := io.ReadAll(io.LimitReader(resp.Body, limit))
	rest := resp.Body
	body := head
	if readErr == nil && len(head) < limit {
		if trimmed := bytes.TrimSpace(head); bytes.HasPrefix(trimmed, []byte("[")) && bytes.HasSuffix(trimmed, []byte("]")) {
			body = bytes.TrimSpace(trimmed[1 : len(trimmed)-1])
			resp.ContentLength = int64(len(body))
			resp.Header.Del("Content-Length")
		}
	}
	resp.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(body), rest), rest}
	said := string(body)
	for _, words := range []string{"API_KEY_INVALID", "API key not valid", "Please pass a valid API key", "API key expired"} {
		if strings.Contains(said, words) {
			resp.StatusCode, resp.Status = http.StatusUnauthorized, "401 Unauthorized"
			break
		}
	}
	return resp, nil
}

// isGoogleAIStudio is Google's own Gemini API host.
func isGoogleAIStudio(u string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(u)), "https://generativelanguage.googleapis.com/")
}
