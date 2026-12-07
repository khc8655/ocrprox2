package admin

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/khc8655/llmproxy2/internal/auth"
	"github.com/khc8655/llmproxy2/internal/config"
)

func TestReportableAccessURL(t *testing.T) {
	const pass = "test-admin-password"
	local, err := config.NewLocalSource(t.TempDir(), pass)
	if err != nil {
		t.Fatal(err)
	}
	s := NewServer(auth.NewAuthenticator("test-client-key", pass), local, nil, nil)
	request := func(origin string, authorized bool) {
		r := httptest.NewRequest(http.MethodGet, "/api/config", nil)
		r.Header.Set(accessOriginHeader, origin)
		if authorized {
			r.Header.Set("Authorization", "Bearer "+pass)
		}
		s.handleConfig(httptest.NewRecorder(), r)
	}
	request("https://untrusted.example.net", false)
	if s.AccessURL() != "" {
		t.Fatal("unauthenticated origin was accepted")
	}
	request("https://node.example.net:8443", true)
	for _, origin := range []string{
		"https://node.example.net?key=secret",
		"https://user:pass@node.example.net",
		"https://node.example.net/v1/completions",
		"https://node.example.net/v1#secret",
		"http://[::1]:8080",
		"http://localhost:8080",
	} {
		request(origin, true)
	}
	if got := s.AccessURL(); got != "https://node.example.net:8443/v1" {
		t.Fatalf("reported address = %q", got)
	}
	s.SetAccessURL("http://[2001:db8::1]:8787/v1/")
	request("https://different.example.net", true)
	if got := s.AccessURL(); got != "http://[2001:db8::1]:8787/v1" {
		t.Fatalf("deployment override = %q", got)
	}
}
