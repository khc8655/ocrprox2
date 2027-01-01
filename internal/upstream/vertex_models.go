package upstream

import (
	"slices"
	"strings"
)

// The Gemini models each Vertex AI location serves, as magpie lists them
// (commit 0de610722, internal/provider). Google lists no models to an API
// key. The Hub keeps the same lists in edgeone-hub/lib/models.js.
var (
	vertexGlobalModels = []string{
		"gemini-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon",
		"gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite",
		"gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools", "gemini-3.1-flash-lite", "gemini-3-flash-preview",
		"gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite",
	}
	vertexMultiRegionModels = []string{
		"gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon",
		"gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite",
		"gemini-3.1-flash-lite",
	}
	vertexRegionModels = []string{"gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"}
)

// VertexModels is what a location serves; an empty location is global.
func VertexModels(location string) []string {
	switch location {
	case "", "global":
		return slices.Clone(vertexGlobalModels)
	case "us":
		return append([]string{"gemini-helium"}, vertexMultiRegionModels...)
	case "eu":
		return slices.Clone(vertexMultiRegionModels)
	}
	return slices.Clone(vertexRegionModels)
}

// vertexLocation is the location a project path names.
func vertexLocation(path string) string {
	_, location, _ := strings.Cut(path, "/locations/")
	location, _, _ = strings.Cut(location, "/")
	return location
}

// vertexProbeModel is one the location serves, to check a credential with.
func vertexProbeModel(location string) string {
	switch location {
	case "", "global", "us", "eu":
		return "gemini-3.8-flash"
	}
	return "gemini-2.5-flash"
}
