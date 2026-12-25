package admin

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/khc8655/llmproxy2/internal/upstream"
)

const UpdateRepo = "khc8655/ocrprox2"
const defaultGitHubRepo = UpdateRepo

// osExecutable is os.Executable as a package var so tests can point the upgrade
// staging path at a fixture (see TestSystemUpgrade_StagingPermissionHint).
var osExecutable = os.Executable

func (s *Server) systemRepo() string {
	if r := strings.TrimSpace(os.Getenv("LLMPROXY_GITHUB_REPO")); r != "" {
		return r
	}
	if r := strings.TrimSpace(os.Getenv("GITHUB_REPO")); r != "" {
		return r
	}
	return defaultGitHubRepo
}

func (s *Server) systemBuildInfo() (ver, semver, commit string) {
	ver = strings.TrimSpace(s.buildVersion)
	semver = strings.TrimSpace(s.buildSemver)
	commit = strings.TrimSpace(s.buildCommit)
	if ver == "" {
		ver = "dev"
	}
	if semver == "" {
		semver = ver
	}
	if commit == "" {
		commit = "unknown"
	}
	return ver, semver, commit
}

func (s *Server) handleSystemVersion(w http.ResponseWriter, r *http.Request) {
	if !s.checkAuth(w, r) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	ver, semver, commit := s.systemBuildInfo()
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":              true,
		"current_version": ver,
		"semver":          semver,
		"commit":          commit,
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"repo":            s.systemRepo(),
		"github_mirror":   s.githubMirror(),
	})
}

type ghReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
}

type ghLatestRelease struct {
	TagName     string           `json:"tag_name"`
	Name        string           `json:"name"`
	Body        string           `json:"body"`
	PublishedAt string           `json:"published_at"`
	HTMLURL     string           `json:"html_url"`
	Assets      []ghReleaseAsset `json:"assets"`
}

func (s *Server) fetchLatestRelease(r *http.Request) (*ghLatestRelease, error) {
	base := strings.TrimRight(s.updateAPIBase, "/")
	if base == "" {
		base = "https://api.github.com"
	}
	url := fmt.Sprintf("%s/repos/%s/releases/latest", base, s.systemRepo())
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "llmproxy2-updater")

	client := s.httpClient
	if client == nil {
		client = upstream.DefaultClient(12*time.Second, s.allowPrivate)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("release server HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var rel ghLatestRelease
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return nil, err
	}
	return &rel, nil
}

// latestRelease asks the releases API, and reads version.json through the mirror
// when acceleration is on and the API cannot be reached.
func (s *Server) latestRelease(r *http.Request) (*ghLatestRelease, error) {
	rel, err := s.fetchLatestRelease(r)
	mirror := s.githubMirror()
	if err == nil || mirror == "" {
		return rel, err
	}
	client := s.httpClient
	if client == nil {
		client = upstream.DefaultClient(12*time.Second, s.allowPrivate)
	}
	return s.releaseFromVersionFile(r, client, mirror, fmt.Sprintf("llmproxy-%s-%s", runtime.GOOS, runtime.GOARCH))
}

func (s *Server) handleSystemCheckUpdate(w http.ResponseWriter, r *http.Request) {
	if !s.checkAuth(w, r) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	ver, semver, commit := s.systemBuildInfo()
	checkedAt := time.Now().Format("2006-01-02 15:04:05")

	rel, err := s.latestRelease(r)
	if err != nil {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":              true,
			"network_error":   true,
			"current_version": ver,
			"semver":          semver,
			"commit":          commit,
			"error":           err.Error(),
			"checked_at":      checkedAt,
		})
		return
	}

	latest := strings.TrimSpace(rel.TagName)
	normLatest := strings.TrimPrefix(latest, "v")
	normVer := strings.TrimPrefix(ver, "v")
	normSemver := strings.TrimPrefix(semver, "v")
	hasUpdate := latest != "" && normLatest != normVer && normLatest != normSemver

	binName := fmt.Sprintf("llmproxy-%s-%s", runtime.GOOS, runtime.GOARCH)
	var downloadURL, checksumURL string
	for _, a := range rel.Assets {
		if a.Name == binName {
			downloadURL = a.BrowserDownloadURL
		} else if a.Name == "SHA256SUMS" {
			checksumURL = a.BrowserDownloadURL
		}
	}

	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":              true,
		"current_version": ver,
		"semver":          semver,
		"commit":          commit,
		"latest_version":  latest,
		"has_update":      hasUpdate,
		"title":           rel.Name,
		"release_date":    rel.PublishedAt,
		"notes":           rel.Body,
		"html_url":        rel.HTMLURL,
		"download_url":    downloadURL,
		"checksum_url":    checksumURL,
		"binary_name":     binName,
		"checked_at":      checkedAt,
	})
}

func (s *Server) handleSystemUpgrade(w http.ResponseWriter, r *http.Request) {
	if !s.checkAuth(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	rel, err := s.latestRelease(r)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "failed to fetch latest release: " + err.Error()})
		return
	}

	binName := fmt.Sprintf("llmproxy-%s-%s", runtime.GOOS, runtime.GOARCH)
	var downloadURL, checksumURL string
	for _, a := range rel.Assets {
		if a.Name == binName {
			downloadURL = a.BrowserDownloadURL
		} else if a.Name == "SHA256SUMS" {
			checksumURL = a.BrowserDownloadURL
		}
	}
	if downloadURL == "" {
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": fmt.Sprintf("release asset %s not found", binName)})
		return
	}

	client := s.httpClient
	if client == nil {
		client = upstream.DefaultClient(120*time.Second, s.allowPrivate)
	}

	// SEC-05: Mandatory fail-closed SHA256SUMS verification BEFORE downloading or staging binary.
	if checksumURL == "" {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "missing or unverifiable SHA256SUMS for release asset"})
		return
	}
	mirror := s.githubMirror()
	sumSources := []string{checksumURL}
	for _, candidate := range githubURLs(checksumURL, mirror) {
		if candidate != checksumURL {
			sumSources = append(sumSources, candidate)
		}
	}
	var sumBytes []byte
	checksumFrom := ""
	for i, source := range sumSources {
		// The official address gets a short wait when a mirror can stand in.
		ctx, cancel := r.Context(), context.CancelFunc(func() {})
		if i == 0 && len(sumSources) > 1 {
			ctx, cancel = context.WithTimeout(ctx, 15*time.Second)
		}
		body, err := fetchSmall(ctx, client, source)
		cancel()
		if err == nil {
			sumBytes, checksumFrom = body, source
			break
		}
	}
	if checksumFrom == "" {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "missing or unverifiable SHA256SUMS for release asset"})
		return
	}
	expectedSHA := ""
	for _, line := range strings.Split(string(sumBytes), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && strings.TrimPrefix(fields[1], "*") == binName {
			cand := strings.ToLower(strings.TrimSpace(fields[0]))
			if len(cand) == 64 {
				if _, hexErr := hex.DecodeString(cand); hexErr == nil {
					expectedSHA = cand
				}
			}
			break
		}
	}
	if expectedSHA == "" {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "missing or unverifiable SHA256SUMS for release asset"})
		return
	}

	exePath, err := osExecutable()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "resolve executable path: " + err.Error()})
		return
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}

	tmpPath := exePath + ".upgrade.tmp"
	actualSHA, status, problem := "", 0, ""
	for _, source := range githubURLs(downloadURL, mirror) {
		actualSHA, status, problem = downloadVerified(r.Context(), client, source, tmpPath, expectedSHA)
		if problem == "" || status == http.StatusForbidden {
			break
		}
	}
	if problem != "" {
		_ = os.Remove(tmpPath)
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": problem})
		return
	}

	if err := os.Rename(tmpPath, exePath); err != nil {
		_ = os.Remove(tmpPath)
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "atomic replace failed: " + err.Error()})
		return
	}

	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":             true,
		"upgrading":      true,
		"target_version": rel.TagName,
		"sha256":         actualSHA,
		"checksum_from":  checksumFrom,
		"message":        fmt.Sprintf("已替换二进制至 %s，服务正在平滑重启生效...", rel.TagName),
	})

	go restartSelf(500 * time.Millisecond)
}

// restartSelf is a variable so a test can complete an upgrade without exiting.
var restartSelf = func(after time.Duration) {
	time.Sleep(after)
	if p, err := os.FindProcess(os.Getpid()); err == nil {
		_ = p.Signal(syscall.SIGTERM)
	}
}

func fetchSmall(ctx context.Context, client *http.Client, source string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, source, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 1<<20))
}

// downloadVerified stages source at tmpPath. A non-empty problem comes with the
// status to answer; 403 means the staging file itself cannot be written.
func downloadVerified(ctx context.Context, client *http.Client, source, tmpPath, expectedSHA string) (sum string, status int, problem string) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, source, nil)
	if err != nil {
		return "", http.StatusInternalServerError, err.Error()
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", http.StatusBadGateway, "download binary failed: " + err.Error()
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", http.StatusBadGateway, fmt.Sprintf("download HTTP %d", resp.StatusCode)
	}

	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		// The service runs unprivileged (llmproxy user) while /usr/local/bin is root-owned.
		// Fresh installs pre-create the staging file owned by the run user and grant
		// ReadWritePaths on the unit; older installs got neither. Point the operator at
		// the CLI path, which runs as an admin and needs no such setup.
		hint := "cannot write executable staging file: " + err.Error()
		if strings.Contains(strings.ToLower(err.Error()), "permission denied") {
			hint += "（服务用户对二进制目录无写权限：重跑一次 install.sh 可自动修复暂存文件属主；或改用 llmproxy-ctl upgrade）"
		}
		return "", http.StatusForbidden, hint
	}

	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(resp.Body, 128<<20))
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil || written < 1024 {
		return "", http.StatusBadGateway, "failed writing downloaded binary"
	}
	sum = hex.EncodeToString(hasher.Sum(nil))
	if sum != expectedSHA {
		return "", http.StatusBadGateway, fmt.Sprintf("sha256 mismatch: expected %s, got %s", expectedSHA, sum)
	}
	return sum, 0, ""
}

func (s *Server) handleSystemRestart(w http.ResponseWriter, r *http.Request) {
	if !s.checkAuth(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":      true,
		"message": "服务正在发送平滑重启信号 (SIGTERM)...",
	})

	go func() {
		time.Sleep(400 * time.Millisecond)
		if p, err := os.FindProcess(os.Getpid()); err == nil {
			_ = p.Signal(syscall.SIGTERM)
		}
	}()
}
