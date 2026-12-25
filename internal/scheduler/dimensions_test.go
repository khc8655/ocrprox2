package scheduler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// A route's fixed vector length reaches the upstream whatever the client sent.
func TestRouteDimensionsOverrideTheClient(t *testing.T) {
	var got map[string]any
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		got = nil
		_ = json.Unmarshal(raw, &got)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"embedding":[0]}]}`))
	}))
	defer up.Close()

	for _, tc := range []struct {
		fixed int
		body  string
		want  any
	}{
		{2048, `{"model":"embedding","input":"x"}`, float64(2048)},
		{2048, `{"model":"embedding","input":"x","dimensions":512}`, float64(2048)},
		{0, `{"model":"embedding","input":"x","dimensions":512}`, float64(512)},
		{0, `{"model":"embedding","input":"x"}`, nil},
	} {
		cfg := alikeConfig(up.URL, "embedding", false)
		cfg.AgentModels["embedding"].Dimensions = tc.fixed
		sched := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/embeddings", nil)
		err := sched.ExecuteEndpoint(context.Background(), EndpointRequestSpec{Endpoint: "/v1/embeddings", Category: "embedding",
			ReqModel: "embedding", RawBody: []byte(tc.body)}, rec, req)
		if err != nil || rec.Code != http.StatusOK {
			t.Fatalf("fixed=%d body=%s: %d %v", tc.fixed, tc.body, rec.Code, err)
		}
		if got["dimensions"] != tc.want || got["input"] != "x" {
			t.Fatalf("fixed=%d body=%s: upstream got %v", tc.fixed, tc.body, got)
		}
	}
}
