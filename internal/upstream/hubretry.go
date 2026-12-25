package upstream

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"time"
)

// hubAttempts and hubBackoff bound DoHub. EdgeOne fails a share of Hub calls
// with 545 while the next call succeeds, so a short retry is enough.
const (
	hubAttempts = 4
	hubBackoff  = 300 * time.Millisecond
)

// DoHub sends a Hub request and retries transient platform failures. Only use it
// for requests that are safe to send twice.
func DoHub(client *http.Client, req *http.Request) (*http.Response, error) {
	for attempt := 1; ; attempt++ {
		resp, err := client.Do(req)
		if attempt == hubAttempts || !hubTransient(req.Context(), resp, err) {
			return resp, err
		}
		if req.Body != nil && req.GetBody == nil {
			return resp, err
		}
		select {
		case <-req.Context().Done():
			return resp, err
		case <-time.After(hubBackoff * time.Duration(attempt)):
		}
		if resp != nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
			_ = resp.Body.Close()
		}
		next := req.Clone(req.Context())
		if req.GetBody != nil {
			body, bodyErr := req.GetBody()
			if bodyErr != nil {
				return nil, bodyErr
			}
			next.Body = body
		}
		req = next
	}
}

// hubTransient reports whether another attempt can help. Timeouts are not
// retried: they already cost the full client timeout.
func hubTransient(ctx context.Context, resp *http.Response, err error) bool {
	if err != nil {
		var netErr net.Error
		if ctx.Err() != nil || (errors.As(err, &netErr) && netErr.Timeout()) {
			return false
		}
		return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || isConnReset(err)
	}
	switch resp.StatusCode {
	case 545, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return false
}

func isConnReset(err error) bool {
	var opErr *net.OpError
	return errors.As(err, &opErr) && opErr.Op == "read"
}
