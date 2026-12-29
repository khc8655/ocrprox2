package scheduler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"runtime/debug"
	"strings"
	"sync"
	"time"
)

const (
	firstKeepaliveDelay     = 3 * time.Second
	activeKeepaliveInterval = 15 * time.Second
	responsesLifecycleDelay = 4 * time.Minute
	anthropicPingInterval   = time.Minute
)

// streamReply owns the downstream writer from the first upstream attempt until
// streaming finishes. A comment can commit the HTTP status without committing
// to any upstream. The dispatch loop alone decides when to switch sources.
type streamReply struct {
	w     http.ResponseWriter
	flush http.Flusher
	stop  func()

	mu            sync.Mutex
	committed     bool
	started       bool
	anthropic     bool
	wroteUpstream bool
	lastPing      time.Time
	lastWrite     time.Time
	tail          [3]byte
}

func newStreamReply(ctx context.Context, w http.ResponseWriter, interval time.Duration) *streamReply {
	r := &streamReply{w: w, lastWrite: time.Now(), stop: func() {}}
	r.flush, _ = w.(http.Flusher)
	if r.flush == nil {
		return r
	}
	first, held, active := firstKeepaliveDelay, KeepaliveInterval, activeKeepaliveInterval
	if interval > 0 {
		first, held, active = interval, interval, interval
	}
	done := make(chan struct{})
	watchCtx, cancel := context.WithCancel(ctx)
	r.stop = func() {
		cancel()
		<-done
	}
	go func() {
		defer close(done)
		defer func() {
			if p := recover(); p != nil {
				log.Printf("scheduler: keeping a stream alive broke: %v\n%s", p, debug.Stack())
			}
		}()
		timer := time.NewTimer(first)
		defer timer.Stop()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-timer.C:
				delay, err := r.keepalive(first, held, active)
				if err != nil {
					return
				}
				timer.Reset(delay)
			}
		}
	}()
	return r
}

func (r *streamReply) commit(provider string) {
	if r.committed {
		return
	}
	header := r.w.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-cache")
	header.Set("X-Accel-Buffering", "no")
	if provider != "" {
		header.Set("X-Routed-Via", provider)
	} else {
		header.Add("Trailer", "X-Routed-Via")
		header.Add("Trailer", "Retry-After")
	}
	r.w.WriteHeader(http.StatusOK)
	r.committed = true
}

func (r *streamReply) begin(provider string, anthropic bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.committed && !r.started {
		// The headers went out during a keepalive. The winner is known now.
		r.w.Header().Set("X-Routed-Via", provider)
	}
	r.commit(provider)
	r.started = true
	r.anthropic = anthropic
}

func (r *streamReply) keepalive(first, held, active time.Duration) (time.Duration, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	interval := first
	if r.started {
		interval = active
	} else if r.committed {
		interval = held
	}
	if wait := interval - time.Since(r.lastWrite); wait > 0 {
		return wait, nil
	}
	// Inject only between complete SSE frames. A network read can stop anywhere,
	// including in the middle of a JSON string or an event's data field.
	if r.started && !r.atBoundary() {
		return interval, nil
	}
	r.commit("")
	if r.anthropic && r.wroteUpstream && time.Since(r.lastPing) >= anthropicPingInterval {
		r.lastPing = time.Now()
		_, err := r.write([]byte("event: ping\ndata: {\"type\":\"ping\"}\n\n"))
		return active, err
	}
	_, err := r.write([]byte(": keep-alive\n\n"))
	if r.started {
		return active, err
	}
	return held, err
}

func (r *streamReply) atBoundary() bool {
	return bytes.HasSuffix(r.tail[:], []byte("\n\n")) || r.tail == [3]byte{'\n', '\r', '\n'}
}

func (r *streamReply) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n, err := r.write(p)
	r.wroteUpstream = r.wroteUpstream || n > 0
	return n, err
}

func (r *streamReply) write(p []byte) (int, error) {
	n, err := r.w.Write(p)
	if n > 0 {
		end := p[max(0, n-len(r.tail)):n]
		copy(r.tail[:], r.tail[len(end):])
		copy(r.tail[len(r.tail)-len(end):], end)
		r.lastWrite = time.Now()
	}
	if r.flush != nil {
		r.flush.Flush()
	}
	return n, err
}

// fail writes the terminal error after stop has handed the writer back to the
// dispatcher. If a partial event was already forwarded, end it before the error.
func (r *streamReply) fail(endpoint string, status int, kind, message string) {
	if !r.atBoundary() {
		_, _ = io.WriteString(r.w, "\n\n")
	}
	switch {
	case EntryProtocol(endpoint) == ProtoAnthropic:
		typ := "api_error"
		if status == http.StatusTooManyRequests {
			typ = "rate_limit_error"
		} else if status < 500 {
			typ = "invalid_request_error"
		}
		data, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]string{"type": typ, "message": message}})
		_, _ = fmt.Fprintf(r.w, "event: error\ndata: %s\n\n", data)
	case strings.HasSuffix(endpoint, "/responses"):
		data, _ := json.Marshal(map[string]any{"type": "error", "code": kind, "message": message, "param": nil})
		_, _ = fmt.Fprintf(r.w, "event: error\ndata: %s\n\n", data)
	default:
		data, _ := json.Marshal(map[string]any{"error": map[string]any{"type": kind, "message": message, "status": status}})
		_, _ = fmt.Fprintf(r.w, "data: %s\n\ndata: [DONE]\n\n", data)
	}
	if r.flush != nil {
		r.flush.Flush()
	}
}
