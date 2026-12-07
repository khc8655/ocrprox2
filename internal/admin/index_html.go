package admin

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type adminHTML struct {
	body, gzipBody []byte
	etag, gzipETag string
}

var adminPage = sync.OnceValue(func() adminHTML {
	page := adminHTML{body: injectHostKind(embeddedIndexHTML)}
	page.etag = htmlETag(page.body)

	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	_, _ = writer.Write(page.body)
	_ = writer.Close()
	page.gzipBody = compressed.Bytes()
	page.gzipETag = htmlETag(page.gzipBody)
	return page
})

func htmlETag(body []byte) string {
	return fmt.Sprintf("\"%x\"", sha256.Sum256(body))
}

// Explicit gzip preferences override the wildcard, including a refusal at q=0.
func acceptsAdminGzip(header string) bool {
	wildcard := false
	for _, entry := range strings.Split(header, ",") {
		encoding, parameters, _ := strings.Cut(entry, ";")
		encoding = strings.ToLower(strings.TrimSpace(encoding))
		if encoding != "gzip" && encoding != "*" {
			continue
		}
		allowed := true
		for _, param := range strings.Split(parameters, ";") {
			name, value, _ := strings.Cut(param, "=")
			if strings.EqualFold(strings.TrimSpace(name), "q") {
				quality, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
				allowed = err == nil && quality > 0 && quality <= 1
			}
		}
		if encoding == "gzip" {
			return allowed
		}
		wildcard = allowed
	}
	return wildcard
}

func (s *Server) handleIndexHTML(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/", "/admin", "/admin/":
	default:
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if os.Getenv("LLMPROXY_ADMIN_HTML_DEV") == "1" {
		if data, err := os.ReadFile("shared/admin/dist/index.html"); err == nil && len(data) > 0 {
			w.Header().Set("Cache-Control", "no-store")
			http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(injectHostKind(data)))
			return
		}
	}
	page := adminPage()
	body, etag := page.body, page.etag
	if acceptsAdminGzip(strings.Join(r.Header.Values("Accept-Encoding"), ",")) {
		body, etag = page.gzipBody, page.gzipETag
		w.Header().Set("Content-Encoding", "gzip")
	}
	w.Header().Add("Vary", "Accept-Encoding")
	w.Header().Set("Cache-Control", "no-cache")
	query := r.URL.Query()
	if query.Has("key") || query.Has("token") || query.Has("password") {
		w.Header().Set("Cache-Control", "no-store")
	} else {
		w.Header().Set("ETag", etag)
	}
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(body))
}
