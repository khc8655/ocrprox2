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

const VertexCatalogURL = "https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=100"

const VertexExpressModelsJSON = `{"data":[{"id":"gemini-2.5-flash"},{"id":"gemini-2.5-flash-lite"},{"id":"gemini-2.5-pro"}]}`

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
		return client.Do(req)
	}

	base := vertexURL(baseURL)
	express := base.Path == "/v1"
	catalog := req.Method == http.MethodGet && req.URL.String() == VertexCatalogURL
	if !catalog && (!isSameOrigin(req.URL, base) || !strings.HasPrefix(req.URL.Path, base.Path+"/")) {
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
		if req.Method == http.MethodGet && strings.HasSuffix(req.URL.Path, "/models") {
			return vertexExpressList(client, req, base)
		}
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
	}
	if !catalog && strings.ContainsAny(base.Path, "{}") {
		return vertexError(req, http.StatusBadRequest, "请在 Vertex AI 接口地址中填入实际项目 ID 和区域"), nil
	}
	if catalog || strings.HasSuffix(base.Path, "/endpoints/openapi") {
		return client.Do(req)
	}
	if req.Method != http.MethodPost || req.URL.Path != base.Path+"/chat/completions" {
		return vertexError(req, http.StatusBadRequest, "原生 Vertex Gemini 接口支持 OpenAI Chat 和基于 Chat 的 OCR"), nil
	}
	return vertexGenerate(client, req, base)
}

func vertexExpressList(client *http.Client, req *http.Request, base *url.URL) (*http.Response, error) {
	const body = `{"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}`
	base.Path += "/publishers/google/models/gemini-2.5-flash:countTokens"
	probe, err := http.NewRequestWithContext(req.Context(), http.MethodPost, base.String(), strings.NewReader(body))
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
		return vertexError(req, http.StatusBadGateway, "Vertex AI Express 未返回有效的 Token 计数"), nil
	}
	return vertexResponse(req, http.StatusOK, []byte(VertexExpressModelsJSON)), nil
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
