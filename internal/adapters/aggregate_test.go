package adapters

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestJoinedReplyKeepsToolCallsAndUsage(t *testing.T) {
	event := func(s string) string { return "data: " + s + "\n\n" }
	stream := event(`{"choices":[{"delta":{"role":"assistant","reasoning":"why"}}]}`) +
		event(`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","type":"function","function":{"name":"f","arguments":"{\"x\":"}}]}}]}`) +
		event(`{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","function":{"name":"g","arguments":""},"extra_content":{"google":{"thought_signature":"s"}}}]}}]}`) +
		event(`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}},{"index":1,"function":{"arguments":"{}"}}]}}]}`) +
		event(`{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}`) +
		event(`{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}`) + "data: [DONE]\n\n"
	out, err := AggregateStreamToJSON(strings.NewReader(stream))
	if err != nil {
		t.Fatal(err)
	}
	var got, want any
	_ = json.Unmarshal(out, &got)
	_ = json.Unmarshal([]byte(`{"id":"","object":"chat.completion","model":"","usage":{"prompt_tokens":3,"completion_tokens":4},
		"choices":[{"index":0,"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"reasoning_content":"why","tool_calls":[
		{"id":"a","type":"function","function":{"name":"f","arguments":"{\"x\":1}"}},
		{"id":"b","type":"function","function":{"name":"g","arguments":"{}"},"extra_content":{"google":{"thought_signature":"s"}}}]}}]}`), &want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %s", out)
	}
}

func TestJoinedReplyOverTheLimitIsAnError(t *testing.T) {
	old := MaxAggregateBytes
	MaxAggregateBytes = 8
	defer func() { MaxAggregateBytes = old }()
	for name, delta := range map[string]string{
		"text":      `{"content":"123456789"}`,
		"thinking":  `{"reasoning_content":"123456789"}`,
		"arguments": `{"tool_calls":[{"index":0,"function":{"arguments":"123456789"}}]}`,
	} {
		if _, err := AggregateStreamToJSON(strings.NewReader("data: {\"choices\":[{\"delta\":" + delta + "}]}\n\n")); !errors.Is(err, ErrReplyTooLarge) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

func TestVendorRulesLeaveVectorRepliesAlone(t *testing.T) {
	provider := &types.ProviderConfig{AdapterRules: &types.AdapterRules{ReasoningFields: []string{"reasoning"}, RescueFromText: true}}
	body := []byte(`{ "data":[{"embedding":[0.1]}], "choices":[{"message":{"reasoning":"x"}}] }`)
	for _, endpoint := range []string{"/v1/embeddings", "/v1/rerank"} {
		if got, err := NewDefaultEngine().TransformNonStreamResponse(endpoint, body, provider, "m"); err != nil || &got[0] != &body[0] {
			t.Fatalf("%s: reply was rewritten: %s %v", endpoint, got, err)
		}
	}
}
