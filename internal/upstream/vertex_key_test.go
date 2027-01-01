package upstream

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestEachVertexKeyGoesToItsOwnProject(t *testing.T) {
	const express = "https://aiplatform.googleapis.com/v1"
	const global = "https://aiplatform.googleapis.com/v1/projects/shared-project/locations/global"
	for _, tc := range []struct {
		name, base, project, location, want string
	}{
		{"no project keeps the provider address", express, "", "", express},
		{"project on the express address", express, "proj-a", "", "https://aiplatform.googleapis.com/v1/projects/proj-a/locations/global"},
		{"multi-region", express, "proj-a", "us", "https://aiplatform.us.rep.googleapis.com/v1/projects/proj-a/locations/us"},
		{"region replaces the provider's project", global, "proj-b", "europe-west4", "https://europe-west4-aiplatform.googleapis.com/v1/projects/proj-b/locations/europe-west4"},
		{"compatible endpoint stays one", global + "/endpoints/openapi", "proj-b", "", "https://aiplatform.googleapis.com/v1/projects/proj-b/locations/global/endpoints/openapi"},
		{"a location cannot name another host", express, "proj-a", "evil.example/x", "https://aiplatform.googleapis.com/v1/projects/proj-a/locations/global"},
		{"other addresses are left alone", "https://api.example.com/v1", "proj-a", "us", "https://api.example.com/v1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var sent string
			client := &http.Client{Transport: vertexTestTransport(func(r *http.Request) (*http.Response, error) {
				sent = r.URL.String()
				reply := `{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}`
				return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(reply))}, nil
			})}
			req, err := http.NewRequest(http.MethodPost, tc.base+"/chat/completions", strings.NewReader(`{"model":"gemini-3.8-flash","messages":[{"role":"user","content":"hi"}]}`))
			if err != nil {
				t.Fatal(err)
			}
			req, base := VertexKeyTarget(req, tc.base, &types.KeyEntry{ProjectID: tc.project, Location: tc.location})
			if base != tc.want {
				t.Fatalf("base = %s, want %s", base, tc.want)
			}
			resp, err := Do(client, req, base, "synthetic-key")
			if err != nil || resp.StatusCode != 200 {
				t.Fatalf("%v %v", resp, err)
			}
			suffix := "/publishers/google/models/gemini-3.8-flash:generateContent"
			if !IsVertexNative(base) {
				suffix = "/chat/completions"
			}
			if sent != tc.want+suffix {
				t.Fatalf("sent to %s", sent)
			}
		})
	}
}
