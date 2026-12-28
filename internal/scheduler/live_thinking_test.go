package scheduler

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/adapters"
	"github.com/khc8655/llmproxy2/internal/types"
)

func TestLiveStreamReleasesOnThinking(t *testing.T) {
	chat := func(delta string) string { return `data: {"choices":[{"delta":` + delta + `}]}` + "\n\n" }
	for name, tc := range map[string]struct {
		body     string
		released bool
	}{
		"reasoning_content":   {chat(`{"reasoning_content":"step"}`), true},
		"reasoning":           {chat(`{"reasoning":"step"}`), true},
		"reasoning_details":   {chat(`{"reasoning_details":[{"type":"reasoning.text","text":"step"}]}`), true},
		"thinking parts":      {chat(`{"content":[{"type":"thinking","thinking":"step"}]}`), true},
		"thought tag":         {chat(`{"content":"<thought>step"}`), true},
		"Gemini thought":      {chat(`{"content":"step","extra_content":{"google":{"thought":true}}}`), true},
		"Anthropic":           {`data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"step"}}` + "\n\n", true},
		"Responses summary":   {`data: {"type":"response.reasoning_summary_text.delta","delta":"step"}` + "\n\n", true},
		"Responses reasoning": {`data: {"type":"response.reasoning_text.delta","delta":"step"}` + "\n\n", true},
		"role only":           {chat(`{"role":"assistant"}`), false},
		"empty reasoning":     {chat(`{"reasoning_content":"","reasoning_details":[]}`), false},
		"half a tag":          {chat(`{"content":"<thou"}`), false},
		"empty block":         {`data: {"type":"content_block_start","content_block":{"type":"thinking","thinking":""}}` + "\n\n", false},
		"redacted block":      {`data: {"type":"content_block_start","content_block":{"type":"redacted_thinking","data":"opaque"}}` + "\n\n", false},
		"signature":           {`data: {"type":"content_block_delta","delta":{"type":"signature_delta","signature":"sig"}}` + "\n\n", false},
	} {
		t.Run(name, func(t *testing.T) {
			peek := func(live bool) error {
				_, err := peekFirstChunk(context.Background(), strings.NewReader(tc.body+"data: [DONE]\n\n"),
					streamPeekOptions{thoughtMarker: "thought", liveThinking: live})
				return err
			}
			if err := peek(true); tc.released != (err == nil) {
				t.Fatalf("live client: %v", err)
			}
			// Nobody is reading along: thinking alone is still no answer.
			if err := peek(false); !errors.Is(err, ErrEmptyStream) {
				t.Fatalf("aggregating caller: %v", err)
			}
		})
	}
}

// The upstream holds the answer back until the client has read the thinking, so
// this only finishes if the thinking went out on its own.
func TestThinkingReachesTheClientBeforeTheAnswer(t *testing.T) {
	read := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"first step\"}}]}\n\n")
		w.(http.Flusher).Flush()
		select {
		case <-read:
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"answer\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
		case <-time.After(5 * time.Second):
		}
	}))
	defer upstream.Close()

	cfg := orderedKeyPool(upstream.URL, 2)
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	done := make(chan error, 1)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := []byte(`{"model":"m","stream":true,"messages":[{"role":"user","content":"test"}]}`)
		done <- sched.Dispatch(r.Context(), r.URL.Path, body, "m", true, w, r)
	}))
	defer gateway.Close()

	resp, err := http.Post(gateway.URL+"/v1/chat/completions", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var got strings.Builder
	buf := make([]byte, 4096)
	for !strings.Contains(got.String(), "first step") {
		n, err := resp.Body.Read(buf)
		got.Write(buf[:n])
		if err != nil {
			t.Fatalf("stream ended before the thinking arrived: %v %q", err, got.String())
		}
	}
	close(read)
	rest, err := io.ReadAll(resp.Body)
	if err != nil || !strings.Contains(string(rest), "answer") {
		t.Fatalf("answer = %q, %v", rest, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// After release on thinking, the answer is recognised in each dialect, so a
// normal reply is never counted against its source.
func TestAnswerAfterThinkingCompletes(t *testing.T) {
	for name, body := range map[string]string{
		"Chat tool call": `data: {"choices":[{"delta":{"reasoning_content":"step"}}]}` + "\n\n" +
			`data: {"choices":[{"delta":{"tool_calls":[{"id":"call-1"}]},"finish_reason":"tool_calls"}]}` + "\n\n",
		"Anthropic": `data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"step"}}` + "\n\n" +
			`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}` + "\n\n" +
			`data: {"type":"message_stop"}` + "\n\n",
		"type only in the event line": "event: content_block_delta\n" + `data: {"delta":{"type":"thinking_delta","thinking":"step"}}` + "\n\n" +
			"event: content_block_delta\n" + `data: {"delta":{"type":"text_delta","text":"answer"}}` + "\n\n" +
			"event: message_stop\ndata: {}\n\n",
		"Responses": `data: {"type":"response.reasoning_summary_text.delta","delta":"step"}` + "\n\n" +
			`data: {"type":"response.output_text.delta","delta":"answer"}` + "\n\n" +
			`data: {"type":"response.completed","response":{}}` + "\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			completion := streamCompletion{answer: &streamOpening{}}
			_, err := io.WriteString(&completion, body+"data: [DONE]\n\n")
			if err := completion.result(err); err != nil || completion.unanswered() {
				t.Fatalf("result %v, unanswered %v", err, completion.unanswered())
			}
		})
	}
}

func TestAggregatedThinkingOnlyReplyStillSwitches(t *testing.T) {
	var hits int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		hits++
		if r.Header.Get("Authorization") == "Bearer synthetic-01" {
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"only thinking\"}}]}\n\ndata: [DONE]\n\n")
			return
		}
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"backup answer\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 2)
	cfg.Providers["p"].AdapterRules = &types.AdapterRules{StreamOnly: true}
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	rec := httptest.NewRecorder()
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"test"}]}`)
	if err := sched.Dispatch(context.Background(), "/v1/chat/completions", body, "m", false, rec,
		httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)); err != nil {
		t.Fatal(err)
	}
	if hits != 2 || !strings.Contains(rec.Body.String(), "backup answer") {
		t.Fatalf("hits = %d, body %s", hits, rec.Body.String())
	}
}

func TestSynthesizedStreamKeepsThinking(t *testing.T) {
	out := string(adapters.SynthesizeSSEFromJSON([]byte(`{"choices":[{"message":{"reasoning_content":"why","content":"what"},"finish_reason":"stop"}]}`)))
	why, what := strings.Index(out, `"reasoning_content":"why"`), strings.Index(out, `"content":"what"`)
	if why < 0 || what < 0 || why > what {
		t.Fatalf("thinking must precede the answer: %s", out)
	}
}
