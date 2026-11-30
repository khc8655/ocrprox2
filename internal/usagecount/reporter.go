package usagecount

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
	"github.com/khc8655/llmproxy2/internal/upstream"
)

// RunReporter sends the previous completed day after boot and after each
// midnight. At most one snapshot is in flight; failures retry once an hour.
func RunReporter(ctx context.Context, version string, allowPrivate bool,
	prepare func(time.Time) (*types.VaultClientConfig, Report), revoked func()) {
	client := upstream.DefaultClient(15*time.Second, allowPrivate)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		today := DayStart(time.Now())
		delay := time.Until(today.AddDate(0, 0, 1).Add(time.Minute))
		if vault, report := prepare(today.AddDate(0, 0, -1)); vault != nil {
			report.Version = version
			status, err := postReport(ctx, client, vault, report, allowPrivate)
			if (status == http.StatusUnauthorized || status == http.StatusForbidden) && revoked != nil {
				revoked()
			}
			if err != nil {
				// Network errors can include URLs. Only log a whitelisted status.
				log.Printf("debug: Hub daily usage not acknowledged (HTTP %d)", status)
				delay = min(delay, time.Hour)
			}
		}
		timer.Reset(delay)
	}
}

func postReport(ctx context.Context, client *http.Client, vault *types.VaultClientConfig, report Report, allowPrivate bool) (int, error) {
	u, err := url.Parse(vault.URL)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		(u.Scheme != "https" && !(allowPrivate && u.Scheme == "http")) {
		return 0, fmt.Errorf("invalid Hub URL")
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/api/node/usage"
	u.RawPath = ""
	body, err := json.Marshal(report)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+vault.NodeToken)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		return res.StatusCode, fmt.Errorf("Hub did not accept the report")
	}
	return res.StatusCode, nil
}
