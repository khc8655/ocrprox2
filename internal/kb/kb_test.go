package kb

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/scheduler"
	"github.com/khc8655/llmproxy2/internal/types"
)

type mockKBSource struct {
	config *types.ProxyConfig
}

func (m *mockKBSource) Current(ctx context.Context, forceRefresh bool) (*types.RuntimeSnapshot, error) {
	return &types.RuntimeSnapshot{Config: m.config}, nil
}

func (m *mockKBSource) HealthState() (status string, state string, leaseValid bool, configVer int64) {
	return "healthy", "ready", true, 1
}

type mockObsSink struct {
	mu     sync.Mutex
	traces []types.RequestTrace
}

func (m *mockObsSink) RecordRequest(trace types.RequestTrace) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.traces = append(m.traces, trace)
}

func (m *mockObsSink) RecentTraces(onlyFailedOrRetried bool) []types.RequestTrace {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]types.RequestTrace(nil), m.traces...)
}

func (m *mockObsSink) QueryUsage(period string, tzName string) (map[string]any, error) {
	return map[string]any{"ok": true}, nil
}

func TestPipeline_OCR_PreReadSemaphore(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"ok"}`))
	}))
	defer ts.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"prov-native": {
				ID: "prov-native", BaseURL: ts.URL, Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k1", Label: "k1", Key: "key-1", Enabled: true}},
			},
		},
		KBModels: map[string][]*types.KBCandidate{
			"ocr": {{Provider: "prov-native", Model: "ocr", KeyLabel: "k1", Enabled: true}},
		},
	}
	// One OCR slot: a second request must queue, not fail.
	pipe := NewPipeline(&mockKBSource{config: cfg}, 1, 10, true)

	rel, ok := pipe.ocrLimiter.tryAcquire()
	if !ok {
		t.Fatalf("expected initial OCR slot acquisition to succeed")
	}

	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/v1/ocr", strings.NewReader(`{"image":"raw-img-payload"}`))
		req.Header.Set("Content-Type", "application/json")
		pipe.HandleOCR(rec, req)
		done <- rec
	}()

	select {
	case rec := <-done:
		t.Fatalf("expected the OCR request to wait for a slot, got %d: %s", rec.Code, rec.Body.String())
	case <-time.After(150 * time.Millisecond):
	}

	rel()

	select {
	case rec := <-done:
		if rec.Code == http.StatusTooManyRequests {
			t.Fatalf("queued OCR request was rejected with 429 instead of being served")
		}
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 after the slot freed, got %d: %s", rec.Code, rec.Body.String())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("queued OCR request did not resume after the slot was released")
	}
}

func TestPipeline_OCR_QueueWaitTimeoutStill429(t *testing.T) {
	prev := ocrQueueWait
	ocrQueueWait = 80 * time.Millisecond
	defer func() { ocrQueueWait = prev }()

	pipe := NewPipeline(&mockKBSource{}, 1, 10, true)
	rel, ok := pipe.ocrLimiter.tryAcquire()
	if !ok {
		t.Fatalf("expected initial OCR slot acquisition to succeed")
	}
	defer rel()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/v1/ocr", strings.NewReader(`{"image":"raw-img-payload"}`))
	req.Header.Set("Content-Type", "application/json")
	pipe.HandleOCR(rec, req)

	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after the queue wait elapsed, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestPipeline_BodyTooLarge(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer ts.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"p1": {ID: "p1", BaseURL: ts.URL, Enabled: true, APIKeys: []*types.KeyEntry{{Key: "k", Enabled: true}}},
		},
		KBModels: map[string][]*types.KBCandidate{
			"embedding": {{Provider: "p1", Enabled: true}},
		},
	}

	pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)

	// Create body exceeding 20MB (20MB + 10 bytes)
	hugeBody := strings.Repeat("A", MaxBodyBytes+10)
	req := httptest.NewRequest("POST", "/v1/embeddings", strings.NewReader(hugeBody))
	rec := httptest.NewRecorder()

	pipe.HandleEmbeddings(rec, req)

	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 Request Entity Too Large, got %d", rec.Code)
	}
}

func TestPipeline_FailoverAndObservability(t *testing.T) {
	// Candidate 1 fails with 502
	ts1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":"upstream down"}`))
	}))
	defer ts1.Close()

	// Candidate 2 succeeds with 200
	ts2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"result":"ok from candidate 2"}`))
	}))
	defer ts2.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"p1": {
				ID:      "p1",
				BaseURL: ts1.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k1", Label: "k1", Key: "key-1", Enabled: true}},
			},
			"p2": {
				ID:      "p2",
				BaseURL: ts2.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k2", Label: "k2", Key: "key-2", Enabled: true}},
			},
		},
		KBModels: map[string][]*types.KBCandidate{
			"chat": {
				{Provider: "p1", Model: "cand1-model", KeyLabel: "k1", Enabled: true},
				{Provider: "p2", Model: "cand2-model", KeyLabel: "k2", Enabled: true},
			},
		},
	}

	obs := &mockObsSink{}
	pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)
	pipe.SetObservabilitySink(obs)

	body := []byte(`{"model":"chat","messages":[{"role":"user","content":"hello"}]}`)
	req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(string(body)))
	rec := httptest.NewRecorder()

	pipe.HandleChat(rec, req, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK after failover, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "ok from candidate 2") {
		t.Errorf("expected response from candidate 2, got %s", rec.Body.String())
	}

	// Verify ObservabilitySink trace
	traces := obs.RecentTraces(false)
	if len(traces) != 1 {
		t.Fatalf("expected 1 recorded trace, got %d", len(traces))
	}

	tr := traces[0]
	if tr.Mode != "kb" || tr.ReqModel != "chat" {
		t.Errorf("unexpected trace mode/req_model: %s / %s", tr.Mode, tr.ReqModel)
	}
	if tr.WinnerProvider != "p2" || tr.WinnerKey != "k2" {
		t.Errorf("unexpected winner: provider=%s key=%s", tr.WinnerProvider, tr.WinnerKey)
	}
	if len(tr.Tries) != 2 {
		t.Fatalf("expected 2 tries in trace, got %d", len(tr.Tries))
	}
	if tr.Tries[0].Status != http.StatusBadGateway || tr.Tries[0].Provider != "p1" {
		t.Errorf("unexpected try 0: %+v", tr.Tries[0])
	}
	if tr.Tries[1].Status != http.StatusOK || tr.Tries[1].Provider != "p2" {
		t.Errorf("unexpected try 1: %+v", tr.Tries[1])
	}
}

// ============================================================================
// New Tests for Task D1: OCR Vision Alignment, MIME Detection, Failover, Gating
// ============================================================================

func TestDetectImageMIME_MagicBytes(t *testing.T) {
	tests := []struct {
		name         string
		data         []byte
		explicitMime string
		b64Prefix    string
		expected     string
	}{
		{
			name:     "PNG magic bytes (\\x89PNG\\r\\n\\x1a\\n)",
			data:     []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d},
			expected: "image/png",
		},
		{
			name:     "JPEG magic bytes (\\xff\\xd8\\xff\\xe0)",
			data:     []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01},
			expected: "image/jpeg",
		},
		{
			name:     "WebP magic bytes (RIFF....WEBP)",
			data:     []byte{'R', 'I', 'F', 'F', 0x24, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8'},
			expected: "image/webp",
		},
		{
			name:     "GIF87a magic bytes",
			data:     []byte{'G', 'I', 'F', '8', '7', 'a', 0x01, 0x00, 0x01, 0x00},
			expected: "image/gif",
		},
		{
			name:     "GIF89a magic bytes",
			data:     []byte{'G', 'I', 'F', '8', '9', 'a', 0x01, 0x00, 0x01, 0x00},
			expected: "image/gif",
		},
		{
			name:     "BMP magic bytes (BM)",
			data:     []byte{'B', 'M', 0x3a, 0x00, 0x00, 0x00},
			expected: "image/bmp",
		},
		{
			name:     "TIFF magic bytes (II*\\x00)",
			data:     []byte{0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00},
			expected: "image/tiff",
		},
		{
			name:         "Explicit MIME override",
			data:         []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a},
			explicitMime: "image/webp",
			expected:     "image/webp",
		},
		{
			name:      "Data URI prefix in base64",
			b64Prefix: "data:image/jpeg;base64,",
			data:      []byte{0x01, 0x02, 0x03},
			expected:  "image/jpeg",
		},
		{
			name:     "Fallback to image/png on arbitrary unknown bytes",
			data:     []byte("hello world this is not an image"),
			expected: "image/png",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			b64 := base64.StdEncoding.EncodeToString(tc.data)
			if tc.b64Prefix != "" {
				b64 = tc.b64Prefix + b64
			}
			detected := DetectImageMIME(b64, tc.explicitMime)
			if detected != tc.expected {
				t.Errorf("DetectImageMIME() = %q, expected %q", detected, tc.expected)
			}

			// Also test DetectImageMIMEFromBytes
			if tc.b64Prefix == "" {
				detectedBytes := DetectImageMIMEFromBytes(tc.data, tc.explicitMime)
				if detectedBytes != tc.expected {
					t.Errorf("DetectImageMIMEFromBytes() = %q, expected %q", detectedBytes, tc.expected)
				}
			}
		})
	}
}

func TestPipeline_OCR_VisionConversionAndResponse(t *testing.T) {
	pngBytes := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R'}
	pngB64 := base64.StdEncoding.EncodeToString(pngBytes)

	var receivedBody map[string]any
	var receivedAuth string
	var receivedPath string

	tsVision := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedPath = r.URL.Path
		receivedAuth = r.Header.Get("Authorization")

		bodyBytes, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(bodyBytes, &receivedBody)

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		resp := map[string]any{
			"id":      "chatcmpl-vision-ocr-test",
			"object":  "chat.completion",
			"created": 1700000000,
			"model":   "gpt-4o",
			"choices": []any{
				map[string]any{
					"index": 0,
					"message": map[string]any{
						"role":    "assistant",
						"content": "Invoice #1042\nTotal Amount: $1,250.00\nDate: 2026-11-14",
					},
					"finish_reason": "stop",
				},
			},
			"usage": map[string]any{
				"prompt_tokens":     128,
				"completion_tokens": 32,
				"total_tokens":      160,
			},
		}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer tsVision.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"prov-vision": {
				ID:      "prov-vision",
				BaseURL: tsVision.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k1", Label: "key-vision", Key: "sk-test-vision-key", Enabled: true}},
			},
		},
		KBModels: map[string][]*types.KBCandidate{
			"ocr": {
				{Provider: "prov-vision", Model: "gpt-4o", KeyLabel: "key-vision", Enabled: true},
			},
		},
	}

	obs := &mockObsSink{}
	pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)
	pipe.SetObservabilitySink(obs)

	ocrReqBody := map[string]any{
		"image_base64": pngB64,
		"prompt":       "Please extract all invoice details.",
	}
	reqBytes, _ := json.Marshal(ocrReqBody)

	req := httptest.NewRequest("POST", "/v1/ocr", bytes.NewReader(reqBytes))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	pipe.HandleOCR(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
	}

	// 1. Verify upstream request formatting: routed to /v1/chat/completions as OpenAI Vision
	if !strings.HasSuffix(receivedPath, "/chat/completions") {
		t.Fatalf("expected upstream path to end with /chat/completions, got %s", receivedPath)
	}
	if receivedAuth != "Bearer sk-test-vision-key" {
		t.Fatalf("expected Authorization header Bearer sk-test-vision-key, got %s", receivedAuth)
	}

	// Verify chat body structure
	if receivedBody["model"] != "gpt-4o" {
		t.Errorf("expected model gpt-4o, got %v", receivedBody["model"])
	}
	if receivedBody["stream"] != false {
		t.Errorf("expected stream false, got %v", receivedBody["stream"])
	}
	if _, hasReasoning := receivedBody["reasoning_effort"]; hasReasoning {
		t.Errorf("reasoning_effort should be suppressed")
	}

	msgs, ok := receivedBody["messages"].([]any)
	if !ok || len(msgs) == 0 {
		t.Fatalf("expected messages array in upstream payload, got %v", receivedBody["messages"])
	}
	userMsg, _ := msgs[0].(map[string]any)
	contents, _ := userMsg["content"].([]any)
	if len(contents) != 2 {
		t.Fatalf("expected 2 content parts (text and image_url), got %d", len(contents))
	}
	part1, _ := contents[0].(map[string]any)
	if part1["text"] != "Please extract all invoice details." {
		t.Errorf("unexpected prompt text: %v", part1["text"])
	}
	part2, _ := contents[1].(map[string]any)
	imgURLMap, _ := part2["image_url"].(map[string]any)
	urlStr, _ := imgURLMap["url"].(string)
	if !strings.HasPrefix(urlStr, "data:image/png;base64,") {
		t.Errorf("expected data:image/png;base64,... url, got %s", urlStr)
	}

	// 2. Verify returned response schema aligned with v1
	var clientResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &clientResp); err != nil {
		t.Fatalf("failed to parse client response json: %v", err)
	}

	expectedText := "Invoice #1042\nTotal Amount: $1,250.00\nDate: 2026-11-14"
	if clientResp["text"] != expectedText {
		t.Errorf("clientResp['text'] = %q, expected %q", clientResp["text"], expectedText)
	}
	if clientResp["content"] != expectedText {
		t.Errorf("clientResp['content'] = %q, expected %q", clientResp["content"], expectedText)
	}
	if clientResp["model"] != "gpt-4o" {
		t.Errorf("clientResp['model'] = %v, expected gpt-4o", clientResp["model"])
	}

	// Check response headers
	if rec.Header().Get("X-Routed-Via") != "prov-vision" {
		t.Errorf("expected X-Routed-Via prov-vision, got %s", rec.Header().Get("X-Routed-Via"))
	}
	if rec.Header().Get("X-Fallback-Attempts") != "1" {
		t.Errorf("expected X-Fallback-Attempts 1, got %s", rec.Header().Get("X-Fallback-Attempts"))
	}

	// 3. Verify ObservabilitySink trace
	traces := obs.RecentTraces(false)
	if len(traces) != 1 {
		t.Fatalf("expected 1 recorded trace, got %d", len(traces))
	}
	tr := traces[0]
	if tr.Mode != "kb" || tr.Endpoint != "/v1/ocr" || tr.ReqModel != "ocr" {
		t.Errorf("unexpected trace fields: mode=%s endpoint=%s reqModel=%s", tr.Mode, tr.Endpoint, tr.ReqModel)
	}
	if tr.ServedModel != "gpt-4o" {
		t.Errorf("expected ServedModel gpt-4o, got %s", tr.ServedModel)
	}
	if tr.WinnerProvider != "prov-vision" {
		t.Errorf("expected WinnerProvider prov-vision, got %s", tr.WinnerProvider)
	}
	if tr.InTokens != 128 || tr.OutTokens != 32 {
		t.Errorf("expected InTokens=128 OutTokens=32, got In=%d Out=%d", tr.InTokens, tr.OutTokens)
	}
	if tr.UpBytes <= 0 || tr.DownBytes <= 0 {
		t.Errorf("expected UpBytes and DownBytes > 0, got Up=%d Down=%d", tr.UpBytes, tr.DownBytes)
	}
}

func TestPipeline_OCR_VisionFailover(t *testing.T) {
	// Candidate 1 fails with 502 Bad Gateway
	ts1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":{"message":"primary vision model overloaded","type":"server_error"}}`))
	}))
	defer ts1.Close()

	// Candidate 2 succeeds with 200 OK
	ts2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		resp := map[string]any{
			"id":      "chatcmpl-fallback-succ",
			"object":  "chat.completion",
			"created": 1700000000,
			"model":   "glm-4v",
			"choices": []any{
				map[string]any{
					"index": 0,
					"message": map[string]any{
						"role":    "assistant",
						"content": "Fallback Model OCR Output: Success",
					},
					"finish_reason": "stop",
				},
			},
			"usage": map[string]any{
				"prompt_tokens":     80,
				"completion_tokens": 15,
				"total_tokens":      95,
			},
		}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer ts2.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"prov-primary": {
				ID:      "prov-primary",
				BaseURL: ts1.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k1", Label: "k1", Key: "sk-primary", Enabled: true}},
			},
			"prov-secondary": {
				ID:      "prov-secondary",
				BaseURL: ts2.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k2", Label: "k2", Key: "sk-secondary", Enabled: true}},
			},
		},
		KBModels: map[string][]*types.KBCandidate{
			"ocr": {
				{Provider: "prov-primary", Model: "gpt-4o", KeyLabel: "k1", Enabled: true},
				{Provider: "prov-secondary", Model: "glm-4v", KeyLabel: "k2", Enabled: true},
			},
		},
	}

	obs := &mockObsSink{}
	pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)
	pipe.SetObservabilitySink(obs)

	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F'}
	jpegB64 := base64.StdEncoding.EncodeToString(jpegBytes)

	reqBytes, _ := json.Marshal(map[string]any{
		"image_base64": jpegB64,
		"prompt":       "Read image",
	})
	req := httptest.NewRequest("POST", "/v1/ocr", bytes.NewReader(reqBytes))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	pipe.HandleOCR(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK after failover, got %d: %s", rec.Code, rec.Body.String())
	}

	var clientResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &clientResp)
	if clientResp["text"] != "Fallback Model OCR Output: Success" {
		t.Errorf("unexpected extracted text: %v", clientResp["text"])
	}
	if rec.Header().Get("X-Routed-Via") != "prov-secondary" {
		t.Errorf("expected X-Routed-Via prov-secondary, got %s", rec.Header().Get("X-Routed-Via"))
	}
	if rec.Header().Get("X-Fallback-Attempts") != "2" {
		t.Errorf("expected X-Fallback-Attempts 2, got %s", rec.Header().Get("X-Fallback-Attempts"))
	}

	traces := obs.RecentTraces(false)
	if len(traces) != 1 {
		t.Fatalf("expected 1 recorded trace, got %d", len(traces))
	}
	tr := traces[0]
	if tr.WinnerProvider != "prov-secondary" || tr.ServedModel != "glm-4v" {
		t.Errorf("unexpected winner/model: %s / %s", tr.WinnerProvider, tr.ServedModel)
	}
	if len(tr.Tries) != 2 {
		t.Fatalf("expected 2 tries, got %d", len(tr.Tries))
	}
	if tr.Tries[0].Status != http.StatusBadGateway || tr.Tries[0].Provider != "prov-primary" {
		t.Errorf("unexpected try 0: %+v", tr.Tries[0])
	}
	if tr.Tries[1].Status != http.StatusOK || tr.Tries[1].Provider != "prov-secondary" {
		t.Errorf("unexpected try 1: %+v", tr.Tries[1])
	}
}

func TestPipeline_OCREmptyResponseFailover(t *testing.T) {
	const reasoningOnly = `{"choices":[{"message":{"content":"  ","reasoning_content":"not an OCR result"},"finish_reason":"length"}]}`
	const noPages = `{"pages":[{"index":0,"markdown":" "}],"usage":{"total_tokens":10}}`
	const pageText = `{"pages":[{"index":0,"markdown":"Invoice total: 12"}]}`
	const visionText = `{"text":" ","choices":[{"message":{"content":[{"type":"text","text":"Invoice total: 12"}]}}]}`
	for _, tc := range []struct {
		name            string
		first, second   string
		disableFailover bool
		code, attempts  int
		winner          string
	}{
		{"reasoning only falls back", reasoningOnly, visionText, false, 200, 2, "second"},
		{"empty native pages fall back", noPages, pageText, false, 200, 2, "second"},
		{"native pages with text succeed", pageText, "", false, 200, 1, "first"},
		{"all empty returns an error", reasoningOnly, noPages, false, 502, 2, ""},
		{"disabled failover stops", reasoningOnly, visionText, true, 502, 1, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, tc.first)
			}))
			defer primary.Close()
			secondary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, tc.second)
			}))
			defer secondary.Close()
			cfg := &types.ProxyConfig{
				Providers: map[string]*types.ProviderConfig{
					"first":  {ID: "first", BaseURL: primary.URL, Enabled: true, APIKeys: []*types.KeyEntry{{Label: "primary", Key: "test-primary", Enabled: true}}},
					"second": {ID: "second", BaseURL: secondary.URL, Enabled: true, APIKeys: []*types.KeyEntry{{Label: "backup", Key: "test-backup", Enabled: true}}},
				},
				AgentModels: map[string]*types.AgentModelRoute{
					"ingest": {
						Enabled: true, RoutingStrategy: "manual",
						RoutingOptions: &types.RouteOptions{DisableFailover: tc.disableFailover},
						Candidates: []*types.RouteCandidate{
							{Provider: "first", KeyLabel: "primary", TargetModel: "vision-first", Enabled: true},
							{Provider: "second", KeyLabel: "backup", TargetModel: "vision-second", Enabled: true},
						},
					},
				},
			}
			if tc.first == pageText || tc.first == noPages {
				cfg.Providers["first"].APIType = "ocr"
			}
			if tc.second == pageText || tc.second == noPages {
				cfg.Providers["second"].APIType = "ocr"
			}
			sink := &mockObsSink{}
			pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)
			pipe.SetObservabilitySink(sink)
			request := httptest.NewRequest(http.MethodPost, "/v1/ocr", strings.NewReader(`{"model":"ingest","image_base64":"abc"}`))
			record := httptest.NewRecorder()
			pipe.HandleOCR(record, request)
			if record.Code != tc.code || record.Header().Get("X-Routed-Via") != tc.winner {
				t.Fatalf("status=%d winner=%q body=%s", record.Code, record.Header().Get("X-Routed-Via"), record.Body.String())
			}
			if tc.winner != "" && !strings.Contains(record.Body.String(), "Invoice total: 12") {
				t.Fatal("missing OCR result in successful response")
			}
			traces := sink.RecentTraces(false)
			if len(traces) != 1 || len(traces[0].Tries) != tc.attempts {
				t.Fatalf("want one trace with %d attempts, got %+v", tc.attempts, traces)
			}
			if tc.winner != "first" {
				first := traces[0].Tries[0]
				if first.Status != http.StatusBadGateway || first.Reason != scheduler.ReasonBadResponse || first.CooldownAppliedSec != 0 {
					t.Fatalf("unexpected empty response classification: %+v", first)
				}
			}
		})
	}
}

func TestPipeline_OCR_ConcurrentInflightGating(t *testing.T) {
	// Set maxOCR = 2
	maxOCR := 2

	// We create a server that blocks until a channel signal is sent
	holdGate := make(chan struct{})
	var inFlight, peak, served int32

	tsSlow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&inFlight, 1)
		for {
			p := atomic.LoadInt32(&peak)
			if n <= p || atomic.CompareAndSwapInt32(&peak, p, n) {
				break
			}
		}
		defer atomic.AddInt32(&inFlight, -1)
		atomic.AddInt32(&served, 1)

		<-holdGate // wait until released

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		resp := map[string]any{
			"choices": []any{
				map[string]any{"message": map[string]any{"content": "OCR text"}},
			},
		}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer tsSlow.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"p": {
				ID:      "p",
				BaseURL: tsSlow.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k", Label: "k", Key: "sk", Enabled: true}},
			},
		},
		KBModels: map[string][]*types.KBCandidate{
			"ocr": {{Provider: "p", Model: "gpt-4o", KeyLabel: "k", Enabled: true}},
		},
	}

	pipe := NewPipeline(&mockKBSource{config: cfg}, maxOCR, 16, true)

	reqBytes, _ := json.Marshal(map[string]any{"image_base64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="})

	// Three requests for two slots: the first two take the slots, and the third
	// waits for one instead of being refused with 429. Waiting is the point — it is
	// how a 5-document ingestion burst against a budget of 4 loses nothing.
	codes := make(chan int, 3)
	for i := 0; i < 3; i++ {
		go func() {
			req := httptest.NewRequest("POST", "/v1/ocr", bytes.NewReader(reqBytes))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			pipe.HandleOCR(rec, req)
			codes <- rec.Code
		}()
	}

	// Give the first two goroutines time to reach the upstream and the third to park.
	deadline := time.Now().Add(2 * time.Second)
	for atomic.LoadInt32(&served) < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)

	if got := atomic.LoadInt32(&served); got != 2 {
		t.Fatalf("expected exactly the 2 slot holders upstream while the gate is held, got %d", got)
	}
	if got := len(codes); got != 0 {
		t.Fatalf("expected the queued request to still be waiting, but %d request(s) already finished", got)
	}

	// Release the active slow requests: the queued one takes the freed slot.
	close(holdGate)

	for i := 0; i < 3; i++ {
		select {
		case code := <-codes:
			if code != http.StatusOK {
				t.Fatalf("expected every request to end 200 OK, got %d", code)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("request %d never finished after slots were released", i)
		}
	}
	if got := atomic.LoadInt32(&peak); got > int32(maxOCR) {
		t.Errorf("upstream saw %d concurrent OCR requests, limit is %d", got, maxOCR)
	}
}

func TestPipeline_OCR_MultipartAndNative(t *testing.T) {
	// Test 1: Multipart upload support
	var receivedVisionURL string
	tsVision := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		var b map[string]any
		_ = json.Unmarshal(bodyBytes, &b)
		if msgs, ok := b["messages"].([]any); ok && len(msgs) > 0 {
			if uMsg, ok := msgs[0].(map[string]any); ok {
				if parts, ok := uMsg["content"].([]any); ok && len(parts) > 1 {
					if p2, ok := parts[1].(map[string]any); ok {
						if iu, ok := p2["image_url"].(map[string]any); ok {
							receivedVisionURL, _ = iu["url"].(string)
						}
					}
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"Multipart OCR Result"}}]}`))
	}))
	defer tsVision.Close()

	// Test 2: Native OCR candidate support
	var receivedNativePath string
	tsNative := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedNativePath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"text":"Native OCR Output Text","pages":[{"page":1}]}`))
	}))
	defer tsNative.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"prov-vision": {
				ID:      "prov-vision",
				BaseURL: tsVision.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k1", Label: "k1", Key: "sk-v", Enabled: true}},
			},
			"prov-native": {
				ID:      "prov-native",
				BaseURL: tsNative.URL,
				APIType: "ocr", // Explicit native OCR
				Enabled: true,
				APIKeys: []*types.KeyEntry{{ID: "k2", Label: "k2", Key: "sk-n", Enabled: true}},
			},
		},
		KBModels: map[string][]*types.KBCandidate{
			"ocr": {
				{Provider: "prov-vision", Model: "gpt-4o", KeyLabel: "k1", Enabled: true},
			},
		},
	}

	pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)

	// Create multipart form body
	var b bytes.Buffer
	mw := multipart.NewWriter(&b)
	_ = mw.WriteField("prompt", "Analyze document")
	fw, _ := mw.CreateFormFile("file", "test.jpg")
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F'}
	_, _ = fw.Write(jpegBytes)
	_ = mw.Close()

	req := httptest.NewRequest("POST", "/v1/ocr", &b)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()

	pipe.HandleOCR(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for multipart OCR, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.HasPrefix(receivedVisionURL, "data:image/jpeg;base64,") {
		t.Errorf("expected vision url data:image/jpeg;base64,..., got %s", receivedVisionURL)
	}

	var clientResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &clientResp)
	if clientResp["text"] != "Multipart OCR Result" {
		t.Errorf("unexpected multipart result: %v", clientResp["text"])
	}

	// Now switch config to prov-native
	cfg.KBModels["ocr"] = []*types.KBCandidate{
		{Provider: "prov-native", Model: "ocr", KeyLabel: "k2", Enabled: true},
	}

	reqNative := httptest.NewRequest("POST", "/v1/ocr", strings.NewReader(`{"image":"raw-img-payload"}`))
	reqNative.Header.Set("Content-Type", "application/json")
	recNative := httptest.NewRecorder()

	pipe.HandleOCR(recNative, reqNative)

	if recNative.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for native OCR, got %d: %s", recNative.Code, recNative.Body.String())
	}
	if !strings.HasSuffix(receivedNativePath, "/ocr") {
		t.Errorf("expected native path /ocr, got %s", receivedNativePath)
	}

	var nativeResp map[string]any
	_ = json.Unmarshal(recNative.Body.Bytes(), &nativeResp)
	if nativeResp["text"] != "Native OCR Output Text" {
		t.Errorf("unexpected native text: %v", nativeResp["text"])
	}
	if nativeResp["content"] != "Native OCR Output Text" {
		t.Errorf("unexpected native content: %v", nativeResp["content"])
	}
}

func TestPipeline_Embeddings_RoundRobin_UnifiedModelAndFilter(t *testing.T) {
	var hitK1, hitK2 atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if strings.Contains(auth, "sk-k1") {
			hitK1.Add(1)
		} else if strings.Contains(auth, "sk-k2") {
			hitK2.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"embedding":[0.1,0.2]}]}`))
	}))
	defer ts.Close()

	cfg := &types.ProxyConfig{
		Providers: map[string]*types.ProviderConfig{
			"p1": {
				ID:      "p1",
				BaseURL: ts.URL,
				Enabled: true,
				APIKeys: []*types.KeyEntry{
					{ID: "k1", Label: "k1", Key: "sk-k1", Enabled: true},
					{ID: "k2", Label: "k2", Key: "sk-k2", Enabled: true},
				},
			},
		},
		AgentModels: map[string]*types.AgentModelRoute{
			"embedding": {
				Enabled:         true,
				RoutingStrategy: "round_robin",
				Candidates: []*types.RouteCandidate{
					{Provider: "p1", KeyLabel: "k1", TargetModel: "bge-m3", Enabled: true},
					{Provider: "p1", KeyLabel: "k2", TargetModel: "bge-m3", Enabled: true},
				},
			},
		},
	}

	pipe := NewPipeline(&mockKBSource{config: cfg}, 4, 16, true)
	for i := 0; i < 4; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/embeddings", strings.NewReader(`{"model":"bge-m3","input":"hello"}`))
		pipe.HandleEmbeddings(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("embedding request %d failed: %d %s", i, rec.Code, rec.Body.String())
		}
	}
	if hitK1.Load() != 2 || hitK2.Load() != 2 {
		t.Errorf("expected round_robin 2/2 split across k1/k2, got k1=%d k2=%d", hitK1.Load(), hitK2.Load())
	}
}

func TestIsNativeOCR_BlankTargetModelDefaultsToVision(t *testing.T) {
	visionProv := &types.ProviderConfig{ID: "openai", BaseURL: "https://api.openai.com/v1"}
	if isNativeOCR("", visionProv, "") {
		t.Errorf("blank targetModel + blank reqModel on vision provider must NOT assume native OCR")
	}
	if isNativeOCR("ocr", visionProv, "ocr") {
		t.Errorf("slot placeholder 'ocr' on vision provider must NOT assume native OCR")
	}
	if !isNativeOCR("", visionProv, "mistral-ocr-latest") {
		t.Errorf("explicit native OCR reqModel 'mistral-ocr-latest' should select native OCR")
	}
	nativeProv := &types.ProviderConfig{ID: "mistral", APIType: "ocr"}
	if !isNativeOCR("", nativeProv, "") {
		t.Errorf("provider with APIType='ocr' must select native OCR")
	}
}

func TestPipeline_DynamicLimitsUnderLoad(t *testing.T) {
	var mu sync.Mutex
	cfg := &types.ProxyConfig{
		Settings: types.RuntimeSettings{
			OCRMaxInflight:         1,
			KBGlobalMaxConcurrency: 2,
		},
	}
	src := &dynamicMockKBSource{get: func() *types.ProxyConfig {
		mu.Lock()
		defer mu.Unlock()
		cloned := *cfg
		return &cloned
	}}

	pipe := NewPipeline(src, 1, 2, true)
	// Occupy slot 1
	rel1, ok := pipe.ocrLimiter.tryAcquire()
	if !ok {
		t.Fatal("expected 1st OCR slot")
	}
	defer rel1()

	// Raise OCRMaxInflight dynamically while slot 1 is still in-flight!
	mu.Lock()
	cfg.Settings.OCRMaxInflight = 3
	cfg.Settings.KBGlobalMaxConcurrency = 8
	mu.Unlock()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/v1/ocr", strings.NewReader(`{"image_base64":"abc"}`))
	pipe.HandleOCR(rec, req)
	if rec.Code == http.StatusTooManyRequests {
		t.Fatalf("expected raised OCRMaxInflight=3 to take effect immediately while in-flight, got 429")
	}
}

type dynamicMockKBSource struct {
	get func() *types.ProxyConfig
}

func (d *dynamicMockKBSource) Current(ctx context.Context, forceRefresh bool) (*types.RuntimeSnapshot, error) {
	return &types.RuntimeSnapshot{Config: d.get()}, nil
}

func (d *dynamicMockKBSource) HealthState() (status string, state string, leaseValid bool, configVer int64) {
	return "healthy", "ready", true, 1
}

func TestPipeline_OCRBatchRotatesTenModelsAndSharesProviderRPM(t *testing.T) {
	const count = 10
	type arrival struct{ model, key string }
	arrivals := make(chan arrival, count+1)
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if _, exists := payload["reasoning_effort"]; exists {
			t.Error("batch OCR forwarded an unsupported thinking parameter")
		}
		model, _ := payload["model"].(string)
		arrivals <- arrival{model, r.Header.Get("Authorization")}
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"read"}}]}`))
	}))
	defer upstream.Close()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()

	route := &types.AgentModelRoute{Enabled: true, RoutingStrategy: "batch", NoReasoning: true}
	var keys []*types.KeyEntry
	for i := 1; i <= count; i++ {
		label := fmt.Sprintf("key-%d", i)
		keys = append(keys, &types.KeyEntry{Label: label, Key: "synthetic-" + label, Enabled: true})
		route.Candidates = append(route.Candidates, &types.RouteCandidate{
			Provider: "vision", KeyLabel: label, TargetModel: fmt.Sprintf("vision-%d", i), Enabled: true, MaxConc: 1,
		})
	}
	source := &mockKBSource{config: &types.ProxyConfig{
		AgentModels: map[string]*types.AgentModelRoute{"ingest": route},
		Providers: map[string]*types.ProviderConfig{
			"vision": {
				ID: "vision", Enabled: true, BaseURL: upstream.URL, APIType: "openai-completions", RPMPerKey: count,
				APIKeys: keys,
			},
		},
	}}
	pipe := NewPipeline(source, DefaultMaxOCR, DefaultMaxGlobal, true)
	request := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/ocr", strings.NewReader(`{"model":"ingest","image_url":"https://images.example.test/page.png","reasoning_effort":"max"}`))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		pipe.HandleOCR(w, r)
		return w
	}
	responses := make(chan *httptest.ResponseRecorder, count)
	for i := 0; i < count; i++ {
		go func() { responses <- request() }()
	}
	seen := make(map[string]bool)
	usedKeys := make(map[string]bool)
	deadline := time.After(5 * time.Second)
	for i := 0; i < count; i++ {
		select {
		case got := <-arrivals:
			if seen[got.model] || got.model == "" || usedKeys[got.key] || got.key == "" {
				t.Fatalf("upstream model or credential repeated or empty for %q", got.model)
			}
			seen[got.model] = true
			usedKeys[got.key] = true
		case response := <-responses:
			t.Fatalf("request stopped before all ten were admitted: %d %s", response.Code, response.Body)
		case <-deadline:
			t.Fatalf("only %d models got a simultaneous request", len(seen))
		}
	}
	close(release)
	for i := 0; i < count; i++ {
		select {
		case response := <-responses:
			if response.Code != http.StatusOK {
				t.Fatalf("response %d: %s", response.Code, response.Body)
			}
		case <-deadline:
			t.Fatal("waiting for OCR responses")
		}
	}
	extra := request()
	if extra.Code != http.StatusTooManyRequests || extra.Header().Get("Retry-After") == "" || !strings.Contains(extra.Body.String(), "local RPM limit") {
		t.Fatalf("eleventh request should respect the provider's shared limit: %d %s", extra.Code, extra.Body)
	}
	select {
	case got := <-arrivals:
		t.Fatalf("saturated provider still received request for %s", got.model)
	default:
	}
}
