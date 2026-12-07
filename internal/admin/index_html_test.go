package admin

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAdminHTMLRevalidation(t *testing.T) {
	t.Setenv("LLMPROXY_ADMIN_HTML_DEV", "")
	mux := http.NewServeMux()
	mux.HandleFunc("GET /admin", (&Server{}).handleIndexHTML)
	request := func(method, accept, match string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/admin", nil)
		req.Header.Set("Accept-Encoding", accept)
		req.Header.Set("If-None-Match", match)
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		return res
	}

	plain := request(http.MethodGet, "", "")
	compressed := request(http.MethodGet, "br, gzip;q=0.5", "")
	if plain.Code != 200 || compressed.Code != 200 || compressed.Header().Get("Content-Encoding") != "gzip" ||
		compressed.Header().Get("Vary") != "Accept-Encoding" || compressed.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("unexpected admin response (%d, %d; gzip headers %v)", plain.Code, compressed.Code, compressed.Header())
	}
	decoder, err := gzip.NewReader(compressed.Body)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(decoder)
	_ = decoder.Close()
	if err != nil || !bytes.Equal(body, plain.Body.Bytes()) || !bytes.Contains(body, []byte(`window.__HOST_KIND__="full"`)) {
		t.Fatal("gzip and identity must serve the same Full console")
	}

	etag := compressed.Header().Get("ETag")
	if etag == "" || etag == plain.Header().Get("ETag") {
		t.Fatal("encoded representations must have distinct validators")
	}
	if res := request(http.MethodGet, "gzip", `"previous", W/`+etag); res.Code != http.StatusNotModified || res.Body.Len() != 0 {
		t.Fatalf("matching gzip validator returned %d", res.Code)
	}
	if res := request(http.MethodGet, "*, gzip;q=0", etag); res.Code != 200 || res.Header().Get("Content-Encoding") != "" {
		t.Fatalf("gzip opt-out returned %d and encoding %q", res.Code, res.Header().Get("Content-Encoding"))
	}
	if res := request(http.MethodHead, "gzip", ""); res.Body.Len() != 0 || res.Header().Get("ETag") != etag {
		t.Fatal("HEAD must send the gzip validator with no body")
	}
}
