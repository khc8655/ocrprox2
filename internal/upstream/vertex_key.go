package upstream

import (
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/khc8655/llmproxy2/internal/types"
)

var vertexLocationID = regexp.MustCompile(`^[a-z]+(-[a-z0-9]+)*$`)

// VertexKeyTarget points a Vertex request at the project its key belongs to,
// and returns the base address to pass to Do. A key that names no project, and
// any address that is not Google's, stays as it is.
func VertexKeyTarget(req *http.Request, baseURL string, key *types.KeyEntry) (*http.Request, string) {
	if key == nil || !(IsVertexExpress(baseURL) || IsVertexProject(baseURL)) {
		return req, baseURL
	}
	project, location := strings.TrimSpace(key.ProjectID), strings.TrimSpace(key.Location)
	if project == "" {
		return req, baseURL
	}
	// The location becomes part of the host name, so anything else is refused
	// the key: it goes to global, where Google rejects what does not exist.
	if !vertexLocationID.MatchString(location) {
		location = "global"
	}
	old := vertexURL(baseURL)
	rest, ok := strings.CutPrefix(req.URL.Path, old.Path)
	if !ok {
		return req, baseURL
	}
	base := &url.URL{Scheme: "https", Host: vertexHost(location), Path: "/v1/projects/" + project + "/locations/" + location}
	if strings.HasSuffix(old.Path, "/endpoints/openapi") {
		base.Path += "/endpoints/openapi"
	}
	moved := req.Clone(req.Context())
	target := *base
	target.Path += rest
	target.RawQuery = req.URL.RawQuery
	moved.URL, moved.Host = &target, target.Host
	return moved, base.String()
}

func vertexHost(location string) string {
	switch location {
	case "global":
		return "aiplatform.googleapis.com"
	case "us", "eu":
		return "aiplatform." + location + ".rep.googleapis.com"
	}
	return location + "-aiplatform.googleapis.com"
}
