package upstream

import (
	"io"
	"net/http"
	"testing"
)

type brokenBody struct{}

func (brokenBody) Read([]byte) (int, error) { panic("zz broken body") }
func (brokenBody) Close() error             { return nil }

func TestBrokenVertexReplyEndsTheRequestOnly(t *testing.T) {
	for _, stream := range []bool{false, true} {
		resp := vertexChatResponse(&http.Response{Body: brokenBody{}, Header: http.Header{}}, "m", stream, 1)
		if _, err := io.ReadAll(resp.Body); err == nil {
			t.Fatalf("stream=%v: the broken reply read as complete", stream)
		}
		_ = resp.Body.Close()
	}
}
