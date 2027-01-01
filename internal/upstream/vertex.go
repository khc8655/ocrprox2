package upstream

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var vertexGeminiID = regexp.MustCompile(`^gemini-[a-z0-9][a-z0-9.-]*$`)
var vertexProjectID = regexp.MustCompile(`^[a-z0-9][a-z0-9.:-]*$`)

type vertexHTTPError struct {
	status int
	msg    string
}

func (e vertexHTTPError) Error() string { return e.msg }

// Do keeps ordinary HTTP requests on the existing path. Official Vertex
// endpoints handle service-account and native Gemini credentials separately.
func Do(client *http.Client, req *http.Request, baseURL, secret string) (*http.Response, error) {
	raw := strings.TrimSpace(secret)
	structured := strings.HasPrefix(raw, "{")
	if !strings.Contains(baseURL, "aiplatform.") || (!IsVertexExpress(baseURL) && !IsVertexProject(baseURL)) {
		if structured && strings.Contains(raw, `"private_key"`) && strings.Contains(raw, `"client_email"`) {
			return vertexError(req, http.StatusBadRequest, "Vertex AI 服务账号只能用于 Google 官方项目地址"), nil
		}
		if isGoogleAIStudio(baseURL) {
			return googleKeyStatus(client.Do(req))
		}
		return client.Do(req)
	}

	base := vertexURL(baseURL)
	express := base.Path == "/v1"
	listing := req.Method == http.MethodGet && strings.HasSuffix(req.URL.Path, "/models")
	if !isSameOrigin(req.URL, base) || !strings.HasPrefix(req.URL.Path, base.Path+"/") {
		return vertexError(req, http.StatusBadRequest, "Vertex AI 请求地址与供应商配置不符"), nil
	}
	clientCopy := *client
	clientCopy.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	client = &clientCopy
	req = req.Clone(req.Context())

	if express {
		if structured {
			return vertexError(req, http.StatusBadRequest, "Vertex AI Express 需要 Express API Key"), nil
		}
		stripSensitiveAuthHeaders(req.Header)
		req.Header.Set("X-Goog-Api-Key", raw)
	} else if structured {
		var account vertexAccount
		if len(raw) > 64<<10 || json.Unmarshal([]byte(raw), &account) != nil || account.Type != "service_account" {
			return vertexError(req, http.StatusUnauthorized, "Vertex AI 服务账号 JSON 无效"), nil
		}
		if strings.Contains(base.Path, "{project_id}") && vertexProjectID.MatchString(account.Project) {
			base.Path = strings.ReplaceAll(base.Path, "{project_id}", account.Project)
			req.URL.Path = strings.ReplaceAll(req.URL.Path, "{project_id}", account.Project)
			req.URL.RawPath = ""
		}
		if strings.ContainsAny(base.Path, "{}") {
			return vertexError(req, http.StatusBadRequest, "请在 Vertex AI 接口地址中填入实际项目 ID 和区域"), nil
		}
		access, err := vertexAccessToken(req.Context(), client, raw, account)
		if err != nil {
			if req.Context().Err() != nil {
				return nil, req.Context().Err()
			}
			var upstreamErr vertexHTTPError
			if errors.As(err, &upstreamErr) {
				return vertexError(req, upstreamErr.status, upstreamErr.msg), nil
			}
			return vertexError(req, http.StatusBadGateway, "Vertex AI 无法读取服务账号凭据或换取令牌"), nil
		}
		stripSensitiveAuthHeaders(req.Header)
		req.Header.Set("Authorization", "Bearer "+access)
	} else if !strings.HasSuffix(base.Path, "/endpoints/openapi") && !strings.HasPrefix(raw, "ya29.") {
		// An API key signs a project address as it does the express one;
		// ya29. is a Google OAuth access token and stays a bearer.
		stripSensitiveAuthHeaders(req.Header)
		req.Header.Set("X-Goog-Api-Key", raw)
	}
	if strings.ContainsAny(base.Path, "{}") {
		return vertexError(req, http.StatusBadRequest, "请在 Vertex AI 接口地址中填入实际项目 ID 和区域"), nil
	}
	if listing {
		return googleKeyStatus(vertexList(client, req, base))
	}
	if strings.HasSuffix(base.Path, "/endpoints/openapi") {
		return googleKeyStatus(client.Do(req))
	}
	if req.Method != http.MethodPost || req.URL.Path != base.Path+"/chat/completions" {
		return vertexError(req, http.StatusBadRequest, "原生 Vertex Gemini 接口支持 OpenAI Chat 和基于 Chat 的 OCR"), nil
	}
	return googleKeyStatus(vertexGenerate(client, req, base))
}

// vertexList answers a model listing. Google lists no models to an API key,
// so the credential is checked with a token count, which generates nothing,
// and the location's built-in list is returned.
func vertexList(client *http.Client, req *http.Request, base *url.URL) (*http.Response, error) {
	const body = `{"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}`
	at := *base
	var openai bool
	at.Path, openai = strings.CutSuffix(base.Path, "/endpoints/openapi")
	location := vertexLocation(at.Path)
	models := VertexModels(location)
	at.Path += "/publishers/google/models/" + vertexProbeModel(location) + ":countTokens"
	probe, err := http.NewRequestWithContext(req.Context(), http.MethodPost, at.String(), strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	probe.Header = req.Header.Clone()
	probe.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(probe)
	if err != nil || resp.StatusCode != http.StatusOK {
		return resp, err
	}
	defer resp.Body.Close()
	var result struct {
		TotalTokens int `json:"totalTokens"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&result); err != nil || result.TotalTokens <= 0 {
		return vertexError(req, http.StatusBadGateway, "Vertex AI 未返回有效的 Token 计数"), nil
	}
	data := make([]map[string]string, len(models))
	for i, model := range models {
		if openai {
			model = VertexGeminiModel(model)
		}
		data[i] = map[string]string{"id": model}
	}
	listed, err := json.Marshal(map[string]any{"data": data})
	if err != nil {
		return nil, err
	}
	return vertexResponse(req, http.StatusOK, listed), nil
}

func vertexError(req *http.Request, status int, message string) *http.Response {
	body, _ := json.Marshal(map[string]any{"error": map[string]string{"message": message}})
	return vertexResponse(req, status, body)
}

func vertexResponse(req *http.Request, status int, body []byte) *http.Response {
	return &http.Response{
		StatusCode: status, Status: strconv.Itoa(status) + " " + http.StatusText(status), Request: req,
		Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(body)), ContentLength: int64(len(body)),
	}
}
