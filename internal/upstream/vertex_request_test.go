package upstream

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func convertedVertexChat(t *testing.T, chat, model string) string {
	t.Helper()
	var parsed vertexObject
	if err := json.Unmarshal([]byte(chat), &parsed); err != nil {
		t.Fatal(err)
	}
	body, err := vertexChatBody(parsed, model)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func wantAll(t *testing.T, got string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(got, want) {
			t.Errorf("missing %s in %s", want, got)
		}
	}
}

func TestVertexAPIKeySignsAProjectAddress(t *testing.T) {
	const base = "https://aiplatform.us.rep.googleapis.com/v1/projects/test-project/locations/us"
	for _, tc := range []struct{ key, header, value string }{
		{"synthetic-api-key", "X-Goog-Api-Key", "synthetic-api-key"},
		{"ya29.synthetic-token", "Authorization", "Bearer ya29.synthetic-token"},
	} {
		var seen []string
		client := &http.Client{Transport: vertexTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.Header.Get(tc.header) != tc.value || (tc.header != "Authorization" && r.Header.Get("Authorization") != "") {
				t.Errorf("credential headers for %s: %v", tc.header, r.Header)
			}
			seen = append(seen, r.URL.String())
			rec := httptest.NewRecorder()
			if strings.HasSuffix(r.URL.Path, ":countTokens") {
				_, _ = rec.WriteString(`{"totalTokens":1}`)
			} else {
				_, _ = rec.WriteString(`{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}`)
			}
			return rec.Result(), nil
		})}
		for _, call := range []struct{ method, path, body string }{
			{http.MethodGet, "/models", ""},
			{http.MethodPost, "/chat/completions", `{"model":"gemini-helium","messages":[{"role":"user","content":"hi"}]}`},
		} {
			req, err := http.NewRequest(call.method, base+call.path, strings.NewReader(call.body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer "+tc.key)
			resp, err := Do(client, req, base, tc.key)
			if err != nil || resp.StatusCode != http.StatusOK {
				t.Fatalf("%s: %v %v", call.path, resp, err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if call.method == http.MethodGet {
				wantAll(t, string(body), `"gemini-helium"`, `"gemini-4-neon"`, `"gemini-3.8-flash"`)
			}
		}
		want := []string{base + "/publishers/google/models/gemini-3.8-flash:countTokens", base + "/publishers/google/models/gemini-helium:generateContent"}
		if !slices.Equal(seen, want) {
			t.Errorf("addresses = %v", seen)
		}
	}
}

func TestVertexModelsByLocation(t *testing.T) {
	has := func(location, model string) bool { return slices.Contains(VertexModels(location), model) }
	if !has("", "gemini-3.1-pro-preview") || !has("global", "gemini-helium") || !has("us", "gemini-helium") || has("eu", "gemini-helium") ||
		has("us", "gemini-2.5-pro") || !has("asia-northeast1", "gemini-2.5-pro") || has("asia-northeast1", "gemini-3.8-flash") {
		t.Fatal("location lists do not match the served models")
	}
}

func TestVertexChatAcceptsEveryChatPartShape(t *testing.T) {
	got := convertedVertexChat(t, `{"messages":[{"role":"user","content":[
		{"type":"text","text":"look"},
		{"type":"image_url","image_url":{"url":"https://example.com/a.png?size=1"}},
		{"type":"input_audio","input_audio":{"data":"QUFB","format":"mp3"}},
		{"type":"file","file":{"filename":"a.pdf","file_data":"data:application/pdf;base64,UERG"}}]}]}`, "gemini-3.8-flash")
	wantAll(t, got,
		`"fileData":{"fileUri":"https://example.com/a.png?size=1","mimeType":"image/png"}`,
		`"inlineData":{"data":"QUFB","mimeType":"audio/mp3"}`,
		`"inlineData":{"data":"UERG","mimeType":"application/pdf"}`)
	if strings.Contains(got, "generationConfig") {
		t.Error("an unset thinking level must leave the model default: " + got)
	}
}

func TestVertexChatRepairsToolHistory(t *testing.T) {
	// A history that opens with the model, answers one of two calls with an
	// array, adds words and then stops on the model.
	got := convertedVertexChat(t, `{"messages":[
		{"role":"assistant","content":null,"tool_calls":[
			{"id":"a","type":"function","function":{"name":"9tool","arguments":"{}"}},
			{"id":"b","type":"function","function":{"name":"other","arguments":""}}]},
		{"role":"tool","tool_call_id":"a","content":[{"type":"text","text":"one"},{"type":"text","text":"two"},{"type":"image_url","image_url":{"url":"data:image/png;base64,YQ=="}}]},
		{"role":"user","content":"go on"},
		{"role":"assistant","content":"done"}]}`, "gemini-3.8-flash")
	var body struct {
		Contents []struct {
			Role  string           `json:"role"`
			Parts []map[string]any `json:"parts"`
		} `json:"contents"`
	}
	if err := json.Unmarshal([]byte(got), &body); err != nil {
		t.Fatal(err)
	}
	var shape []string
	for _, turn := range body.Contents {
		kinds := turn.Role
		for _, part := range turn.Parts {
			for key := range part {
				if key != "thoughtSignature" {
					kinds += " " + key
				}
			}
		}
		shape = append(shape, kinds)
	}
	want := []string{"user text", "model functionCall functionCall", "user functionResponse functionResponse", "user inlineData text", "model text", "user text"}
	if !slices.Equal(shape, want) {
		t.Fatalf("turns = %q\n%s", shape, got)
	}
	wantAll(t, got, `"name":"_x_9tool"`, `"output":"one\ntwo"`, vertexNoResult)
	if strings.Count(got, vertexSkipSignature) != 1 {
		t.Error("only the first unsigned call takes the placeholder: " + got)
	}
}

func TestVertexToolSchemasAndChoice(t *testing.T) {
	got := convertedVertexChat(t, `{"messages":[{"role":"user","content":"hi"}],"tool_choice":{"type":"function","function":{"name":"walk"}},"tools":[
		{"type":"function","function":{"name":"walk","parameters":{"type":"object","title":"kept","properties":{"node":{"$ref":"#/$defs/node"}},
			"$defs":{"node":{"type":"object","properties":{"next":{"$ref":"#/$defs/node"},"leaf":{"$ref":"#/$defs/leaf"}}},"leaf":{"type":"string"}}}}},
		{"type":"function","function":{"name":"now"}}]}`, "gemini-3.8-flash")
	wantAll(t, got, `"title":"kept"`, `"next":{"type":"object"}`, `"leaf":{"$ref":"#/$defs/leaf"}`,
		`"name":"now","parametersJsonSchema":{"properties":{},"type":"object"}`,
		`"allowedFunctionNames":["walk"]`, `"mode":"ANY"`)
	none := convertedVertexChat(t, `{"messages":[{"role":"user","content":"hi"}],"tool_choice":"none","tools":[{"type":"function","function":{"name":"now"}}]}`, "gemini-3.8-flash")
	if strings.Contains(none, "functionDeclarations") {
		t.Error("tool_choice none still declared tools: " + none)
	}
}

func TestVertexReplyRestoresNamesAndReportsRefusals(t *testing.T) {
	encoder := vertexReplyEncoder{expected: 1, finished: map[int]bool{}, toolIndex: map[int]int{}}
	reply, err := encoder.encode([]byte(`{"candidates":[{"content":{"parts":[{"functionCall":{"name":"default_api:_x_9tool","args":{}}}]},"finishReason":"STOP"}],"usageMetadata":{"cachedContentTokenCount":4}}`))
	if err != nil {
		t.Fatal(err)
	}
	wantAll(t, string(reply), `"name":"9tool"`, `"finish_reason":"tool_calls"`, `"cached_tokens":4`)
	encoder = vertexReplyEncoder{expected: 1, finished: map[int]bool{}, toolIndex: map[int]int{}}
	reply, err = encoder.encode([]byte(`{"promptFeedback":{"blockReason":"SAFETY"}}`))
	if err != nil {
		t.Fatal(err)
	}
	wantAll(t, string(reply), `"finish_reason":"content_filter"`)
}
