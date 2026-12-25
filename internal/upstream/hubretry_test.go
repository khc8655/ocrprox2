package upstream

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDoHubRetriesPlatformFailures(t *testing.T) {
	cases := []struct {
		name      string
		statuses  []int
		wantCalls int
		wantCode  int
	}{
		{"recovers after 545", []int{545, 200}, 2, 200},
		{"gives up", []int{545, 545, 545, 545, 545}, hubAttempts, 545},
		{"keeps auth errors", []int{401, 200}, 1, 401},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			var bodies []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				bodies = append(bodies, string(raw))
				w.WriteHeader(tc.statuses[calls])
				calls++
			}))
			defer srv.Close()

			req, err := http.NewRequest(http.MethodPost, srv.URL, strings.NewReader(`{"provider":"p"}`))
			if err != nil {
				t.Fatal(err)
			}
			resp, err := DoHub(srv.Client(), req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if calls != tc.wantCalls || resp.StatusCode != tc.wantCode {
				t.Fatalf("calls=%d code=%d, want %d %d", calls, resp.StatusCode, tc.wantCalls, tc.wantCode)
			}
			for _, body := range bodies {
				if body != `{"provider":"p"}` {
					t.Fatalf("body not replayed: %q", bodies)
				}
			}
		})
	}
}
