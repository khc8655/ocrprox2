package adapters

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestKeepOriginal(t *testing.T) {
	for name, tc := range map[string]struct{ original, rewritten, want string }{
		"nothing changed": {
			`{ "b":1.0, "a":9007199254740993, "s":"<x> & \u4e2d" }`,
			`{"a":9007199254740992,"b":1,"s":"\u003cx\u003e \u0026 中"}`,
			`{ "b":1.0, "a":9007199254740993, "s":"<x> & \u4e2d" }`,
		},
		"one member changed, one added, one dropped": {
			`{"z":{"y":1,"x":2},"model":"alias","drop":true,"seed":9007199254740993}`,
			`{"added":"<a>","model":"real","seed":9007199254740992,"z":{"x":2,"y":1}}`,
			`{"z":{"y":1,"x":2},"model":"real","seed":9007199254740993,"added":"<a>"}`,
		},
		"edited element keeps its neighbours and its own order": {
			`{"m":[{"role":"user","content":"q"},{"role":"developer","content":"<d>"}]}`,
			`{"m":[{"content":"q","role":"user"},{"content":"<d>","role":"system"}]}`,
			`{"m":[{"role":"user","content":"q"},{"role":"system","content":"<d>"}]}`,
		},
		"dropped element": {
			`{"m":[{"role":"user","content":""},{"role":"user","content":"x"}]}`,
			`{"m":[{"content":"x","role":"user"}]}`,
			`{"m":[{"role":"user","content":"x"}]}`,
		},
		"moved element": {
			`[{"b":1,"a":2},{"d":3,"c":4}]`,
			`[{"c":4,"d":3},{"a":2,"b":1}]`,
			`[{"d":3,"c":4},{"b":1,"a":2}]`,
		},
		"whitespace stays around a changed value": {
			"{\n  \"model\" : \"a\" ,\n  \"list\": [ 1,  2 ],\n  \"x\": 1\n}\n",
			`{"list":[1,3],"model":"b","x":1}`,
			"{\n  \"model\" : \"b\",\n  \"list\": [ 1,  3 ],\n  \"x\": 1\n}",
		},
		"first member dropped":  {`{ "a":1, "b":2 }`, `{"b":2}`, `{ "b":2 }`},
		"last element dropped":  {`[ 1, 2 ]`, `[1]`, `[ 1 ]`},
		"everything dropped":    {`{"a":[1]}`, `{"a":[]}`, `{"a":[]}`},
		"added to empty object": {`{}`, `{"m":1}`, `{"m":1}`},
		"changed type":          {`{"tool_choice":{"type":"auto"},"k":1}`, `{"k":1,"tool_choice":"auto"}`, `{"tool_choice":"auto","k":1}`},
		"not JSON":              {`not json`, `{"a":1}`, `{"a":1}`},
	} {
		t.Run(name, func(t *testing.T) {
			got := KeepOriginal([]byte(tc.original), []byte(tc.rewritten))
			if string(got) != tc.want {
				t.Fatalf("got  %s\nwant %s", got, tc.want)
			}
			var a, b any
			if json.Unmarshal(got, &a) != nil || json.Unmarshal([]byte(tc.rewritten), &b) != nil || !reflect.DeepEqual(a, b) {
				t.Fatalf("meaning differs from the rewrite: %s", got)
			}
		})
	}
}

// Whatever route a body takes through PrepareRequest, only the model name and
// the fields a rule changed may differ from what the client sent.
func TestPrepareRequestKeepsClientBytes(t *testing.T) {
	const body = `{"stream":false, "model":"MODEL", "temperature":1.0, "seed":9007199254740993,` +
		` "messages":[{"role":"user","content":"a <b> & c \u4e2d"}],` +
		` "tools":[{"type":"function","function":{"name":"f","parameters":{"properties":{"zeta":{},"alpha":{}}}}}]}`
	sent := []byte(strings.Replace(body, "MODEL", "route", 1))
	want := strings.Replace(body, "MODEL", "up-model", 1)
	for name, rules := range map[string]*types.AdapterRules{
		"no rules":                 nil,
		"rules that do not apply":  {MaxTokensCeiling: 65536, ReasoningFields: []string{"reasoning"}},
		"headers only":             {ExtraHeaders: map[string]string{"X-Title": "t"}},
		"message rules, no effect": {SystemFirstOnly: true, MergeSystem: true, StripEmpty: true, DenyDeveloperRole: true},
	} {
		t.Run(name, func(t *testing.T) {
			got, _, _, err := NewDefaultEngine().PrepareRequest("/v1/chat/completions", sent, &types.ProviderConfig{AdapterRules: rules}, "up-model", false)
			if err != nil || string(got) != want {
				t.Fatalf("err %v\ngot  %s\nwant %s", err, got, want)
			}
		})
	}
}

func TestPrepareRequestSpliceEdges(t *testing.T) {
	prepare := func(body, target string) (string, error) {
		got, _, _, err := NewDefaultEngine().PrepareRequest("/v1/chat/completions", []byte(body), &types.ProviderConfig{}, target, false)
		return string(got), err
	}
	// A repeated member must not let the second name reach the upstream.
	got, err := prepare(`{"model":"a","model":"b"}`, "up")
	if err != nil || got != `{"model":"up"}` {
		t.Fatalf("duplicate model: %s %v", got, err)
	}
	// Names are written as JSON strings.
	got, err = prepare(`{"model":"a"}`, `q"uote\`)
	if err != nil || !json.Valid([]byte(got)) || !strings.Contains(got, `q\"uote\\`) {
		t.Fatalf("quoted name: %s %v", got, err)
	}
	// An escaped name is read as its value, and left alone when it is already right.
	if got, _ = prepare(`{"model":"Qwen\/Qwen3","n":1}`, "Qwen/Qwen3"); got != `{"model":"Qwen\/Qwen3","n":1}` {
		t.Fatalf("escaped name: %s", got)
	}
	// A broken body is still rejected here instead of reaching an upstream.
	if _, err = prepare(`{"model":"a",`, "up"); err == nil {
		t.Fatal("invalid JSON went through")
	}
	// Without a model member one is added, as before.
	if got, _ = prepare(`{}`, "up"); got != `{"model":"up"}` {
		t.Fatalf("empty object: %s", got)
	}
}

func TestVendorResponseRewriteKeepsOtherBytes(t *testing.T) {
	provider := &types.ProviderConfig{AdapterRules: &types.AdapterRules{ReasoningFields: []string{"reasoning"}}}
	untouched := `{"z":1,"big":12345678901234567890,"choices":[{"message":{"role":"assistant","content":"<x> & y"}}]}`
	got, err := NewDefaultEngine().TransformNonStreamResponse("/v1/chat/completions", []byte(untouched), provider, "m")
	if err != nil || string(got) != untouched {
		t.Fatalf("untouched reply: %s %v", got, err)
	}
	renamed := `{"z":1,"big":12345678901234567890,"choices":[{"message":{"role":"assistant","reasoning":"why","content":"<x>"}}]}`
	got, err = NewDefaultEngine().TransformNonStreamResponse("/v1/chat/completions", []byte(renamed), provider, "m")
	want := `{"z":1,"big":12345678901234567890,"choices":[{"message":{"role":"assistant","reasoning":"why","content":"<x>","reasoning_content":"why"}}]}`
	if err != nil || string(got) != want {
		t.Fatalf("added field: %s %v", got, err)
	}
}

// Whatever the two bodies are, the result means exactly what the rewrite meant.
func FuzzKeepOriginal(f *testing.F) {
	f.Add(`{"a":[{"b":1},{"c":2}],"d":"<x>","a":3}`, `{"a":[{"c":2}],"e":null}`)
	f.Add(`[1,[2,{"x":{}}], "s"]`, `[[2,{"x":{"y":[]}}],1]`)
	f.Add(` { "model" : "a" , "n" : 1e3 } `, `{"model":"b","n":1000}`)
	f.Fuzz(func(t *testing.T, original, rewritten string) {
		got := KeepOriginal([]byte(original), []byte(rewritten))
		var want, have any
		if json.Unmarshal([]byte(rewritten), &want) != nil {
			return
		}
		if err := json.Unmarshal(got, &have); err != nil {
			t.Fatalf("invalid JSON %q: %v", got, err)
		}
		if !reflect.DeepEqual(want, have) {
			t.Fatalf("meaning changed: %q want %q", got, rewritten)
		}
	})
}
