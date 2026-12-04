package upstream

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type vertexTestTransport func(*http.Request) (*http.Response, error)

func (f vertexTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestVertexNativeThinkingWireAndUsage(t *testing.T) {
	for _, tc := range []struct {
		name, input, level string
		visible            bool
	}{
		{"none", `{"include_thoughts":false}`, "LOW", false},
		{"low", `{"include_thoughts":true,"thinking_level":"low"}`, "LOW", true},
		{"medium", `{"include_thoughts":true,"thinking_level":"medium"}`, "MEDIUM", true},
		{"high", `{"include_thoughts":true,"thinking_level":"high"}`, "HIGH", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var chat vertexObject
			if err := json.Unmarshal([]byte(`{"messages":[{"role":"user","content":"test"}],"extra_body":{"google":{"thinking_config":`+tc.input+`}}}`), &chat); err != nil {
				t.Fatal(err)
			}
			body, err := vertexChatBody(chat, "gemini-3.8-flash")
			if err != nil {
				t.Fatal(err)
			}
			var req struct {
				Config struct {
					Thinking struct {
						Level   string `json:"thinkingLevel"`
						Visible bool   `json:"includeThoughts"`
					} `json:"thinkingConfig"`
				} `json:"generationConfig"`
			}
			if err := json.Unmarshal(body, &req); err != nil || req.Config.Thinking.Level != tc.level || req.Config.Thinking.Visible != tc.visible {
				t.Fatalf("native thinking config: %s (%v)", body, err)
			}
		})
	}
	encoder := vertexReplyEncoder{finished: map[int]bool{}, toolIndex: map[int]int{}}
	reply, err := encoder.encode([]byte(`{"candidates":[{"content":{"parts":[{"text":"thought","thought":true},{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"thoughtsTokenCount":3,"totalTokenCount":10}}`))
	if err != nil || !strings.Contains(string(reply), `"reasoning_tokens":3`) || !strings.Contains(string(reply), `"completion_tokens":5`) ||
		!strings.Contains(string(reply), `"reasoning_content":"thought"`) || !strings.Contains(string(reply), `"content":"answer"`) {
		t.Fatalf("unexpected converted chat response: %s (%v)", reply, err)
	}
}

func TestVertexExpressAndServiceAccount(t *testing.T) {
	private, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		t.Fatal(err)
	}
	account := vertexAccount{
		Type: "service_account", Email: "synthetic@example.invalid", Project: "test-project",
		PrivateKey: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: encoded})),
	}
	accountJSON, _ := json.Marshal(account)
	fingerprint := sha256.Sum256(accountJSON)
	const modelPath = "/publishers/google/models/gemini-2.5-flash"
	for _, test := range []struct{ name, base, prefix, key string }{
		{"express", "https://aiplatform.googleapis.com/v1", "/v1", "synthetic-express-key"},
		{"service-account", "https://aiplatform.googleapis.com/v1/projects/{project_id}/locations/global", "/v1/projects/test-project/locations/global", string(accountJSON)},
	} {
		t.Run(test.name, func(t *testing.T) {
			var mints atomic.Int32
			client := &http.Client{Transport: vertexTestTransport(func(r *http.Request) (*http.Response, error) {
				rec := httptest.NewRecorder()
				if r.URL.String() == vertexTokenURL {
					mints.Add(1)
					if err := r.ParseForm(); err != nil {
						t.Error("cannot decode grant")
					}
					parts := strings.Split(r.Form.Get("assertion"), ".")
					if len(parts) != 3 || r.Form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
						t.Error("invalid OAuth request")
						return vertexResponse(r, 400, nil), nil
					}
					signature, _ := base64.RawURLEncoding.DecodeString(parts[2])
					body, _ := base64.RawURLEncoding.DecodeString(parts[1])
					digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
					var claims map[string]any
					if json.Unmarshal(body, &claims) != nil || claims["iss"] != account.Email || claims["aud"] != vertexTokenURL ||
						rsa.VerifyPKCS1v15(&private.PublicKey, crypto.SHA256, digest[:], signature) != nil {
						t.Error("invalid service-account JWT signature or claims")
					}
					_, _ = rec.WriteString(`{"access_token":"synthetic-oauth-token","expires_in":3600}`)
					return rec.Result(), nil
				}
				if test.name == "express" {
					if r.Header.Get("X-Goog-Api-Key") != test.key || r.Header.Get("Authorization") != "" {
						t.Error("incorrect Express credential header")
					}
				} else if r.Header.Get("Authorization") != "Bearer synthetic-oauth-token" || r.Header.Get("X-Goog-Api-Key") != "" {
					t.Error("incorrect service-account credential header")
				}
				if r.URL.String() == VertexCatalogURL {
					_, _ = rec.WriteString(`{"publisherModels":[{"name":"publishers/google/models/gemini-2.5-flash"}]}`)
					return rec.Result(), nil
				}
				if r.URL.Path == "/v1/publishers/google/models/gemini-3.8-flash:countTokens" {
					_, _ = rec.WriteString(`{"totalTokens":1}`)
					return rec.Result(), nil
				}
				if !strings.HasPrefix(r.URL.Path, test.prefix+modelPath+":") {
					t.Errorf("wrong Vertex path: %s", r.URL.Path)
				}
				var request struct {
					Contents []struct {
						Parts []struct {
							Text  string `json:"text"`
							Image struct {
								Mime string `json:"mimeType"`
								Data string `json:"data"`
							} `json:"inlineData"`
						} `json:"parts"`
					} `json:"contents"`
					Config struct {
						Thinking map[string]int `json:"thinkingConfig"`
					} `json:"generationConfig"`
				}
				if json.NewDecoder(r.Body).Decode(&request) != nil || len(request.Contents) != 1 || len(request.Contents[0].Parts) == 0 {
					t.Error("invalid Gemini request")
					return vertexResponse(r, 400, nil), nil
				}
				parts := request.Contents[0].Parts
				caseName := parts[0].Text
				if caseName == "OCR" && (len(parts) != 2 || parts[1].Image.Mime != "image/png" || parts[1].Image.Data != "YQ==") {
					t.Error("image did not reach Gemini as inline data")
				}
				if caseName != "Hi" && request.Config.Thinking["thinkingBudget"] != 0 {
					t.Error("thinking was enabled for this comparison")
				}
				switch {
				case strings.HasSuffix(r.URL.Path, ":streamGenerateContent"):
					_, _ = rec.WriteString("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"答\"}]}}]}\n\n")
					if caseName != "断流" {
						_, _ = rec.WriteString("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"案\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"totalTokenCount\":7}}\n\n")
					}
				default:
					_, _ = rec.WriteString(`{"candidates":[{"content":{"parts":[{"text":"过程","thought":true},{"text":"答案"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}`)
				}
				return rec.Result(), nil
			})}

			call := func(method, target, payload string) (string, error) {
				req, err := http.NewRequest(method, target, strings.NewReader(payload))
				if err != nil {
					return "", err
				}
				req.Header.Set("Authorization", "Bearer "+test.key)
				resp, err := Do(client, req, test.base, test.key)
				if err != nil {
					return "", err
				}
				defer resp.Body.Close()
				if resp.StatusCode != 200 {
					t.Errorf("unexpected upstream status %d", resp.StatusCode)
				}
				body, err := io.ReadAll(resp.Body)
				return string(body), err
			}
			var burst sync.WaitGroup
			for i := 0; i < 10; i++ {
				burst.Add(1)
				go func() {
					defer burst.Done()
					body, err := call(http.MethodPost, test.base+"/chat/completions", `{"model":"google/gemini-2.5-flash","messages":[{"role":"user","content":"你好"}],"reasoning_effort":"low"}`)
					if err != nil || !strings.Contains(body, `"content":"答案"`) || !strings.Contains(body, `"total_tokens":7`) {
						t.Error("text response or token count missing")
					}
				}()
			}
			burst.Wait()
			target := VertexCatalogURL
			catalogModel := "gemini-2.5-flash"
			if test.name == "express" {
				target = test.base + "/models"
				catalogModel = "gemini-3.8-flash"
			}
			models, err := call(http.MethodGet, target, "")
			if err != nil || !strings.Contains(models, catalogModel) {
				t.Error("credential verification did not return the chosen model")
			}
			ocr, err := call(http.MethodPost, test.base+"/chat/completions", `{"model":"gemini-2.5-flash","messages":[{"role":"user","content":[{"type":"text","text":"OCR"},{"type":"image_url","image_url":{"url":"data:image/png;base64,YQ=="}}]}],"reasoning_effort":"low"}`)
			if err != nil || !strings.Contains(ocr, `"content":"答案"`) {
				t.Error("OCR response missing")
			}
			for _, name := range []string{"流式", "断流"} {
				stream, err := call(http.MethodPost, test.base+"/chat/completions", `{"model":"gemini-2.5-flash","messages":[{"role":"user","content":"`+name+`"}],"stream":true,"reasoning_effort":"low"}`)
				complete := name == "流式"
				if !strings.Contains(stream, `"content":"答"`) || strings.Contains(stream, "[DONE]") != complete || (err == nil) != complete {
					t.Errorf("incorrect SSE completion and truncation result for %s", name)
				}
			}
			if test.name == "express" {
				if mints.Load() != 0 {
					t.Error("Express unexpectedly requested OAuth")
				}
				return
			}
			if mints.Load() != 1 {
				t.Fatalf("service-account burst minted %d tokens, want 1", mints.Load())
			}
			vertexTokens.Lock()
			vertexTokens.entries[fingerprint].refresh = time.Time{}
			vertexTokens.Unlock()
			if _, err := call(http.MethodGet, VertexCatalogURL, ""); err != nil || mints.Load() != 2 {
				t.Fatal("service-account token was not refreshed")
			}
		})
	}
}
