package upstream_test

import (
	"bytes"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/khc8655/llmproxy2/internal/adapters"
	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/upstream"
)

type vertexWire func(*http.Request) (*http.Response, error)

func (f vertexWire) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A streamed tool call goes back to Gemini with its signature even when the
// client keeps nothing but the call id, and user headers still apply.
func TestVertexSignatureSurvivesAClientThatKeepsOnlyTheCallID(t *testing.T) {
	const base = "https://aiplatform.googleapis.com/v1"
	provider := &types.ProviderConfig{ID: "v", PresetID: "vertex", BaseURL: base,
		AdapterRules: &types.AdapterRules{ExtraHeaders: map[string]string{"X-Synthetic": "yes"}, GeminiCompat: true}}
	var sent string
	client := &http.Client{Transport: vertexWire(func(r *http.Request) (*http.Response, error) {
		body, _ := io.ReadAll(r.Body)
		sent = string(body)
		reply := "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"now\",\"args\":{}},\"thoughtSignature\":\"c2lnbmVk\"}]},\"finishReason\":\"STOP\"}]}\n\n"
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(reply))}, nil
	})}
	call := func(chat string) string {
		body, headers, _, err := adapters.NewDefaultEngine().PrepareRequest("/v1/chat/completions", []byte(chat), provider, "gemini-3.8-flash", false)
		if err != nil || headers["X-Synthetic"] != "yes" {
			t.Fatalf("prepare: %v %v", headers, err)
		}
		req, err := http.NewRequest(http.MethodPost, base+"/chat/completions", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		resp, err := upstream.Do(client, req, base, "synthetic-key")
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("send: %v %v", resp, err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return string(out)
	}
	reply := call(`{"model":"gemini-3.8-flash","stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	found := regexp.MustCompile(`"id":"(call_[^"]+)"`).FindStringSubmatch(reply)
	if found == nil || !strings.HasSuffix(found[1], adapters.SigSep+"c2lnbmVk") {
		t.Fatalf("call id lost its signature: %s", reply)
	}
	call(`{"model":"gemini-3.8-flash","stream":true,"messages":[{"role":"user","content":"hi"},
		{"role":"assistant","content":null,"tool_calls":[{"id":"` + found[1] + `","type":"function","function":{"name":"now","arguments":"{}"}}]},
		{"role":"tool","tool_call_id":"` + found[1] + `","content":"noon"}]}`)
	if !strings.Contains(sent, `"thoughtSignature":"c2lnbmVk"`) || strings.Contains(sent, ":::") || strings.Contains(sent, "skip_thought") {
		t.Fatalf("signature did not return to Gemini: %s", sent)
	}
}
