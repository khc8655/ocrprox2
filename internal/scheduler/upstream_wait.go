package scheduler

import (
	"context"
	"errors"
	"io"
	"sync"
	"time"
)

const (
	inferenceHeaderTimeoutSec = 600
	upstreamBodyIdleTimeout   = 30 * time.Minute
)

var errUpstreamIdleTimeout = errors.New("scheduler: upstream response stopped sending data")

// stopAfter returns a stop function that also waits for a fired timer to deliver
// its cancellation. Call it on the dispatch goroutine, including when a reply
// arrives on the boundary, so it cannot cancel a stream after its first output.
func stopAfter(wait time.Duration, cancel func()) func() {
	if wait <= 0 {
		return func() {}
	}
	done := make(chan struct{})
	timer := time.AfterFunc(wait, func() {
		cancel()
		close(done)
	})
	return func() {
		if timer != nil && !timer.Stop() {
			<-done
		}
		timer = nil
	}
}

// watchUpstreamBody measures upstream silence independently of any comments sent
// to the downstream. A timer wakes only when the idle limit is due; the hot read
// path updates the timestamp without allocating or resetting a timer per chunk.
func watchUpstreamBody(body io.ReadCloser, idle time.Duration, cancel context.CancelCauseFunc) *watchedBody {
	b := &watchedBody{ReadCloser: body, heard: time.Now()}
	b.mu.Lock()
	b.timer = time.AfterFunc(idle, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.timer == nil {
			return
		}
		if left := idle - time.Since(b.heard); left > 0 {
			b.timer.Reset(left)
			return
		}
		cancel(errUpstreamIdleTimeout)
	})
	b.mu.Unlock()
	return b
}

type watchedBody struct {
	io.ReadCloser
	mu    sync.Mutex
	heard time.Time
	timer *time.Timer
}

func (b *watchedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if n > 0 {
		b.mu.Lock()
		b.heard = time.Now()
		b.mu.Unlock()
	}
	return n, err
}

func (b *watchedBody) Close() error {
	b.mu.Lock()
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	b.mu.Unlock()
	return b.ReadCloser.Close()
}
