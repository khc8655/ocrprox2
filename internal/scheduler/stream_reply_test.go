package scheduler

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestStreamKeepaliveAcrossFallback(t *testing.T) {
	fallbackStarted := make(chan struct{})
	continueStream := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") == "Bearer synthetic-01" {
			// The first key stalls before even returning headers.
			<-r.Context().Done()
			return
		}
		close(fallbackStarted)
		w.Header().Set("Content-Type", "text/event-stream")
		// The last key needs longer than the configured one-second switch timer.
		select {
		case <-time.After(1100 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"winner\"}}]}\n\n")
		w.(http.Flusher).Flush()
		select {
		case <-continueStream:
		case <-r.Context().Done():
			return
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
		w.(http.Flusher).Flush()
		// A completed SSE stream need not keep waiting for the upstream to close.
		<-r.Context().Done()
	}))
	defer upstream.Close()

	cfg := orderedKeyPool(upstream.URL, 2)
	cfg.AgentModels["m"].RoutingOptions.FirstByteTimeoutSec = 1
	s := NewScheduler(&mockConfigSource{config: cfg}, nil, true)
	s.keepaliveInterval = 15 * time.Millisecond
	result := make(chan error, 1)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result <- s.Dispatch(r.Context(), r.URL.Path, []byte(`{"model":"m","stream":true}`), "m", true, w, r)
	}))
	defer gateway.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, gateway.URL+"/v1/chat/completions", nil)
	resp, err := gateway.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	lines := bufio.NewScanner(resp.Body)
	if resp.StatusCode != http.StatusOK || !lines.Scan() || lines.Text() != ": keep-alive" {
		t.Fatalf("expected keepalive before upstream headers, got status %d, line %q, error %v", resp.StatusCode, lines.Text(), lines.Err())
	}
	select {
	case <-fallbackStarted:
		t.Fatal("keepalive was delayed until after the fallback started")
	default:
	}
	var gotWinner, gotMidstreamKeepalive bool
	for lines.Scan() {
		line := lines.Text()
		if strings.Contains(line, "winner") {
			gotWinner = true
		}
		if gotWinner && line == ": keep-alive" && !gotMidstreamKeepalive {
			gotMidstreamKeepalive = true
			close(continueStream)
		}
		if line == "data: [DONE]" && !gotMidstreamKeepalive {
			t.Fatal("completed before the pause after the first output was kept alive")
		}
	}
	if err := lines.Err(); err != nil || !gotMidstreamKeepalive {
		t.Fatalf("expected a completed stream with midstream keepalives, got %v", err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if got := resp.Header.Get("X-Routed-Via"); got != "" {
		t.Fatalf("early keepalive declared a winner: %q", got)
	}
	if got := resp.Trailer.Get("X-Routed-Via"); got != "p" {
		t.Fatalf("expected actual provider in trailer, got %q", got)
	}
}

func TestStreamIdleAfterOutput(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer synthetic-01" {
			t.Error("partial output must not be retried on another key")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer upstream.Close()
	s := NewScheduler(&mockConfigSource{config: orderedKeyPool(upstream.URL, 2)}, nil, true)
	s.keepaliveInterval = 15 * time.Millisecond
	s.bodyIdleTimeout = 150 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	res := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	err := s.Dispatch(ctx, req.URL.Path, []byte(`{"model":"m","stream":true}`), "m", true, res, req)
	if !errors.Is(err, errUpstreamIdleTimeout) {
		t.Fatalf("expected upstream idle timeout, got %v", err)
	}
	body := res.Body.String()
	if payload, keepalive := strings.Index(body, `"first"`), strings.LastIndex(body, ": keep-alive"); payload < 0 || keepalive < payload || !strings.Contains(body, `"status":504`) {
		t.Fatalf("expected output, then keepalive and an SSE timeout error, got %s", body)
	}
}

func TestStreamCancelWhileWaitingForHeaders(t *testing.T) {
	firstClosed := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") != "Bearer synthetic-01" {
			t.Error("canceled request reached a fallback key")
			return
		}
		<-r.Context().Done()
		close(firstClosed)
	}))
	defer upstream.Close()
	s := NewScheduler(&mockConfigSource{config: orderedKeyPool(upstream.URL, 2)}, nil, true)
	s.keepaliveInterval = 20 * time.Millisecond
	result := make(chan error, 1)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result <- s.Dispatch(r.Context(), r.URL.Path, []byte(`{"model":"m","stream":true}`), "m", true, w, r)
	}))
	defer gateway.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, gateway.URL+"/v1/chat/completions", nil)
	res, err := gateway.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	res.Body.Close()
	select {
	case <-firstClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("canceling the client did not close the upstream request")
	}
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestKeepaliveDoesNotSplitAnIncompleteFrame(t *testing.T) {
	res := httptest.NewRecorder()
	reply := &streamReply{w: res, flush: res}
	reply.begin("test", false)
	io.WriteString(reply, "data: {\"content\":\"split")
	reply.keepalive(0, 0, 0)
	io.WriteString(reply, " payload\"}\r\n\r")
	reply.keepalive(0, 0, 0)
	io.WriteString(reply, "\n")
	reply.keepalive(0, 0, 0)
	if got := res.Body.String(); got != "data: {\"content\":\"split payload\"}\r\n\r\n: keep-alive\n\n" {
		t.Fatalf("keepalive split a frame: %q", got)
	}
}

func TestResponsesPeekReleasesRealOpeningEvent(t *testing.T) {
	const opening = "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_example\"}}\n\n"
	const content = "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"answer\"}\n\n"
	reader, writer := io.Pipe()
	defer reader.Close()
	released := make(chan struct{})
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	go func() {
		defer writer.Close()
		_, _ = io.WriteString(writer, opening)
		select {
		case <-released:
			_, _ = io.WriteString(writer, content)
		case <-ctx.Done():
		}
	}()
	res, err := peekFirstChunk(ctx, reader, streamPeekOptions{
		releaseAt: time.Now().Add(30 * time.Millisecond),
		releaseLifecycle: func(data []byte) error {
			if string(data) != opening {
				t.Errorf("expected complete upstream opening, got %q", data)
			}
			close(released)
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	remaining, err := io.ReadAll(res.CombinedBody)
	if err != nil || string(remaining) != content {
		t.Fatalf("expected remainder without duplicated opening, got %q (%v)", remaining, err)
	}
}

func TestAnthropicKeepalivePingsAfterMessageStart(t *testing.T) {
	res := httptest.NewRecorder()
	reply := &streamReply{w: res, flush: res}
	reply.keepalive(0, 0, 0)
	reply.begin("test", true)
	reply.keepalive(0, 0, 0)
	io.WriteString(reply, "event: message_start\ndata: {\"type\":\"message_start\"}\n\n")
	reply.keepalive(0, 0, 0)
	reply.keepalive(0, 0, 0)
	body := res.Body.String()
	if strings.Count(body, "event: ping") != 1 || strings.Index(body, "event: ping") < strings.Index(body, "event: message_start") {
		t.Fatalf("expected one protocol ping after message_start, got %q", body)
	}
}
