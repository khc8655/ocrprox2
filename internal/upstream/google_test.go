package upstream

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestGoogleBadKeyReadsAsUnauthorized(t *testing.T) {
	const base = "https://generativelanguage.googleapis.com/v1beta/openai"
	for _, tc := range []struct {
		name, reply, want string
		status            int
	}{
		{"wrapped in an array", "[{\n  \"error\": {\"code\": 400, \"message\": \"Please pass a valid API key\"}\n}\n]", "{\n  \"error\": {\"code\": 400", 401},
		{"reason code", `{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}`, `{"error"`, 401},
		{"a bad request stays one", `[{"error":{"message":"Invalid JSON payload"}}]`, `{"error"`, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := &http.Client{Transport: vertexTestTransport(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 400, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(tc.reply))}, nil
			})}
			req, err := http.NewRequest(http.MethodPost, base+"/chat/completions", strings.NewReader(`{}`))
			if err != nil {
				t.Fatal(err)
			}
			resp, err := Do(client, req, base, "synthetic-key")
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tc.status || !strings.HasPrefix(string(body), tc.want) {
				t.Fatalf("status %d body %s", resp.StatusCode, body)
			}
		})
	}
}
