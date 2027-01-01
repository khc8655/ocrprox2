package scheduler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// ErrTotalTimeout ends a request that used up its route's total time.
var ErrTotalTimeout = fmt.Errorf("scheduler: route total time limit reached: %w", context.DeadlineExceeded)

const maxTotalTimeoutSec = 3600

// totalLimit bounds what a request does before its reply starts: queueing and
// every attempt together. The caller's own context stays untouched, so that
// "the client left" and "the time ran out" remain different things.
//
// It returns the context to queue and dial with, and stop, which the caller uses
// once output is about to start. After stop the context can no longer expire;
// stop waits for an expiry already under way, so checking the cause right after
// it is conclusive. A route with no limit gets the caller's context back.
func totalLimit(client context.Context, seconds int, started time.Time) (work context.Context, stop func()) {
	if seconds <= 0 {
		return client, func() {}
	}
	limit := time.Duration(min(seconds, maxTotalTimeoutSec)) * time.Second
	work, cancel := context.WithCancelCause(client)
	stop = stopAfter(max(limit-time.Since(started), time.Nanosecond), func() { cancel(ErrTotalTimeout) })
	return work, stop
}

func totalTimeoutMessage(seconds int, last string) string {
	msg := fmt.Sprintf("request exceeded the route's total time limit of %ds", min(seconds, maxTotalTimeoutSec))
	if last != "" {
		msg += ": " + last
	}
	return msg
}

func writeTotalTimeout(w http.ResponseWriter, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusGatewayTimeout)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{"message": message, "type": "upstream_error"},
	})
}

func totalLimitReached(work context.Context) bool {
	return errors.Is(context.Cause(work), ErrTotalTimeout)
}
