package scheduler

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestClientRequestReachesUpstreamAsSent(t *testing.T) {
	const reply = `{"z":1,"big":12345678901234567890,"choices":[{"message":{"content":"<ok> & done"}}]}`
	const sent = `{"model":"m", "seed":9007199254740993, "zeta":{"b":1,"a":2}, "messages":[{"role":"user","content":"<x>"}]}`
	var got *http.Request
	var body string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		got, body = r.Clone(context.Background()), string(data)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, reply)
	}))
	defer upstream.Close()

	for _, hideName := range []bool{false, true} {
		cfg := orderedKeyPool(upstream.URL+"/v1", 1)
		cfg.Providers["p"].HideClientName = hideName
		for _, c := range cfg.AgentModels["m"].Candidates {
			c.TargetModel = "up-model"
		}
		sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions?beta=true&key=ck_secret&Token=t&x=a%20b", nil)
		for name, value := range map[string]string{
			"OpenAI-Beta": "assistants=v2", "X-Request-Id": "req-1", "X-App": "cli", "X-Stainless-Lang": "js",
			"Authorization": "Bearer ck_secret", "Cookie": "session=1", "X-Api-Key": "ck_secret",
			"OpenAI-Organization": "org-mine", "X-Forwarded-For": "203.0.113.9",
		} {
			req.Header.Set(name, value)
		}
		rec := httptest.NewRecorder()
		if err := sched.Dispatch(req.Context(), "/v1/chat/completions", []byte(sent), "m", false, rec, req); err != nil {
			t.Fatal(err)
		}
		if want := strings.Replace(sent, `"model":"m"`, `"model":"up-model"`, 1); body != want {
			t.Fatalf("body\ngot  %s\nwant %s", body, want)
		}
		if rec.Body.String() != reply {
			t.Fatalf("reply changed: %s", rec.Body.String())
		}
		if got.URL.RawQuery != "beta=true&x=a%20b" {
			t.Fatalf("query = %q", got.URL.RawQuery)
		}
		if got.Header.Get("OpenAI-Beta") != "assistants=v2" || got.Header.Get("X-Request-Id") != "req-1" {
			t.Fatalf("API headers lost: %v", got.Header)
		}
		if (got.Header.Get("X-App") == "") != hideName || (got.Header.Get("X-Stainless-Lang") == "") != hideName {
			t.Fatalf("hide_client_name=%v, headers %v", hideName, got.Header)
		}
		for _, name := range []string{"Cookie", "X-Api-Key", "OpenAI-Organization", "X-Forwarded-For"} {
			if got.Header.Get(name) != "" {
				t.Fatalf("%s reached the upstream", name)
			}
		}
		if auth := got.Header.Get("Authorization"); strings.Contains(auth, "ck_secret") {
			t.Fatal("the client key reached the upstream")
		}
	}
}

func TestForwardedQueryKeepsConfiguredParameters(t *testing.T) {
	if got := forwardedQuery("api-version=1", "api-version=2&beta=true&api_key=s&%6Bey=s&&bad%=1"); got != "api-version=1&beta=true" {
		t.Fatalf("query = %q", got)
	}
}

func TestGatewayMillis(t *testing.T) {
	earlier := []types.Try{{Millis: 300}, {Millis: 200}}
	if got := gatewayMillis(2000, 100, 1390, earlier); got != 10 {
		t.Fatalf("own = %d", got)
	}
	if got := gatewayMillis(10, 0, 20, nil); got != 0 {
		t.Fatalf("own went negative: %d", got)
	}
}

// The upstream pauses after its headers, which is where a model thinks. None of
// that pause is time the gateway spent, streamed or not.
func TestOwnTimeExcludesTheUpstreamWait(t *testing.T) {
	const pause = 300 * time.Millisecond
	for _, stream := range []bool{false, true} {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if stream {
				w.Header().Set("Content-Type", "text/event-stream")
			}
			w.(http.Flusher).Flush()
			time.Sleep(pause)
			if stream {
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
				return
			}
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
		}))
		cfg := orderedKeyPool(upstream.URL, 1)
		sink := newReportTestSink(t, cfg)
		sched := NewScheduler(&mockConfigSource{config: cfg}, sink, true)
		body := []byte(fmt.Sprintf(`{"model":"m","stream":%v,"messages":[{"role":"user","content":"q"}]}`, stream))
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
		if err := sched.Dispatch(req.Context(), req.URL.Path, body, "m", stream, httptest.NewRecorder(), req); err != nil {
			t.Fatal(err)
		}
		upstream.Close()
		trace := sink.RecentTraces(false)[0]
		if trace.TotalMillis < pause.Milliseconds() || trace.OwnMillis >= pause.Milliseconds()/2 {
			t.Fatalf("stream=%v: total %d ms, own %d ms", stream, trace.TotalMillis, trace.OwnMillis)
		}
	}
}
