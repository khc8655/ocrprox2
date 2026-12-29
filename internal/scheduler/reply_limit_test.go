package scheduler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/khc8655/llmproxy2/internal/adapters"
	"github.com/khc8655/llmproxy2/internal/types"
)

// A reply over the limit is refused: never cut short and passed off as whole,
// never fetched again from another source, and no reason to rest the key.
func TestOversizeReplyFailsWithoutRetry(t *testing.T) {
	old := maxReplyBytes
	maxReplyBytes = 1000
	defer func() { maxReplyBytes = old }()

	var hits atomic.Int32
	size := 2000
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"`+strings.Repeat("x", size-len(`{"choices":[{"message":{"content":""}}]}`))+`"}}]}`)
	}))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 2)
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	send := func(endpoint bool) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
		body := []byte(`{"model":"m","messages":[{"role":"user","content":"q"}]}`)
		if endpoint {
			_ = sched.ExecuteEndpoint(req.Context(), EndpointRequestSpec{Endpoint: "/v1/embeddings", Category: "embedding", ReqModel: "m", RawBody: body,
				BuildRequest: func(c *CandidateKey, b []byte) (string, []byte, map[string]string, error) {
					return upstream.URL, b, nil, nil
				}}, rec, req)
		} else {
			_ = sched.Dispatch(req.Context(), req.URL.Path, body, "m", false, rec, req)
		}
		return rec
	}
	for _, endpoint := range []bool{false, true} {
		hits.Store(0)
		size = 2000
		rec := send(endpoint)
		if rec.Code != http.StatusBadGateway || !json.Valid(rec.Body.Bytes()) || !strings.Contains(rec.Body.String(), "longer than the gateway holds") {
			t.Fatalf("endpoint=%v: %d %s", endpoint, rec.Code, rec.Body.String())
		}
		if hits.Load() != 1 {
			t.Fatalf("endpoint=%v: upstream asked %d times", endpoint, hits.Load())
		}
		// The same key serves the next request, and a reply at the limit passes whole.
		size = 1000
		if rec = send(endpoint); rec.Code != http.StatusOK || rec.Body.Len() != 1000 {
			t.Fatalf("endpoint=%v after refusal: %d, %d bytes", endpoint, rec.Code, rec.Body.Len())
		}
	}
}

func TestOversizeJoinedStreamFailsWithoutRetry(t *testing.T) {
	old := adapters.MaxAggregateBytes
	adapters.MaxAggregateBytes = 100
	defer func() { adapters.MaxAggregateBytes = old }()
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		for range 20 {
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"0123456789\"}}]}\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer upstream.Close()
	cfg := orderedKeyPool(upstream.URL, 2)
	cfg.Providers["p"].AdapterRules = &types.AdapterRules{StreamOnly: true}
	sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	err := sched.Dispatch(req.Context(), req.URL.Path, []byte(`{"model":"m","messages":[]}`), "m", false, rec, req)
	if !errors.Is(err, adapters.ErrReplyTooLarge) || rec.Code != http.StatusBadGateway || hits.Load() != 1 {
		t.Fatalf("err %v, status %d, upstream asked %d times: %s", err, rec.Code, hits.Load(), rec.Body.String())
	}
}
