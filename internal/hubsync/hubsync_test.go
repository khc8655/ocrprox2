package hubsync

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestHubSource_Lifecycle(t *testing.T) {
	var requestCount int32
	var lastIfNoneMatch string
	hubStatusCode := http.StatusOK

	testConfig := types.ProxyConfig{
		Version: 10,
		Providers: map[string]*types.ProviderConfig{
			"openai": {
				ID:      "openai",
				BaseURL: "https://api.openai.com",
				Enabled: true,
				APIKeys: []*types.KeyEntry{
					{ID: "k1", Label: "main", Key: "sk-test-secret-12345", Enabled: true},
				},
			},
		},
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requestCount, 1)
		lastIfNoneMatch = r.Header.Get("If-None-Match")

		if r.Header.Get("Authorization") != "Bearer test-node-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		w.Header().Set("ETag", `"v10"`)
		w.Header().Set("X-Lease-Until", time.Now().Add(400*time.Millisecond).Format(time.RFC3339Nano))
		w.Header().Set("X-Grace-Until", time.Now().Add(1*time.Hour).Format(time.RFC3339Nano))

		w.WriteHeader(hubStatusCode)
		if hubStatusCode == http.StatusOK {
			_ = json.NewEncoder(w).Encode(testConfig)
		}
	}))
	defer ts.Close()

	source := NewHubSource(ts.URL, "test-node-token", true)

	// 1. Startup: 0 network requests, waiting_first_request
	status, state, valid, _ := source.HealthState()
	if status != "standby" || state != StateWaitingFirstRequest || valid {
		t.Fatalf("unexpected initial health: %s, %s, %v", status, state, valid)
	}
	if atomic.LoadInt32(&requestCount) != 0 {
		t.Fatalf("expected 0 requests on startup, got %d", atomic.LoadInt32(&requestCount))
	}

	// 2. First real request: fetches config via 200 OK
	ctx := context.Background()
	snap, err := source.Current(ctx, false)
	if err != nil {
		t.Fatalf("Current error: %v", err)
	}
	if snap.Config.Version != 10 {
		t.Errorf("expected version 10, got %d", snap.Config.Version)
	}
	if atomic.LoadInt32(&requestCount) != 1 {
		t.Errorf("expected 1 request after first call, got %d", atomic.LoadInt32(&requestCount))
	}

	// 3. Second call within lease: 0 new requests
	snap2, err := source.Current(ctx, false)
	if err != nil || snap2 != snap {
		t.Fatalf("expected same snapshot without request")
	}
	if atomic.LoadInt32(&requestCount) != 1 {
		t.Errorf("expected still 1 request within lease, got %d", atomic.LoadInt32(&requestCount))
	}

	// 4. Wait for lease to expire (400ms), then next call triggers 304 Not Modified
	time.Sleep(450 * time.Millisecond)
	hubStatusCode = http.StatusNotModified

	snap3, err := source.Current(ctx, false)
	if err != nil {
		t.Fatalf("Current after lease expiry error: %v", err)
	}
	if atomic.LoadInt32(&requestCount) != 2 {
		t.Errorf("expected 2 requests after lease expiry, got %d", atomic.LoadInt32(&requestCount))
	}
	if lastIfNoneMatch != `"v10"` {
		t.Errorf("expected If-None-Match: \"v10\", got %q", lastIfNoneMatch)
	}
	if snap3 == nil || snap3.Config.Version != 10 {
		t.Errorf("expected valid config preserved on 304")
	}

	// 5. Hub revokes node (401 Unauthorized)
	time.Sleep(450 * time.Millisecond)
	hubStatusCode = http.StatusUnauthorized

	_, err = source.Current(ctx, false)
	if err != ErrNodeUnauthorized {
		t.Fatalf("expected ErrNodeUnauthorized, got %v", err)
	}

	// Verify PurgeSecrets wiped keys in memory
	if snap3.Config.Providers["openai"].APIKeys[0].Key != "" {
		t.Errorf("expected key to be wiped to empty string, got %q", snap3.Config.Providers["openai"].APIKeys[0].Key)
	}

	// Health state must now be revoked
	status, state, _, _ = source.HealthState()
	if status != "unhealthy" || state != StateRevoked {
		t.Errorf("expected unhealthy/revoked, got %s/%s", status, state)
	}
}

func TestHubSource_ForceRefreshBeforeLeaseExpiry(t *testing.T) {
	var requestCount int32
	var lastIfNoneMatch string

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requestCount, 1)
		lastIfNoneMatch = r.Header.Get("If-None-Match")

		w.Header().Set("ETag", `"v10"`)
		// Generous 1-hour lease - will definitely NOT expire during test
		w.Header().Set("X-Lease-Until", time.Now().Add(1*time.Hour).Format(time.RFC3339Nano))
		w.Header().Set("X-Grace-Until", time.Now().Add(2*time.Hour).Format(time.RFC3339Nano))

		if r.Header.Get("If-None-Match") == `"v10"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}

		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(types.ProxyConfig{
			Version: 10,
			Providers: map[string]*types.ProviderConfig{
				"openai": {
					ID:      "openai",
					BaseURL: "https://api.openai.com",
					Enabled: true,
					APIKeys: []*types.KeyEntry{
						{ID: "k1", Label: "main", Key: "sk-test-secret-12345", Enabled: true},
					},
				},
			},
		})
	}))
	defer ts.Close()

	source := NewHubSource(ts.URL, "test-node-token", true)
	ctx := context.Background()

	// 1. Initial request -> 200 OK, requestCount = 1
	snap1, err := source.Current(ctx, false)
	if err != nil {
		t.Fatalf("first Current error: %v", err)
	}
	if snap1.Config.Version != 10 {
		t.Errorf("expected version 10, got %d", snap1.Config.Version)
	}
	if atomic.LoadInt32(&requestCount) != 1 {
		t.Fatalf("expected 1 request, got %d", atomic.LoadInt32(&requestCount))
	}

	// 2. Second request with forceRefresh=false within 1-hour lease -> 0 new requests
	snap2, err := source.Current(ctx, false)
	if err != nil {
		t.Fatalf("second Current error: %v", err)
	}
	if snap2 != snap1 {
		t.Errorf("expected same snapshot from cache")
	}
	if atomic.LoadInt32(&requestCount) != 1 {
		t.Fatalf("expected still 1 request, got %d", atomic.LoadInt32(&requestCount))
	}

	// 3. Third request with forceRefresh=true while lease is still valid (1 hour remaining)
	// Must force a conditional request to Hub!
	snap3, err := source.Current(ctx, true)
	if err != nil {
		t.Fatalf("forced Current error: %v", err)
	}
	if atomic.LoadInt32(&requestCount) != 2 {
		t.Fatalf("expected 2 requests after forceRefresh=true, got %d", atomic.LoadInt32(&requestCount))
	}
	if lastIfNoneMatch != `"v10"` {
		t.Errorf("expected conditional header If-None-Match: \"v10\", got %q", lastIfNoneMatch)
	}
	if snap3.Config.Version != 10 {
		t.Errorf("expected valid config version 10 preserved on 304, got %d", snap3.Config.Version)
	}
}

func TestHubSource_EnvelopeResponseParsing(t *testing.T) {
	// Case 1: Outer config_version = 5, payload has _version = 0 (omitted)
	ts1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Lease-Until", time.Now().Add(1*time.Hour).Format(time.RFC3339Nano))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{
			"ok": true,
			"config_version": 5,
			"payload": {
				"providers": {
					"deepseek": {
						"id": "deepseek",
						"name": "DeepSeek",
						"base_url": "https://api.deepseek.com",
						"enabled": true,
						"api_keys": [
							{"id": "k1", "label": "main", "key": "sk-deepseek-12345", "enabled": true}
						]
					}
				},
				"settings": {
					"run_mode": "agent"
				}
			}
		}`))
	}))
	defer ts1.Close()

	source1 := NewHubSource(ts1.URL, "token1", true)
	snap1, err := source1.Current(context.Background(), false)
	if err != nil {
		t.Fatalf("Current error on envelope response: %v", err)
	}
	if snap1.Config.Version != 5 {
		t.Errorf("expected Version=5 from outer config_version, got %d", snap1.Config.Version)
	}
	p := snap1.Config.Providers["deepseek"]
	if p == nil || p.BaseURL != "https://api.deepseek.com" || len(p.APIKeys) != 1 {
		t.Fatalf("unexpected provider parsed from payload: %+v", p)
	}
	if p.APIKeys[0].Key != "sk-deepseek-12345" {
		t.Errorf("unexpected API key parsed: %q", p.APIKeys[0].Key)
	}

	// Case 2: Inner payload has _version = 42, outer config_version = 5
	ts2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Lease-Until", time.Now().Add(1*time.Hour).Format(time.RFC3339Nano))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{
			"ok": true,
			"config_version": 5,
			"payload": {
				"_version": 42,
				"providers": {
					"minimax": {
						"id": "minimax",
						"base_url": "https://api.minimaxi.com",
						"enabled": true
					}
				}
			}
		}`))
	}))
	defer ts2.Close()

	source2 := NewHubSource(ts2.URL, "token2", true)
	snap2, err := source2.Current(context.Background(), false)
	if err != nil {
		t.Fatalf("Current error on inner _version response: %v", err)
	}
	if snap2.Config.Version != 42 {
		t.Errorf("expected inner _version 42 to take precedence, got %d", snap2.Config.Version)
	}
}

func TestHubSource_OnConfigChangeAndAdapterRules(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Lease-Until", time.Now().Add(1*time.Hour).Format(time.RFC3339Nano))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{
			"ok": true,
			"config_version": 7,
			"payload": {
				"providers": {
					"custom": {
						"id": "custom",
						"base_url": "https://api.example.com/v1",
						"enabled": true,
						"adapter_rules": {"auth_header": "X-API-Key", "auth_prefix": ""},
						"api_keys": [{"id": "k1", "label": "k1", "key": "sk-123456", "enabled": true}]
					}
				},
				"settings": {
					"client_key": "sk-hub-client-01",
					"proxy_keys": ["sk-hub-extra-02"]
				}
			}
		}`))
	}))
	defer ts.Close()

	src := NewHubSource(ts.URL, "stk_node_test", true)
	var called int32
	var gotClientKey string
	var gotAuthHeader string

	src.OnConfigChange(func(cfg *types.ProxyConfig) {
		atomic.AddInt32(&called, 1)
		gotClientKey = cfg.Settings.ClientKey
		if p := cfg.Providers["custom"]; p != nil && p.AdapterRules != nil {
			gotAuthHeader = p.AdapterRules.AuthHeader
		}
	})

	_, err := src.Current(context.Background(), false)
	if err != nil {
		t.Fatalf("Current err: %v", err)
	}
	if atomic.LoadInt32(&called) != 1 {
		t.Fatalf("expected callback once, got %d", called)
	}
	// A Hub payload still carrying the removed proxy_keys field must decode without
	// error; only the single client_key survives.
	if gotClientKey != "sk-hub-client-01" {
		t.Errorf("unexpected synced client key: %q", gotClientKey)
	}
	if gotAuthHeader != "X-API-Key" {
		t.Errorf("expected embedded provider adapter_rules auth_header=X-API-Key, got %q", gotAuthHeader)
	}
}

func TestHubSource_ColdStart502AndGraceExpiryAutoHeal(t *testing.T) {
	var mode atomic.Int32 // 0 = 502, 1 = 200 short grace, 2 = 502, 3 = 200 healed

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 0, 2:
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("upstream hub 502"))
		case 1:
			w.Header().Set("ETag", `"v1"`)
			w.Header().Set("X-Lease-Until", time.Now().Add(40*time.Millisecond).Format(time.RFC3339Nano))
			w.Header().Set("X-Grace-Until", time.Now().Add(80*time.Millisecond).Format(time.RFC3339Nano))
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(types.ProxyConfig{
				Version: 1,
				Providers: map[string]*types.ProviderConfig{
					"openai": {ID: "openai", BaseURL: "https://api.openai.com", Enabled: true, APIKeys: []*types.KeyEntry{{ID: "k1", Key: "sk-1", Enabled: true}}},
				},
			})
		case 3:
			w.Header().Set("ETag", `"v2"`)
			w.Header().Set("X-Lease-Until", time.Now().Add(time.Hour).Format(time.RFC3339Nano))
			w.Header().Set("X-Grace-Until", time.Now().Add(2*time.Hour).Format(time.RFC3339Nano))
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(types.ProxyConfig{Version: 2})
		}
	}))
	defer ts.Close()

	src := NewHubSource(ts.URL, "stk_node_test", true)
	ctx := context.Background()

	// 1. Cold start 502 -> StateError (NOT StateRevoked!), ErrSourceUnavailable
	_, err := src.Current(ctx, false)
	if err != ErrSourceUnavailable {
		t.Fatalf("expected ErrSourceUnavailable on cold start 502, got %v", err)
	}
	_, state, _, _ := src.HealthState()
	if state != StateError {
		t.Fatalf("expected StateError (not StateRevoked) on cold start 502, got %s", state)
	}

	// 2. Hub recovers -> node automatically heals on next request!
	mode.Store(1)
	snap1, err := src.Current(ctx, false)
	if err != nil || snap1 == nil || snap1.Config.Version != 1 {
		t.Fatalf("expected auto-heal after cold start 502, got snap=%v err=%v", snap1, err)
	}

	// 3. Wait for both lease AND grace to expire, then Hub returns 502 -> StateError (NOT StateRevoked)
	time.Sleep(100 * time.Millisecond)
	mode.Store(2)
	_, err = src.Current(ctx, false)
	if err != ErrSourceUnavailable {
		t.Fatalf("expected ErrSourceUnavailable after grace expiry 502, got %v", err)
	}
	_, state, _, _ = src.HealthState()
	if state != StateError {
		t.Fatalf("expected StateError after grace expiry 502, got %s", state)
	}
	// Old snapshot's key must NOT have been zeroed in-place (safe for in-flight readers)
	if snap1.Config.Providers["openai"].APIKeys[0].Key != "sk-1" {
		t.Fatalf("expected old snapshot key left intact for GC, got %q", snap1.Config.Providers["openai"].APIKeys[0].Key)
	}

	// 4. Hub recovers again -> node auto-heals to v2!
	mode.Store(3)
	snap2, err := src.Current(ctx, false)
	if err != nil || snap2 == nil || snap2.Config.Version != 2 {
		t.Fatalf("expected auto-heal after grace expiry recovery, got snap=%v err=%v", snap2, err)
	}
}

func TestHubSource_SingleflightCaller1CancelResilience(t *testing.T) {
	hubEntered := make(chan struct{})
	allowHubFinish := make(chan struct{})

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(hubEntered)
		<-allowHubFinish
		w.Header().Set("ETag", `"v9"`)
		w.Header().Set("X-Lease-Until", time.Now().Add(time.Hour).Format(time.RFC3339Nano))
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(types.ProxyConfig{Version: 9})
	}))
	defer ts.Close()

	src := NewHubSource(ts.URL, "stk_node_test", true)

	caller1Ctx, cancelCaller1 := context.WithCancel(context.Background())
	type res struct {
		snap *types.RuntimeSnapshot
		err  error
	}
	c1Ch := make(chan res, 1)
	c2Ch := make(chan res, 1)

	go func() {
		sn, err := src.Current(caller1Ctx, false)
		c1Ch <- res{sn, err}
	}()

	<-hubEntered
	// Start Caller #2 while Hub request is in-flight, then cancel Caller #1's context!
	go func() {
		sn, err := src.Current(context.Background(), false)
		c2Ch <- res{sn, err}
	}()
	time.Sleep(15 * time.Millisecond)
	cancelCaller1()
	time.Sleep(15 * time.Millisecond)
	close(allowHubFinish)

	r2 := <-c2Ch
	if r2.err != nil || r2.snap == nil || r2.snap.Config.Version != 9 {
		t.Fatalf("expected Caller #2 to succeed despite Caller #1 context cancel, got snap=%v err=%v", r2.snap, r2.err)
	}
	r1 := <-c1Ch
	if r1.err != nil || r1.snap == nil || r1.snap.Config.Version != 9 {
		t.Fatalf("expected detached Hub fetch to succeed cleanly, got snap=%v err=%v", r1.snap, r1.err)
	}
}

func TestHubSource_RejectsInsecureHTTPWithoutAllowPrivate(t *testing.T) {
	var hits atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("X-Lease-Until", time.Now().Add(time.Hour).Format(time.RFC3339Nano))
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(types.ProxyConfig{Version: 1})
	}))
	defer ts.Close()

	// 1. allowPrivate=false must reject cleartext http:// before dialing
	srcBlocked := NewHubSource("http://hub.example.com", "stk_node_0123456789abcdef", false)
	_, err := srcBlocked.Current(context.Background(), false)
	if !errors.Is(err, ErrInsecureHubURL) {
		t.Fatalf("expected ErrInsecureHubURL when allowPrivate=false on http://, got %v", err)
	}
	_, state, _, _ := srcBlocked.HealthState()
	if state != StateError {
		t.Fatalf("expected StateError on insecure hub URL, got %q", state)
	}

	// Even pointing at a local HTTP server must be rejected with 0 network hits when allowPrivate=false
	srcLocalBlocked := NewHubSource(ts.URL, "stk_node_0123456789abcdef", false)
	_, err = srcLocalBlocked.Current(context.Background(), false)
	if !errors.Is(err, ErrInsecureHubURL) {
		t.Fatalf("expected ErrInsecureHubURL for local http:// when allowPrivate=false, got %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 network calls on rejected http:// hub URL, got %d", hits.Load())
	}

	// 2. allowPrivate=true permits httptest HTTP server
	srcAllowed := NewHubSource(ts.URL, "stk_node_0123456789abcdef", true)
	snap, err := srcAllowed.Current(context.Background(), false)
	if err != nil || snap == nil || snap.Config.Version != 1 {
		t.Fatalf("expected allowPrivate=true to fetch http:// test hub, got snap=%v err=%v", snap, err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 hub call when allowPrivate=true, got %d", hits.Load())
	}
}

func TestHubSource_RefreshForAuthDebounce(t *testing.T) {
	var hits atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("X-Lease-Until", time.Now().Add(time.Hour).Format(time.RFC3339Nano))
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(types.ProxyConfig{
			Version: 1,
			Settings: types.RuntimeSettings{
				ClientKey: "sk-hub-auth-debounce",
			},
		})
	}))
	defer ts.Close()

	src := NewHubSource(ts.URL, "stk_node_0123456789abcdef", true)
	ctx := context.Background()

	// 1. Cold start via RefreshForAuth(ctx, false) fetches once
	snap, err := src.RefreshForAuth(ctx, false)
	if err != nil || snap == nil || snap.Config.Version != 1 {
		t.Fatalf("expected cold start RefreshForAuth to succeed, got snap=%v err=%v", snap, err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 hub call on cold start, got %d", hits.Load())
	}

	// 2. Repeated RefreshForAuth(ctx, true) within MinRefreshDebounce makes 0 additional calls
	for i := 0; i < 5; i++ {
		s2, err := src.RefreshForAuth(ctx, true)
		if err != nil || s2 == nil {
			t.Fatalf("unexpected error on debounced RefreshForAuth #%d: %v", i, err)
		}
	}
	if hits.Load() != 1 {
		t.Fatalf("expected debounced RefreshForAuth(true) to make 0 extra hub calls, got %d", hits.Load())
	}

	// 3. Authenticated Current(ctx, true) still forces an immediate refresh
	if _, err := src.Current(ctx, true); err != nil {
		t.Fatalf("Current(ctx, true) err: %v", err)
	}
	if hits.Load() != 2 {
		t.Fatalf("expected authenticated Current(ctx, true) to trigger refresh, got %d hub calls", hits.Load())
	}
}

func TestHubSource_NoGraceOnInitialLeaseAndRenewal(t *testing.T) {
	var calls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const etag = `"fixture-v1"`
		switch calls.Add(1) {
		case 1:
			// Hub's initial response with zero grace: both deadlines are equal.
			deadline := time.Now().Add(time.Hour).Format(time.RFC3339Nano)
			w.Header().Set("ETag", etag)
			w.Header().Set("X-Lease-Until", deadline)
			w.Header().Set("X-Grace-Until", deadline)
			_, _ = w.Write([]byte(`{"ok":true,"config_version":1,"grace_ttl":0,"payload":{"_version":1}}`))
		case 2:
			if r.Header.Get("If-None-Match") != etag {
				t.Error("renewal must send the initial ETag")
			}
			// Use a past deadline to test the expired lease without a timing-based sleep.
			deadline := time.Now().Add(-time.Second).Format(time.RFC3339Nano)
			w.Header().Set("X-Lease-Until", deadline)
			w.Header().Set("X-Grace-Until", deadline)
			w.WriteHeader(http.StatusNotModified)
		default:
			w.WriteHeader(http.StatusBadGateway)
		}
	}))
	defer ts.Close()

	source := NewHubSource(ts.URL, "zz-fixture-node-only", true)
	ctx := context.Background()
	first, err := source.Current(ctx, false)
	if err != nil || first == nil || !first.LeaseUntil.Equal(first.GraceUntil) || !time.Now().Before(first.LeaseUntil) {
		t.Fatalf("initial zero-grace lease not installed: %v", err)
	}
	renewed, err := source.Current(ctx, true)
	if err != nil || renewed == nil || !renewed.LeaseUntil.Equal(renewed.GraceUntil) || time.Now().Before(renewed.LeaseUntil) {
		t.Fatalf("renewal did not preserve matching deadlines: %v", err)
	}
	if stale, err := source.Current(ctx, false); stale != nil || !errors.Is(err, ErrSourceUnavailable) {
		t.Fatalf("expired zero-grace lease must not serve stale configuration: %v", err)
	}
}

func TestGraceBackoff(t *testing.T) {
	var calls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(503) }))
	defer ts.Close()
	s := NewHubSource(ts.URL, "zz_test", true)
	snap := &types.RuntimeSnapshot{Config: &types.ProxyConfig{}, LeaseUntil: time.Now().Add(-time.Second), GraceUntil: time.Now().Add(time.Minute)}
	s.snapshot.Store(snap)
	for range 12 {
		if got, err := s.Current(context.Background(), false); err != nil || got != snap {
			t.Fatalf("missing grace snapshot: %v", err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("renewals %d", calls.Load())
	}
	s.Current(context.Background(), true)
	if calls.Load() != 2 {
		t.Fatal("forced refresh suppressed")
	}
	s.snapshot.Store(&types.RuntimeSnapshot{Config: &types.ProxyConfig{}})
	if got, err := s.Current(context.Background(), false); got != nil || err != ErrSourceUnavailable {
		t.Fatal("expired grace reused")
	}
}
