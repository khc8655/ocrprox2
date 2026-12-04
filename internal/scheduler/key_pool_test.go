package scheduler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestOrderedKeyPoolExhaustionReturns429WithoutRedial(t *testing.T) {
	const size = 10
	hits := make(chan string, 2*size)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		hits <- key
		if key == "synthetic-02" {
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"error":{"message":"out of credit"}}`))
			return
		}
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"message":"rate limit reached"}}`))
	}))
	defer upstream.Close()

	cfg := orderedKeyPool(upstream.URL, size)
	cfg.Settings.CooldownAuthErrorSec = 120
	// Overlapping bindings can come from an older route or an import.
	cfg.AgentModels["m"].Candidates = append(cfg.AgentModels["m"].Candidates,
		&types.RouteCandidate{Provider: "p", KeyLabel: "k-01", Enabled: true})
	scheduler := NewScheduler(&mockConfigSource{config: cfg}, nil, true)

	for i := 0; i < 2; i++ {
		body := `{"model":"m","messages":[{"role":"user","content":"test"}]}`
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
		response := httptest.NewRecorder()
		_ = scheduler.Dispatch(req.Context(), req.URL.Path, []byte(body), "m", false, response, req)
		retryAfter, _ := strconv.Atoi(response.Header().Get("Retry-After"))
		if response.Code != http.StatusTooManyRequests || retryAfter < 59 ||
			!strings.Contains(response.Body.String(), "rate_limit_error") {
			t.Fatalf("attempt %d: status %d, retry-after %d, body %s", i, response.Code, retryAfter, response.Body.String())
		}
	}

	close(hits)
	got := make([]string, 0, size)
	for key := range hits {
		got = append(got, key)
	}
	want := make([]string, size)
	for i := range want {
		want[i] = fmt.Sprintf("synthetic-%02d", i+1)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("keys used %v; want one ordered traversal %v", got, want)
	}
}

func TestKeyTimeoutMovesToAnotherKeyOnSameProvider(t *testing.T) {
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprintf("stream=%v", stream), func(t *testing.T) {
			hits := make(chan string, 2)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
				hits <- key
				if stream {
					w.Header().Set("Content-Type", "text/event-stream")
				} else {
					w.Header().Set("Content-Type", "application/json")
				}
				if key == "synthetic-01" {
					w.WriteHeader(http.StatusOK)
					w.(http.Flusher).Flush()
					<-r.Context().Done()
					return
				}
				if stream {
					_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"second-key\"}}]}\n\ndata: [DONE]\n\n"))
				} else {
					_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"second-key"}}]}`))
				}
			}))
			defer upstream.Close()

			cfg := orderedKeyPool(upstream.URL, 2)
			cfg.AgentModels["m"].RoutingOptions.FirstByteTimeoutSec = 1
			scheduler := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			scheduler.keepaliveInterval = 20 * time.Millisecond
			body := fmt.Sprintf(`{"model":"m","stream":%v,"messages":[{"role":"user","content":"test"}]}`, stream)
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
			ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
			defer cancel()
			response := httptest.NewRecorder()
			err := scheduler.Dispatch(ctx, req.URL.Path, []byte(body), "m", stream, response, req)
			if err != nil || response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "second-key") {
				t.Fatalf("status %d, body %s, err %v", response.Code, response.Body.String(), err)
			}
			if got := []string{<-hits, <-hits}; !slices.Equal(got, []string{"synthetic-01", "synthetic-02"}) {
				t.Fatalf("keys used %v", got)
			}
		})
	}
}

func orderedKeyPool(base string, count int) *types.ProxyConfig {
	p := &types.ProviderConfig{ID: "p", Enabled: true, BaseURL: base, APIType: "openai-completions"}
	var candidates []*types.RouteCandidate
	for i := 1; i <= count; i++ {
		label := fmt.Sprintf("k-%02d", i)
		p.APIKeys = append(p.APIKeys, &types.KeyEntry{
			ID: label, Label: label, Key: fmt.Sprintf("synthetic-%02d", i), Enabled: true,
		})
		candidates = append(candidates, &types.RouteCandidate{Provider: p.ID, KeyLabel: label, Enabled: true})
	}
	return &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{"p": p},
		AgentModels: map[string]*types.AgentModelRoute{
			"m": {
				Enabled: true, RoutingStrategy: "ordered", RoutingOptions: &types.RouteOptions{Affinity: "off"},
				Candidates: candidates,
			},
		},
	}
}

func TestGoogleCompatibilityThroughGateway(t *testing.T) {
	for _, tc := range []struct {
		preset, apiType, path, wireModel string
	}{
		{"google", "google_openai", "/v1beta/openai", "gemini-3.8-flash"},
		{"vertex", "vertex_openai", "/v1beta1/projects/test-project/locations/global/endpoints/openapi", "google/gemini-3.8-flash"},
	} {
		t.Run(tc.preset, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != tc.path+"/chat/completions" || r.Header.Get("Authorization") != "Bearer synthetic-01" {
					t.Error("expected the configured compatible path and bearer authentication")
				}
				var payload struct {
					Model string `json:"model"`
					Extra struct {
						Google struct {
							Thinking struct {
								Level string `json:"thinking_level"`
							} `json:"thinking_config"`
						} `json:"google"`
					} `json:"extra_body"`
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil ||
					payload.Model != tc.wireModel || payload.Extra.Google.Thinking.Level != "LOW" {
					t.Errorf("expected configured model %s and a translated thinking level; got %+v", tc.wireModel, payload)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok"}}]}`))
			}))
			defer upstream.Close()
			cfg := orderedKeyPool(upstream.URL+tc.path, 1)
			cfg.Providers["p"].PresetID, cfg.Providers["p"].APIType = tc.preset, tc.apiType
			cfg.AgentModels["m"].Candidates[0].TargetModel = "gemini-3.8-flash"
			scheduler := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
			body := `{"model":"m","reasoning_effort":"low","messages":[{"role":"user","content":"test"}]}`
			req := httptest.NewRequest(http.MethodPost, "/api/v1/chat/completions", strings.NewReader(body))
			response := httptest.NewRecorder()
			if err := scheduler.Dispatch(req.Context(), req.URL.Path, []byte(body), "m", false, response, req); err != nil || response.Code != http.StatusOK {
				t.Fatalf("compatibility relay failed: %d %s (%v)", response.Code, response.Body.String(), err)
			}
		})
	}
}

type vertexRelayTransport func(*http.Request) (*http.Response, error)

func (f vertexRelayTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestVertexExpressChatFallsBackOn429(t *testing.T) {
	cfg := orderedKeyPool("https://aiplatform.googleapis.com/v1", 2)
	cfg.Providers["p"].PresetID = "vertex"
	route := cfg.AgentModels["m"]
	route.NoReasoning = true
	for _, cand := range route.Candidates {
		cand.TargetModel = "gemini-2.5-flash"
	}
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	var keys []string
	s.clients[inferenceHeaderTimeoutSec] = &http.Client{Transport: vertexRelayTransport(func(r *http.Request) (*http.Response, error) {
		key := r.Header.Get("x-goog-api-key")
		keys = append(keys, key)
		if r.URL.Path != "/v1/publishers/google/models/gemini-2.5-flash:generateContent" || r.Header.Get("Authorization") != "" {
			t.Error("request did not use the Vertex Express path and auth")
		}
		var payload struct {
			Config struct {
				Thinking struct {
					Budget *int `json:"thinkingBudget"`
				} `json:"thinkingConfig"`
			} `json:"generationConfig"`
		}
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Config.Thinking.Budget == nil || *payload.Config.Thinking.Budget != 0 {
			t.Error("route did not turn off Gemini Flash thinking")
		}
		reply := httptest.NewRecorder()
		if key == "synthetic-01" {
			reply.WriteHeader(http.StatusTooManyRequests)
			_, _ = reply.WriteString(`{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}`)
		} else {
			_, _ = reply.WriteString(`{"candidates":[{"content":{"parts":[{"text":"实际正文"}]},"finishReason":"STOP"}]}`)
		}
		return reply.Result(), nil
	})}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/chat/completions", nil)
	response := httptest.NewRecorder()
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"你好"}],"reasoning_effort":"high"}`)
	if err := s.Dispatch(req.Context(), req.URL.Path, body, "m", false, response, req); err != nil || response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "实际正文") {
		t.Fatalf("Vertex fallback did not return text: %d %s (%v)", response.Code, response.Body.String(), err)
	}
	if strings.Join(keys, ",") != "synthetic-01,synthetic-02" {
		t.Fatalf("unexpected fallback order: %v", keys)
	}
}
