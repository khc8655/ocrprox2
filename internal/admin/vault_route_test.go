package admin

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestVaultRouteImport(t *testing.T) {
	srv, local, mux := newPresetTestServer(t)
	const endpoint = "/api/admin/routes/import"
	snapshot := func() *types.ProxyConfig {
		t.Helper()
		snap, err := local.Current(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		return snap.Config
	}
	_, err := local.MergeVaultConfig(map[string]*types.ProviderConfig{
		"zz_first": {
			Name: "Existing provider", BaseURL: "https://existing.example/v1", Enabled: true,
			APIKeys: []*types.KeyEntry{{Label: "keep-disabled", Key: "test-keep-0123456789", Enabled: false}},
		},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	before := snapshot()
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/vault/manifest":
			_, _ = w.Write([]byte(`{"ok":true,"providers":{
				"zz_first":{"enabled":true,"keys":["specific","extra"]},
				"zz_second":{"enabled":true,"keys":["fallback"]},
				"zz_bad_gateway":{"enabled":true,"keys":["missing"]},
				"zz_absent":{"enabled":true,"keys":["missing"]}
			},"agent_models":{
				"fetch_failure":{"candidates":[{"provider":"zz_bad_gateway","enabled":true}]},
				"unavailable":{"candidates":[{"provider":"zz_first","key_label":"specific","enabled":true},{"provider":"zz_absent","key_label":"missing","enabled":true}]},
				"original":{"routing_strategy":"round_robin","routing_options":{"affinity":"turn","first_byte_timeout_sec":21},"candidates":[
					{"provider":"zz_first","key_label":"specific","target_model":"first-model","enabled":true,"max_concurrency":4},
					{"provider":"zz_second","key_label":"fallback","enabled":true}
				]}
			}}`))
		case "/api/vault/fetch":
			var req struct {
				Provider string   `json:"provider"`
				Keys     []string `json:"keys"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var providerConfig string
			switch req.Provider {
			case "zz_first":
				if !reflect.DeepEqual(req.Keys, []string{"specific"}) {
					t.Errorf("expected to fetch just the missing label, got %v", req.Keys)
				}
				providerConfig = `{"name":"Hub copy","base_url":"https://new.example/v1","keys":{"specific":"test-key-0123456789","extra":"test-extra-0123456789"}}`
			case "zz_second":
				providerConfig = `{"base_url":"https://a.example/v1","model_aliases":{"original":"aliased-model"},"keys":{"fallback":"test-fallback-0123456789"}}`
			case "zz_absent":
				providerConfig = `{"base_url":"https://b.example/v1","keys":{}}`
			default:
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"provider_config":` + providerConfig + `}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(hub.Close)
	srv.SetDefaultVault(hub.URL, "fixture-node-token")
	srv.SetHTTPClient(hub.Client())

	failed := doPresetReq(t, mux, http.MethodPost, endpoint, `{"template":"fetch_failure"}`)
	if failed.Code != http.StatusBadGateway || !strings.Contains(failed.Body.String(), `"error":"hub_provider_failed"`) ||
		!strings.Contains(failed.Body.String(), `"provider":"zz_bad_gateway"`) {
		t.Fatalf("expected a supplier-specific fetch failure: %d %s", failed.Code, failed.Body.String())
	}

	rejected := doPresetReq(t, mux, http.MethodPost, endpoint, `{"template":"unavailable"}`)
	if rejected.Code != http.StatusConflict || !strings.Contains(rejected.Body.String(), "source_unavailable") {
		t.Fatalf("dead source must fail import: %d %s", rejected.Code, rejected.Body.String())
	}
	if cfg := snapshot(); cfg.Version != before.Version || len(cfg.Providers["zz_first"].APIKeys) != 1 || len(cfg.AgentModels) != 0 {
		t.Fatal("failed import left partial dependencies or a route")
	}

	saved := doPresetReq(t, mux, http.MethodPost, endpoint, `{"template":"original","name":"renamed"}`)
	if saved.Code != http.StatusOK || strings.Contains(saved.Body.String(), "test-key") {
		t.Fatalf("expected result without Key material: %d %s", saved.Code, saved.Body.String())
	}
	cfg := snapshot()
	p := cfg.Providers["zz_first"]
	if p.Name != "Existing provider" || p.BaseURL != "https://existing.example/v1" || len(p.APIKeys) != 2 || p.APIKeys[0].Enabled {
		t.Fatal("import changed existing provider fields or disabled Key")
	}
	route := cfg.AgentModels["renamed"]
	if route == nil || !route.Enabled || route.Origin != "local" || route.RoutingStrategy != "round_robin" ||
		route.Options().Affinity != "turn" || route.Options().FirstByteTimeoutSec != 21 ||
		len(route.Candidates) != 2 || route.Candidates[0].MaxConc != 4 || route.Candidates[1].TargetModel != "aliased-model" {
		t.Fatalf("template semantics were not preserved: %+v", route)
	}
	conflict := doPresetReq(t, mux, http.MethodPost, endpoint, `{"template":"unavailable","name":"renamed"}`)
	if conflict.Code != http.StatusConflict || !strings.Contains(conflict.Body.String(), "route_exists") || snapshot().Version != cfg.Version {
		t.Fatalf("same-name import must leave the original untouched: %d %s", conflict.Code, conflict.Body.String())
	}
}

func TestVaultRouteImportSkipsUnusableSources(t *testing.T) {
	srv, local, mux := newPresetTestServer(t)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/vault/manifest" {
			_, _ = w.Write([]byte(`{"ok":true,"providers":{"zz/bad":{"enabled":true,"keys":["k"]},"zz_good":{"enabled":true,"keys":["k"]}},"agent_models":{
				"mixed":{"candidates":[{"provider":"zz/bad","key_label":"k","enabled":true},{"provider":"zz_good","key_label":"k","enabled":true},{"provider":"zz_good","key_label":"gone","enabled":true}]},
				"none":{"candidates":[{"provider":"zz/bad","key_label":"k","enabled":true}]}
			}}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"provider_config":{"base_url":"https://a.example/v1","keys":{"k":"test-key-0123456789"}}}`))
	}))
	t.Cleanup(hub.Close)
	srv.SetDefaultVault(hub.URL, "fixture-node-token")
	srv.SetHTTPClient(hub.Client())

	rejected := doPresetReq(t, mux, http.MethodPost, "/api/admin/routes/import", `{"template":"none"}`)
	if rejected.Code != http.StatusConflict || !strings.Contains(rejected.Body.String(), `"provider":"zz/bad"`) {
		t.Fatalf("a route with no usable source must name it: %d %s", rejected.Code, rejected.Body.String())
	}
	saved := doPresetReq(t, mux, http.MethodPost, "/api/admin/routes/import", `{"template":"mixed"}`)
	if saved.Code != http.StatusOK || !strings.Contains(saved.Body.String(), `"skipped":[{"provider":"zz/bad","key_label":"k"},{"provider":"zz_good","key_label":"gone"}]`) {
		t.Fatalf("import: %d %s", saved.Code, saved.Body.String())
	}
	snap, err := local.Current(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if route := snap.Config.AgentModels["mixed"]; route == nil || route.Kind != "route" || len(route.Candidates) != 1 || route.Candidates[0].Provider != "zz_good" {
		t.Fatalf("saved route: %+v", route)
	}
}

func TestVaultProviderIDs(t *testing.T) {
	for id, want := range map[string]bool{
		"agnes cn": true, "zz_a.b-1": true, "a": true,
		" lead": false, "trail ": false, `a"b`: false, "a<b>": false, "a/b": false, "": false,
	} {
		if got := vaultProviderIDPattern.MatchString(id); got != want {
			t.Errorf("%q: got %v", id, got)
		}
	}
}
