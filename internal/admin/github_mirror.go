package admin

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// A node that cannot reach GitHub downloads releases through a mirror prefix
// placed before the github.com URL. The prefix lives in a small file beside the
// config, which install.sh and llmproxy-ctl read as well.

var fallbackGithubMirrors = []string{"https://hk.gh-proxy.org", "https://gh-proxy.com"}

var githubMirrorPattern = regexp.MustCompile(`^https?://[A-Za-z0-9._~:/-]+$`)

// SetGithubMirrorFile sets where the mirror prefix is kept.
func (s *Server) SetGithubMirrorFile(path string) { s.githubMirrorFile = path }

// githubMirror returns the configured prefix, "" when acceleration is off.
func (s *Server) githubMirror() string {
	raw, err := os.ReadFile(s.githubMirrorFile)
	if err != nil {
		return ""
	}
	line, _, _ := strings.Cut(string(raw), "\n")
	line = strings.TrimRight(strings.TrimSpace(line), "/")
	if !githubMirrorPattern.MatchString(line) {
		return ""
	}
	return line
}

func (s *Server) setGithubMirror(prefix string) error {
	if s.githubMirrorFile == "" {
		return fmt.Errorf("mirror setting is not available")
	}
	if prefix == "" {
		if err := os.Remove(s.githubMirrorFile); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	// Written by the installer as root, so replace rather than overwrite.
	tmp, err := os.CreateTemp(filepath.Dir(s.githubMirrorFile), "github_mirror-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(prefix + "\n")
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Chmod(tmp.Name(), 0o644)
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), s.githubMirrorFile)
}

func (s *Server) handleSystemMirror(w http.ResponseWriter, r *http.Request) {
	if !s.checkAuth(w, r) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "invalid_request"})
		return
	}
	prefix := ""
	if req.Enabled {
		// Keep a custom mirror chosen at install time.
		if prefix = s.githubMirror(); prefix == "" {
			prefix = fallbackGithubMirrors[0]
		}
	}
	if err := s.setGithubMirror(prefix); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "save mirror setting: " + err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "github_mirror": prefix})
}

// githubURLs lists where to fetch a GitHub file, in order. Without a mirror, or
// for a URL that is not on GitHub, that is the URL itself.
func githubURLs(raw, mirror string) []string {
	u, err := url.Parse(raw)
	if mirror == "" || err != nil {
		return []string{raw}
	}
	host := strings.ToLower(u.Hostname())
	if host != "github.com" && !strings.HasSuffix(host, ".githubusercontent.com") {
		return []string{raw}
	}
	var out []string
	for _, prefix := range append([]string{mirror}, fallbackGithubMirrors...) {
		if candidate := prefix + "/" + raw; !slices.Contains(out, candidate) {
			out = append(out, candidate)
		}
	}
	return append(out, raw)
}

// releaseFromVersionFile stands in for the releases API, which mirrors do not
// proxy: the version comes from the repository's version.json and the assets
// from the latest-download URLs.
func (s *Server) releaseFromVersionFile(r *http.Request, client *http.Client, mirror, binName string) (*ghLatestRelease, error) {
	repo := s.systemRepo()
	lastErr := fmt.Errorf("version.json unavailable")
	for _, target := range githubURLs("https://raw.githubusercontent.com/"+repo+"/main/version.json", mirror) {
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
		if err != nil {
			return nil, err
		}
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		var file struct {
			Version     string `json:"version"`
			Title       string `json:"title"`
			ReleaseDate string `json:"release_date"`
		}
		err = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&file)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || err != nil || file.Version == "" {
			lastErr = fmt.Errorf("version.json HTTP %d", resp.StatusCode)
			continue
		}
		base := "https://github.com/" + repo + "/releases/latest/download/"
		return &ghLatestRelease{
			TagName: file.Version, Name: file.Title, PublishedAt: file.ReleaseDate,
			HTMLURL: "https://github.com/" + repo + "/releases/latest",
			Assets: []ghReleaseAsset{
				{Name: binName, BrowserDownloadURL: base + binName},
				{Name: "SHA256SUMS", BrowserDownloadURL: base + "SHA256SUMS"},
			},
		}, nil
	}
	return nil, lastErr
}
