package scheduler

// Behaviour follows magpie internal/gateway/sse.go (first-payload peek, bare JSON error in a
// 200 stream, keepalive); this is an independent implementation: see docs/MAGPIE_UPSTREAM_SYNC.md §3.4.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"runtime/debug"
	"sync"
	"time"
)

const MaxPeekBufferBytes = 4 << 20 // 4 MiB cap on pre-payload SSE peek buffer

var (
	ErrEmptyStream        = errors.New("scheduler: upstream returned empty stream without payload")
	ErrFirstByteTimeout   = errors.New("scheduler: upstream first-byte timeout exceeded")
	ErrPeekBufferExceeded = errors.New("scheduler: upstream stream exceeded 4MB peek buffer before payload")
)

// looksLikeBareJSON reports whether body is a single complete JSON object with no
// SSE framing. Used to detect upstreams that ignore stream=true.
func looksLikeBareJSON(body []byte) bool {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	// An SSE body always contains a "data:" line; a bare JSON body never does.
	if bytes.Contains(trimmed, []byte("\ndata:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		return false
	}
	var probe map[string]any
	return json.Unmarshal(trimmed, &probe) == nil
}

// PeekResult holds the inspected stream before forwarding upstream data.
type PeekResult struct {
	FirstChunk   []byte
	CombinedBody io.Reader
	IsError      bool
	ErrorSnippet string
	// BareJSONPayload marks a stream that ended without a single "data:" frame while
	// carrying a complete JSON object instead. Some upstreams ignore stream=true and
	// answer with a normal chat.completion body; callers must synthesize SSE for the
	// client rather than forwarding raw JSON under a text/event-stream header.
	BareJSONPayload bool
}

type readMsg struct {
	line     []byte
	isPrefix bool
	err      error
}

// PeekFirstChunk reads from upstream r until the first meaningful payload chunk is found,
// using an asynchronous reader goroutine so keepaliveTicker actually triggers `: keep-alive\n\n`
// comments while upstream is slowly thinking / generating its first token.
//
// Goroutines are cleanly terminated on context cancellation, timeout, error, or completion.
func PeekFirstChunk(
	ctx context.Context,
	r io.Reader,
	keepaliveInterval time.Duration,
	firstByteTimeout time.Duration,
	sendKeepalive func(),
) (*PeekResult, error) {
	return peekFirstChunk(ctx, r, streamPeekOptions{
		keepaliveInterval: keepaliveInterval, firstByteTimeout: firstByteTimeout, sendKeepalive: sendKeepalive,
	})
}

type streamPeekOptions struct {
	keepaliveInterval time.Duration
	firstByteTimeout  time.Duration
	sendKeepalive     func()
	releaseAt         time.Time
	releaseLifecycle  func([]byte) error
	thoughtMarker     string
	liveThinking      bool // see streamOpening
}

func peekFirstChunk(ctx context.Context, r io.Reader, options streamPeekOptions) (*PeekResult, error) {
	reader := bufio.NewReaderSize(r, 64*1024)
	var buffered bytes.Buffer

	lineCh := make(chan readMsg, 1)
	nextCh := make(chan struct{}, 1)
	stopCh := make(chan struct{})
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			close(stopCh)
		})
	}
	defer stop()

	// Initial trigger to read the first line
	nextCh <- struct{}{}

	// Spawn asynchronous reader goroutine
	go func() {
		defer close(lineCh)
		// net/http recovers the handler's panics, not this goroutine's: one here
		// would end the process and every other request with it.
		defer func() {
			if p := recover(); p != nil {
				log.Printf("scheduler: reading the upstream stream broke: %v\n%s", p, debug.Stack())
				select {
				case lineCh <- readMsg{err: errors.New("scheduler: reading the upstream stream broke")}:
				case <-stopCh:
				}
			}
		}()
		for {
			select {
			case <-nextCh:
			case <-stopCh:
				return
			}

			lineBytes, isPrefix, err := reader.ReadLine()
			var copied []byte
			if lineBytes != nil {
				copied = make([]byte, len(lineBytes))
				copy(copied, lineBytes)
			}

			select {
			case lineCh <- readMsg{line: copied, isPrefix: isPrefix, err: err}:
			case <-stopCh:
				return
			}

			if err != nil {
				return
			}
		}
	}()

	var keepalive <-chan time.Time
	if options.sendKeepalive != nil {
		interval := options.keepaliveInterval
		if interval <= 0 {
			interval = KeepaliveInterval
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		keepalive = ticker.C
	}

	var timeoutCh <-chan time.Time
	if options.firstByteTimeout > 0 {
		timer := time.NewTimer(options.firstByteTimeout)
		defer timer.Stop()
		timeoutCh = timer.C
	}
	var releaseCh <-chan time.Time
	if options.releaseLifecycle != nil {
		timer := time.NewTimer(time.Until(options.releaseAt))
		defer timer.Stop()
		releaseCh = timer.C
	}

	var currentLine bytes.Buffer
	var event string
	opening := streamOpening{thoughtMarker: options.thoughtMarker, liveThinking: options.liveThinking}
	var sawLifecycle, released bool
	publish := func() error {
		err := options.releaseLifecycle(buffered.Bytes())
		buffered.Reset()
		releaseCh, options.releaseLifecycle = nil, nil
		sawLifecycle, released = false, true
		return err
	}
	atEOF := func() (*PeekResult, error) {
		allBytes := buffered.Bytes()
		if !released && looksLikeBareJSON(allBytes) {
			// A whole JSON reply was never shown live, so thinking alone is still no answer.
			frame := inspectStreamEvent("", allBytes, &streamOpening{thoughtMarker: options.thoughtMarker})
			if frame.failure != nil {
				return &PeekResult{IsError: true, ErrorSnippet: frame.failure.message}, frame.failure
			}
			if frame.content {
				return &PeekResult{FirstChunk: allBytes, CombinedBody: bytes.NewReader(allBytes), BareJSONPayload: true}, nil
			}
		}
		return &PeekResult{IsError: true, ErrorSnippet: "empty stream"}, ErrEmptyStream
	}

	for {
		select {
		case <-ctx.Done():
			stop()
			if closer, ok := r.(io.Closer); ok {
				_ = closer.Close()
			}
			return nil, ctx.Err()

		case <-timeoutCh:
			stop()
			if closer, ok := r.(io.Closer); ok {
				_ = closer.Close()
			}
			return nil, ErrFirstByteTimeout

		case <-keepalive:
			options.sendKeepalive()
		case <-releaseCh:
			releaseCh = nil
			if sawLifecycle && bytes.HasSuffix(buffered.Bytes(), []byte("\n\n")) {
				if err := publish(); err != nil {
					return nil, err
				}
			}

		case msg, ok := <-lineCh:
			if !ok {
				return atEOF()
			}

			if msg.err != nil {
				if errors.Is(msg.err, io.EOF) {
					return atEOF()
				}
				return nil, msg.err
			}

			if buffered.Len()+len(msg.line) > MaxPeekBufferBytes || currentLine.Len()+len(msg.line) > MaxPeekBufferBytes {
				stop()
				if closer, ok := r.(io.Closer); ok {
					_ = closer.Close()
				}
				return &PeekResult{
					IsError:      true,
					ErrorSnippet: "stream peek buffer exceeded 4MB limit",
				}, ErrPeekBufferExceeded
			}

			buffered.Write(msg.line)
			currentLine.Write(msg.line)

			if msg.isPrefix {
				// Line was too long for one ReadLine buffer, request continuation
				select {
				case nextCh <- struct{}{}:
				case <-stopCh:
					return nil, io.ErrClosedPipe
				}
				continue
			}

			buffered.WriteByte('\n')
			line := bytes.TrimSpace(currentLine.Bytes())
			switch {
			case len(line) == 0:
				event = ""
				if sawLifecycle && !time.Now().Before(options.releaseAt) {
					if err := publish(); err != nil {
						return nil, err
					}
				}
			case bytes.HasPrefix(line, []byte("event:")):
				event = string(bytes.TrimSpace(line[len("event:"):]))
			case bytes.HasPrefix(line, []byte("data:")):
				frame := inspectStreamEvent(event, bytes.TrimSpace(line[len("data:"):]), &opening)
				if frame.failure != nil {
					return &PeekResult{IsError: true, ErrorSnippet: frame.failure.message}, frame.failure
				}
				if frame.content {
					firstData := buffered.Bytes()
					return &PeekResult{FirstChunk: firstData, CombinedBody: io.MultiReader(bytes.NewReader(firstData), reader)}, nil
				}
				if frame.terminal {
					return &PeekResult{IsError: true, ErrorSnippet: "stream ended before any output"}, ErrEmptyStream
				}
				sawLifecycle = sawLifecycle || (options.releaseLifecycle != nil && frame.lifecycle)
			case bytes.HasPrefix(line, []byte("{")):
				if status, message, found := errInSuccessBody(line); found {
					return &PeekResult{IsError: true, ErrorSnippet: message}, newStreamFailure(status, message, line)
				}
			}
			currentLine.Reset()

			// Need more lines to find payload
			select {
			case nextCh <- struct{}{}:
			case <-stopCh:
				return nil, io.ErrClosedPipe
			}
		}
	}
}

// PeekUntilPayload reads from upstream until the first meaningful payload chunk is found.
// Backwards compatible wrapper for PeekFirstChunk with background context and no first-byte timeout.
func PeekUntilPayload(r io.Reader, keepaliveInterval time.Duration, sendKeepalive func()) (*PeekResult, error) {
	return PeekFirstChunk(context.Background(), r, keepaliveInterval, 0, sendKeepalive)
}
