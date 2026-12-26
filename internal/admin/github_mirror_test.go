package admin

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/auth"
	"github.com/khc8655/llmproxy2/internal/config"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// GitHub itself is unreachable; the first mirror serves a stale binary and the
// second one the real release.
func TestUpgradeThroughMirrorWhenGitHubIsUnreachable(t *testing.T) {
	binName := fmt.Sprintf("llmproxy-%s-%s", runtime.GOOS, runtime.GOARCH)
	binary := bytes.Repeat([]byte("n"), 4096)
	sums := fmt.Sprintf("%x  %s\n", sha256.Sum256(binary), binName)

	dir := t.TempDir()
	exe := filepath.Join(dir, "llmproxy")
	if err := os.WriteFile(exe, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	oldExe, oldRestart := osExecutable, restartSelf
	restarted := make(chan struct{}, 1)
	osExecutable = func() (string, error) { return exe, nil }
	restartSelf = func(time.Duration) { restarted <- struct{}{} }
	defer func() { osExecutable, restartSelf = oldExe, oldRestart }()

	localSrc, err := config.NewLocalSource(dir, "pass")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(auth.NewAuthenticator("sk-init", "adminpass"), localSrc, nil, nil)
	srv.SetGithubMirrorFile(filepath.Join(dir, "github_mirror"))

	var asked []string
	srv.SetHTTPClient(&http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		target := r.URL.String()
		asked = append(asked, target)
		body := func(b string) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(b))}, nil
		}
		if !strings.HasPrefix(target, "https://gh-proxy.com/") && !strings.HasPrefix(target, "https://hk.gh-proxy.org/") {
			return nil, errors.New("unreachable")
		}
		switch {
		case strings.HasSuffix(target, "/version.json"):
			return body(`{"version":"v99999999-01"}`)
		case strings.HasSuffix(target, "/SHA256SUMS"):
			return body(sums)
		case strings.HasPrefix(target, "https://hk.gh-proxy.org/"):
			return body(strings.Repeat("s", 4096))
		default:
			return body(string(binary))
		}
	})})

	call := func(path, payload string) (int, map[string]any) {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(payload))
		req.Header.Set("Authorization", "Bearer adminpass")
		rec := httptest.NewRecorder()
		if path == "/api/admin/system/mirror" {
			srv.handleSystemMirror(rec, req)
		} else {
			srv.handleSystemUpgrade(rec, req)
		}
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}

	// Off: only the official addresses are asked and the upgrade fails.
	if code, _ := call("/api/admin/system/upgrade", ""); code == http.StatusOK {
		t.Fatal("upgrade succeeded without acceleration")
	}
	if slices.ContainsFunc(asked, func(u string) bool { return !strings.HasPrefix(u, "https://api.github.com/") }) {
		t.Fatalf("asked a mirror while off: %v", asked)
	}

	if code, out := call("/api/admin/system/mirror", `{"enabled":true}`); code != 200 || out["github_mirror"] != "https://hk.gh-proxy.org" {
		t.Fatalf("enable: %d %v", code, out)
	}
	code, out := call("/api/admin/system/upgrade", "")
	if code != http.StatusOK || out["ok"] != true {
		t.Fatalf("upgrade: %d %v\n%s", code, out, strings.Join(asked, "\n"))
	}
	if got, _ := os.ReadFile(exe); !bytes.Equal(got, binary) {
		t.Fatal("binary not replaced by the verified download")
	}
	if from, _ := out["checksum_from"].(string); !strings.HasPrefix(from, "https://hk.gh-proxy.org/") {
		t.Fatalf("checksum_from = %q", from)
	}
	<-restarted

	if code, out := call("/api/admin/system/mirror", `{"enabled":false}`); code != 200 || out["github_mirror"] != "" || srv.githubMirror() != "" {
		t.Fatalf("disable: %d %v", code, out)
	}
}

func TestGithubURLsLeaveOtherHostsAlone(t *testing.T) {
	for _, raw := range []string{"http://127.0.0.1:1/asset", "https://api.github.com/repos/a/b"} {
		if got := githubURLs(raw, "https://gh-proxy.com"); len(got) != 1 || got[0] != raw {
			t.Fatalf("%s -> %v", raw, got)
		}
	}
}

type stalledBody struct{ ctx context.Context }

func (b stalledBody) Read([]byte) (int, error) { <-b.ctx.Done(); return 0, b.ctx.Err() }
func (b stalledBody) Close() error             { return nil }

func TestDownloadGivesUpOnAStalledSource(t *testing.T) {
	old := downloadStallWindow
	downloadStallWindow = 30 * time.Millisecond
	defer func() { downloadStallWindow = old }()

	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: stalledBody{r.Context()}}, nil
	})}
	_, status, problem := downloadVerified(context.Background(), client, "https://hk.gh-proxy.org/x", filepath.Join(t.TempDir(), "bin"), "00")
	if status != http.StatusBadGateway || !strings.Contains(problem, "下载停滞") {
		t.Fatalf("%d %q", status, problem)
	}
}

// The binary download must not inherit the console's 15s client.
func TestDownloadClientHasNoTotalTimeout(t *testing.T) {
	s := NewServer(nil, nil, nil, nil)
	for _, allow := range []bool{false, true} {
		s.SetAllowPrivate(allow)
		if got := s.downloadClient().Timeout; got != 0 {
			t.Fatalf("allowPrivate=%v: total timeout %v", allow, got)
		}
	}
	injected := &http.Client{Timeout: time.Second}
	s.SetHTTPClient(injected)
	if s.downloadClient() != injected {
		t.Fatal("an injected client must be used")
	}
}
