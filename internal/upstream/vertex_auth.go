package upstream

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const vertexTokenURL = "https://oauth2.googleapis.com/token"

type vertexAccount struct {
	Type       string `json:"type"`
	Email      string `json:"client_email"`
	PrivateKey string `json:"private_key"`
	Project    string `json:"project_id"`
}

type vertexToken struct {
	lock    chan struct{}
	value   string
	refresh time.Time
	failed  error
}

var vertexTokens = struct {
	sync.Mutex
	entries map[[32]byte]*vertexToken
}{entries: make(map[[32]byte]*vertexToken)}

func vertexAccessToken(ctx context.Context, client *http.Client, raw string, account vertexAccount) (string, error) {
	fingerprint := sha256.Sum256([]byte(raw))
	vertexTokens.Lock()
	token := vertexTokens.entries[fingerprint]
	if token == nil {
		token = &vertexToken{lock: make(chan struct{}, 1)}
		if len(vertexTokens.entries) >= 128 {
			for key := range vertexTokens.entries {
				delete(vertexTokens.entries, key)
				break
			}
		}
		vertexTokens.entries[fingerprint] = token
	}
	vertexTokens.Unlock()

	select {
	case token.lock <- struct{}{}:
		defer func() { <-token.lock }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if time.Now().Before(token.refresh) {
		return token.value, token.failed
	}
	value, expires, err := mintVertexToken(ctx, client, account)
	if err != nil {
		if ctx.Err() == nil {
			token.value, token.failed, token.refresh = "", err, time.Now().Add(time.Second)
		}
		return "", err
	}
	token.value, token.failed = value, nil
	token.refresh = time.Now().Add(expires - min(5*time.Minute, expires/10))
	return value, nil
}

func mintVertexToken(ctx context.Context, client *http.Client, account vertexAccount) (string, time.Duration, error) {
	invalid := vertexHTTPError{http.StatusUnauthorized, "Vertex AI 服务账号 JSON 无效"}
	block, _ := pem.Decode([]byte(account.PrivateKey))
	if account.Type != "service_account" || account.Email == "" || block == nil {
		return "", 0, invalid
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return "", 0, invalid
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return "", 0, invalid
	}
	now := time.Now().Unix()
	claims, _ := json.Marshal(map[string]any{
		"iss": account.Email, "scope": "https://www.googleapis.com/auth/cloud-platform",
		"aud": vertexTokenURL, "iat": now, "exp": now + 3600,
	})
	encode := base64.RawURLEncoding.EncodeToString
	assertion := encode([]byte(`{"alg":"RS256","typ":"JWT"}`)) + "." + encode(claims)
	digest := sha256.Sum256([]byte(assertion))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		return "", 0, invalid
	}
	values := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {assertion + "." + encode(signature)}}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, vertexTokenURL, strings.NewReader(values.Encode()))
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := client.Do(req)
	if err != nil {
		return "", 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		status := resp.StatusCode
		if status == http.StatusBadRequest {
			var result struct {
				Code string `json:"error"`
			}
			if json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&result) == nil && result.Code == "invalid_grant" {
				status = http.StatusUnauthorized
			}
		}
		return "", 0, vertexHTTPError{status, "Vertex AI 服务账号换取 OAuth 令牌失败"}
	}
	var data struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&data); err != nil || data.AccessToken == "" || data.ExpiresIn <= 0 || data.ExpiresIn > 86400 {
		return "", 0, errors.New("Vertex AI 返回的 OAuth 令牌无效")
	}
	return data.AccessToken, time.Duration(data.ExpiresIn) * time.Second, nil
}
