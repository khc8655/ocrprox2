package scheduler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/khc8655/llmproxy2/internal/adapters"
)

// maxReplyBytes bounds a reply held whole, so that an upstream which never stops
// cannot fill memory. A longer reply fails; it is never handed over cut short.
// A variable so that tests can lower it.
var maxReplyBytes = 64 << 20

// oversizeReply is what the client is told. No other source is asked and the key
// is not cooled: the same request would produce the same length again.
func oversizeReply() []byte {
	return []byte(fmt.Sprintf(`{"error":{"message":%q,"type":"upstream_error"}}`, adapters.ErrReplyTooLarge.Error()))
}

func isOversize(err error) bool { return errors.Is(err, adapters.ErrReplyTooLarge) }

func readReply(r io.Reader) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(r, int64(maxReplyBytes)+1))
	if err == nil && len(body) > maxReplyBytes {
		return nil, adapters.ErrReplyTooLarge
	}
	return body, err
}

// usageFields decodes only the members usage accounting reads, so that a large
// reply's vectors are not expanded into maps just to count its tokens.
func usageFields(body []byte) (map[string]any, bool) {
	var v struct {
		Object     any `json:"object"`
		Type       any `json:"type"`
		Usage      any `json:"usage"`
		Choices    any `json:"choices"`
		Response   any `json:"response"`
		Message    any `json:"message"`
		Delta      any `json:"delta"`
		StopReason any `json:"stop_reason"`
	}
	if json.Unmarshal(body, &v) != nil {
		return nil, false
	}
	fields := map[string]any{}
	for name, value := range map[string]any{"object": v.Object, "type": v.Type, "usage": v.Usage, "choices": v.Choices,
		"response": v.Response, "message": v.Message, "delta": v.Delta, "stop_reason": v.StopReason} {
		if value != nil {
			fields[name] = value
		}
	}
	return fields, true
}
