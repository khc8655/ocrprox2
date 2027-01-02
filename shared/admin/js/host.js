/**
 * host.js — LLMProxy2 Host Adapter and Capability Provider
 */

(function () {
  const hostKind = window.__HOST_KIND__ || (location.hostname.includes('hub') ? 'hub' : 'full');

  // The public feed is several MB. Deduplicate capabilities in the browser
  // so the Hub receives one small request and never needs the raw feed.
  function packCatalog(raw) {
    const providers = Object.create(null);
    const index = new Map();
    for (const [provider, source] of Object.entries(raw)) {
      if (!source?.models || Array.isArray(source.models)) continue;
      const ids = Object.create(null);
      for (const [id, m] of Object.entries(source.models)) {
        const row = [m.limit?.context, m.limit?.output, m.reasoning, m.family, m.release_date, m.reasoning_options];
        if (row.every(v => v == null)) throw new Error('invalid_model');
        const key = JSON.stringify(row);
        if (!index.has(key)) index.set(key, index.size);
        ids[id] = index.get(key);
      }
      if (Object.keys(ids).length) providers[provider] = ids;
    }
    if (!index.size) throw new Error('empty_catalog');
    return JSON.stringify({ dict: Array.from(index.keys(), key => JSON.parse(key)), providers });
  }

  // These hosts serve their model list to anyone, so it says nothing about a Key.
  const OPEN_MODEL_LISTS = /^https?:\/\/(integrate\.api\.nvidia\.com|openrouter\.ai)(\/|$)/i;

  // The Hub has no verify endpoint: listing the upstream models with the Key
  // answers the same question. Shaped like the Full node's verdict.
  function hubKeyVerdict(res, baseUrl, latency) {
    const status = res?.ok ? 200 : Number(res?.status) || 0;
    const error = String(res?.error || '');
    let verdict = 'unknown';
    let reason = '';
    if (res?.ok && (res.offline || OPEN_MODEL_LISTS.test(baseUrl || ''))) reason = 'not_checkable';
    else if (res?.ok) verdict = 'valid';
    else if (status === 401 || /API[ _]?key not valid|API_KEY_INVALID|invalid[_ ]api[_ ]?key|pass a valid API key|API key expired/i.test(error)) {
      verdict = 'invalid';
      reason = 'auth_invalid';
    } else if (/location is not supported/i.test(error) || [0, 502, 503, 504].includes(status)) reason = 'hub_unreachable';
    else if (status === 403) reason = 'models_forbidden';
    else if ([404, 405, 501].includes(status)) reason = 'models_unsupported';
    else if (status === 429) reason = 'rate_limited';
    return {
      ok: true, verdict, reason, status, latency_ms: latency, error, persisted: false,
      last_test: { ok: verdict === 'valid', verdict, reason, status, latency_ms: latency, error, at: new Date().toISOString() },
    };
  }

  async function downloadCatalog() {
    for (const host of ['models.dev', 'models.opencode.ai']) {
      try {
        // Never use HOST.request here: it adds the Hub administrator credential.
        const response = await fetch(`https://${host}/api.json`, {
          credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
          signal: AbortSignal.timeout(12000),
        });
        if (!response.ok) continue;
        const body = packCatalog(await response.json());
        if (new TextEncoder().encode(body).length < 1000000) return body;
        break;
      } catch { /* try mirror, then let Hub fetch directly */ }
    }
    return undefined;
  }

  const capabilities = {
    hub: {
      vaultHub: true,
      nodeManager: true,
      vaultClient: false,
      kbModels: false,
      oauthLogin: false,
      usageAndTraces: false,
      systemUpdate: false,
    },
    full: {
      vaultHub: false,
      nodeManager: false,
      vaultClient: true,
      kbModels: true,
      oauthLogin: true,
      usageAndTraces: true,
      systemUpdate: true,
    },
    lite: {
      vaultHub: false,
      nodeManager: false,
      vaultClient: false,
      kbModels: false,
      oauthLogin: false,
      usageAndTraces: false,
      systemUpdate: false,
    },
  }[hostKind] || {
    vaultHub: false,
    nodeManager: false,
    vaultClient: true,
    kbModels: true,
    oauthLogin: true,
    usageAndTraces: true,
    systemUpdate: true,
  };

  const SESSION_MARKER = '__cookie_session__';
  let memoryToken = ''; // fallback when storage is blocked (private browsing)
  let authEpoch = 0;

  function isMaskedVaultToken(val) {
    if (!val || typeof val !== 'string') return false;
    return val.includes('●') || val.includes('•') || val.includes('***') || val.includes('...');
  }

  function normalizeProviderMap(rawMap, defaultOrigin) {
    const out = {};
    for (const [pId, p] of Object.entries(rawMap || {})) {
      if (!p || typeof p !== 'object') continue;
      let apiKeys = Array.isArray(p.api_keys) ? p.api_keys.map((k) => ({ ...k })) : [];
      if (apiKeys.length === 0 && p.keys && typeof p.keys === 'object') {
        apiKeys = Object.entries(p.keys).map(([lbl, secret], idx) => ({
          id: `k_${lbl || idx}`,
          label: lbl,
          key: typeof secret === 'string' ? secret : (secret?.key || ''),
          enabled: typeof secret === 'object' ? secret.enabled !== false : true,
          origin: (typeof secret === 'object' && secret.origin) || p.origin || defaultOrigin || 'vault',
        }));
      }
      out[pId] = {
        ...p,
        name: p.name || pId,
        enabled: p.enabled !== false,
        origin: p.origin || defaultOrigin || 'vault',
        api_keys: apiKeys,
      };
      delete out[pId].keys;
    }
    return out;
  }

  function normalizeImportedConfig(raw, defaultOrigin) {
    const src = raw?.config && typeof raw.config === 'object' ? raw.config : raw || {};
    const providers = normalizeProviderMap(src.providers, defaultOrigin);

    const agentModels = {};
    for (const [mName, m] of Object.entries(src.agent_models || {})) {
      if (!m || typeof m !== 'object') continue;
      let candidates = Array.isArray(m.candidates) ? m.candidates.map((c) => ({ ...c })) : [];
      if (candidates.length === 0 && Array.isArray(m.keys)) {
        candidates = m.keys.map((k) => ({
          provider: k.provider || '',
          key_label: k.key_label || k.key || '',
          target_model: k.target_model || k.model || mName,
          enabled: k.enabled !== false,
          weight: k.weight || 1,
        }));
      }
      agentModels[mName] = {
        routing_strategy: m.routing_strategy || 'sticky_failover',
        active_key: m.active_key || '',
        ...(m.routing_options ? { routing_options: m.routing_options } : {}),
        ...(m.no_reasoning ? { no_reasoning: true } : {}),
        ...(m.force_non_stream ? { force_non_stream: true } : {}),
        ...(m.dimensions ? { dimensions: m.dimensions } : {}),
        enabled: m.enabled !== false,
        candidates,
      };
    }

    const kbModels = {};
    const rawKb = src.kb_models || src.candidates || {};
    for (const [cat, list] of Object.entries(rawKb)) {
      if (!Array.isArray(list)) continue;
      kbModels[cat] = list.map((c) => ({
        provider: c.provider || '',
        key_label: c.key_label || c.key || '',
        model: c.model || c.target_model || '',
        max_concurrency: Number(c.max_concurrency || c.max_conc) || 4,
        enabled: c.enabled !== false,
      }));
    }

    return {
      providers,
      agent_models: agentModels,
      kb_models: kbModels,
      settings: src.settings && typeof src.settings === 'object' ? { ...src.settings } : {},
    };
  }

  const HOST = {
    kind: hostKind,
    capabilities,
    get sessionRevision() { return authEpoch; },

    getToken() {
      // Hub has no login endpoint (the admin password IS the bearer credential), so
      // the value cannot be replaced by a server-issued session token. Keep it in
      // sessionStorage only: it dies with the tab and never lands in the long-lived
      // localStorage profile that any origin script or later user can read back.
      // Full uses the opaque SESSION_MARKER + HttpOnly cookie instead.
      try {
        return sessionStorage.getItem('llmproxy_admin_token') || memoryToken;
      } catch (_) {
        return memoryToken;
      }
    },

    setToken(token) {
      authEpoch++;
      memoryToken = token || '';
      try {
        if (token) {
          sessionStorage.setItem('llmproxy_admin_token', token);
        } else {
          sessionStorage.removeItem('llmproxy_admin_token');
        }
      } catch (_) {}
      // Migrate any value left behind by an older build so it stops persisting.
      try {
        localStorage.removeItem('llmproxy_admin_token');
      } catch (_) {}
      window.dispatchEvent(new Event('llmproxy:session-change'));
    },

    showLogin() {
      const scr = document.getElementById('loginScreen');
      if (scr) {
        scr.hidden = false;
        scr.classList.remove('hidden');
        const err = document.getElementById('loginError');
        if (err) {
          err.hidden = true;
          err.classList.add('hidden');
          err.textContent = '';
        }
        const pwd = document.getElementById('loginPassword');
        if (pwd) pwd.focus();
      }
    },

    hideLogin() {
      const scr = document.getElementById('loginScreen');
      if (scr) {
        scr.hidden = true;
        scr.classList.add('hidden');
      }
    },

    async login(password) {
      if (hostKind === 'full') {
        try {
          const res = await fetch('/api/admin/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password }),
          });
          if (res.ok) {
            HOST.setToken(SESSION_MARKER);
            HOST.hideLogin();
            return { ok: true };
          }
          if (res.status === 429) {
            let retry = '';
            try {
              const body = await res.json();
              if (body && body.retry_after_sec) retry = `（约 ${Math.ceil(body.retry_after_sec / 60)} 分钟后重试）`;
            } catch (_) {}
            HOST.setToken('');
            return { ok: false, error: `尝试过于频繁，已临时锁定${retry}` };
          }
          if (res.status === 401 || res.status === 403 || res.status === 503) {
            let errMsg = '管理员凭据错误，请重试';
            try {
              const body = await res.json();
              if (body && body.error && res.status === 503) errMsg = body.error;
            } catch (_) {}
            HOST.setToken('');
            return { ok: false, error: errMsg };
          }
        } catch (err) {
          return { ok: false, error: err.message || '网络连接失败' };
        }
      }

      // Validate Bearer token against /api/config (Hub stateless KV)
      try {
        const testRes = await fetch('/api/config', {
          credentials: 'same-origin',
          headers: { 'authorization': `Bearer ${password}` },
        });
        if (testRes.status === 429) {
          HOST.setToken('');
          return { ok: false, error: '尝试过于频繁，已临时锁定，请稍后重试' };
        }
        if (testRes.status === 401 || testRes.status === 503) {
          let errMsg = '管理员凭据错误，请重试';
          if (testRes.status === 503) {
            try {
              const body = await testRes.json();
              if (body && body.error) errMsg = body.error;
            } catch (_) {}
          }
          HOST.setToken('');
          return { ok: false, error: errMsg };
        }
        if (!testRes.ok) return { ok: false, error: `登录失败（HTTP ${testRes.status}）` };
        const config = await testRes.json();
        HOST.setToken(password);
        HOST.hideLogin();
        return { ok: true, config };
      } catch (err) {
        return { ok: false, error: err.message || '网络连接失败' };
      }
    },

    async request(path, options = {}) {
      const { allowUpstream401 = false, ...reqOpts } = options || {};
      const requestEpoch = authEpoch;
      const headers = {
        'content-type': 'application/json',
        ...(reqOpts.headers || {}),
      };

      const token = HOST.getToken();
      if (token && token !== SESSION_MARKER && !headers['authorization']) {
        headers['authorization'] = `Bearer ${token}`;
      }

      const send = () =>
        fetch(path, {
          credentials: 'same-origin',
          ...reqOpts,
          headers,
        });

      let res = await send();

      // EdgeOne's edge script fails with HTTP 545 + a plain "Error return from
      // script" body on a fraction of requests (measured ~25% on the live hub,
      // 2026-11-27). It is a load failure of the deployed script, not an answer
      // from our code, so the request never reached a handler and is safe to
      // repeat — for any method, GET included. Without this every save and every
      // refresh randomly "did nothing", which reads exactly like a product bug.
      if (res.status === 545) {
        for (let attempt = 0; attempt < 2 && res.status === 545; attempt++) {
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
          try {
            res = await send();
          } catch (_) {
            break;
          }
        }
      }

      if (res.status === 401) {
        let isUpstream = false;
        if (allowUpstream401) {
          try {
            const b = await res.clone().json();
            // Full auth errors use an error object. Probe failures use a string.
            isUpstream = typeof b?.error === 'string' && b.error !== 'unauthorized';
          } catch (_) {}
        }
        if (!isUpstream && requestEpoch === authEpoch) {
          // Drop the stale credential: otherwise the 3s lane poll keeps retrying
          // with a bad token, and 5 such hits put the admin IP into the 10-minute
          // anti-bruteforce lockout — even for the correct password.
          HOST.setToken('');
          HOST.showLogin();
        }
      }

      return res;
    },

    async getConfig() {
      const headers = hostKind === 'full' ? { 'X-LLMProxy-Access-Origin': location.origin } : undefined;
      const res = await HOST.request('/api/config', { headers });
      if (hostKind === 'hub' && !res.ok) return {ok: false, status: res.status};
      return res.json();
    },

    async saveConfig(config) {
      const res = await HOST.request('/api/config', {
        method: 'POST',
        body: JSON.stringify(config),
      });
      return { status: res.status, data: await res.json() };
    },

    async getNodes(usage) {
      const res = await HOST.request('/api/admin/nodes' + (usage ? '?usage=1' : ''));
      if (hostKind === 'hub' && !res.ok) return {ok: false, status: res.status};
      return res.json();
    },

    async issueNode(data) {
      const res = await HOST.request('/api/admin/nodes', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      return res.json();
    },

    async patchNode(id, data) {
      const res = await HOST.request(`/api/admin/nodes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      });
      return res.json();
    },

    async rotateNode(id) {
      const res = await HOST.request(`/api/admin/nodes/${encodeURIComponent(id)}/rotate`, {
        method: 'POST',
      });
      return res.json();
    },

    // Re-obtain the one-click install command for an existing node. The hub
    // rotates the NODE_TOKEN (KV keeps only the SHA-256 digest), so the caller
    // must treat the returned token as the node's new credential.
    async getNodeInstallCommand(id) {
      const res = await HOST.request(`/api/admin/nodes/${encodeURIComponent(id)}/install-command`);
      return res.json();
    },

    async deleteNode(id) {
      const res = await HOST.request(`/api/admin/nodes/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      return res.json();
    },

    async getUsage(period = 'today', tz = 'Asia/Shanghai') {
      const res = await HOST.request(`/api/admin/usage?period=${period}&tz=${encodeURIComponent(tz)}`);
      return res.json();
    },

    async getTraces() {
      const res = await HOST.request('/api/admin/traces');
      return res.json();
    },

    // Ledger-backed request history (usage.jsonl), so it survives a restart —
    // unlike /api/admin/traces, which only sees the in-memory ring. `failed`
    // narrows to the failed/retried rows server-side.
    async getRecentRequests(limit = 50, failed = false, snapshot = false) {
      const res = await HOST.request(`/api/admin/recent-requests?limit=${limit}${failed ? '&failed=1' : ''}${snapshot ? '&snapshot=1' : ''}`);
      return res.json();
    },

    async getModelActivity() {
      const res = await HOST.request('/api/admin/model-activity');
      return res.json();
    },

    async clearTraces() {
      const res = await HOST.request('/api/admin/traces', { method: 'DELETE' });
      return res.json();
    },

    async getLanes() {
      const res = await HOST.request('/api/lanes');
      return res.json();
    },

    async getCooldowns() {
      const res = await HOST.request('/api/admin/cooldowns');
      return res.json();
    },

    async clearCooldowns(target) {
      const path = target ? `/api/admin/cooldowns?target=${encodeURIComponent(target)}` : '/api/admin/cooldowns';
      const res = await HOST.request(path, { method: 'DELETE' });
      return res.json();
    },

    async probeModels(data) {
      const res = await HOST.request('/api/admin/probe-models', {
        method: 'POST',
        body: JSON.stringify(data),
        allowUpstream401: true,
      });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    async verifyKey(data) {
      if (hostKind === 'hub') {
        const start = Date.now();
        const res = await HOST.probeModels(data);
        return hubKeyVerdict(res, data.base_url, Date.now() - start);
      }
      const res = await HOST.request('/api/admin/verify-key', {
        method: 'POST',
        body: JSON.stringify(data),
        allowUpstream401: true,
      });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    // Model inference test. Full resolves the saved key on the server.
    async testKey(data, { signal } = {}) {
      const res = await HOST.request('/api/admin/test-key', {
        method: 'POST',
        body: JSON.stringify(data),
        signal,
      });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    async detectProvider(data) {
      const res = await HOST.request('/api/admin/detect-provider', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    async getPresetsExtra() {
      const res = await HOST.request('/api/admin/presets-extra');
      try {
        return await res.json();
      } catch (_) {
        return { ok: false };
      }
    },

    async startOAuth(data) {
      const res = await HOST.request('/api/admin/oauth/start', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      return res.json();
    },

    async pollOAuth(data) {
      const res = await HOST.request('/api/admin/oauth/poll', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      return res.json();
    },

    async testCandidate(data, { signal } = {}) {
      const res = await HOST.request('/api/admin/test-candidate', {
        method: 'POST',
        body: JSON.stringify(data),
        signal,
      });
      return res.json();
    },

    async testAgentModel(data) {
      const res = await HOST.request('/api/admin/test-agent-model', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      return res.json();
    },

    // Full only (约定 D): GET /api/admin/providers/preset-status — per-provider
    // preset binding freshness (current_version vs latest_version, has_update).
    // The Hub host has no such endpoint and must never show the entries that
    // depend on it (settings row「预设与中枢同步」, list-row「可更新」).
    async getPresetStatus() {
      const res = await HOST.request('/api/admin/providers/preset-status');
      try {
        return await res.json();
      } catch (_) {
        return { ok: false, status: res.status };
      }
    },

    // Full only (约定 D): POST /api/admin/providers/sync — the one-click preset
    // update. Only ever runs on an operator's click; no timers, no startup hooks.
    // Partial failures still return 200 with per-provider errors.
    async syncProviders(provider = '') {
      const scope = provider ? `?provider=${encodeURIComponent(provider)}` : '';
      const res = await HOST.request(`/api/admin/providers/sync${scope}`, { method: 'POST' });
      try {
        return await res.json();
      } catch (_) {
        return { ok: false, status: res.status };
      }
    },

    async exportConfig() {
      if (hostKind === 'hub') {
        const cfg = await HOST.getConfig();
        const json = JSON.stringify(cfg, null, 2);
        return {
          ok: true,
          blob: async () => new Blob([json], { type: 'application/json' }),
          json: async () => cfg,
        };
      }
      return HOST.request('/api/admin/config/export');
    },

    async importConfig(data) {
      if (hostKind === 'hub') {
        const mode = data?.mode || 'merge';
        const raw = data?.config || data || {};
        const cur = await HOST.getConfig();
        const norm = normalizeImportedConfig(raw, 'vault');
        const target = mode === 'overwrite'
          ? {
              _version: cur?._version || 1,
              providers: norm.providers,
              search_providers: norm.search_providers,
              search_selection: norm.search_selection,
              agent_models: norm.agent_models,
              kb_models: norm.kb_models,
              settings: { ...(cur?.settings || {}), ...(norm.settings || {}) },
            }
          : {
              ...cur,
              providers: { ...(cur?.providers || {}), ...norm.providers },
              search_providers: { ...(cur?.search_providers || {}), ...norm.search_providers },
              search_selection: norm.search_selection?.search?.length || norm.search_selection?.fetch
                ? norm.search_selection
                : (cur?.search_selection || { search: [], fetch: '' }),
              agent_models: { ...(cur?.agent_models || {}), ...norm.agent_models },
              kb_models: { ...(cur?.kb_models || {}), ...norm.kb_models },
              settings: { ...(cur?.settings || {}), ...(norm.settings || {}) },
            };
        const saved = await HOST.saveConfig(target);
        return saved?.data || saved || { ok: true };
      }
      const res = await HOST.request('/api/admin/config/import', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      return res.json();
    },

    async getAccessInfo() {
      const res = await HOST.request('/api/admin/access-info');
      try {
        return await res.json();
      } catch (_) {
        return { ok: false };
      }
    },

    async updateAccessKey(data) {
      const res = await HOST.request('/api/admin/access-key', {
        method: 'POST',
        body: JSON.stringify(data),
      });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok };
      }
    },

    // Per-model capability (context/output limits, reasoning effort ladder,
    // toggle, token budget). The catalog is a 1.6 MB artifact and never rides on
    // the config payload: the console asks about exactly one (preset, model)
    // pair, at the moment an operator fills an upstream model or edits a
    // candidate. Both hosts answer the same shape; only the transport differs:
    //   Full -> POST /api/admin/model-catalog/lookup {preset_id, model_id}
    //           (node-local store: embedded bundle, or the Hub-pulled cache)
    //   Hub  -> GET  /api/admin/model-catalog/lookup?preset=…&model=…
    //           (KV catalog + the same provider map / overrides the node ships)
    // found:false means "not in the catalog" — the caller falls back to its
    // preset rules and must never read it as "no capability".
    async modelInfo(presetId, modelId) {
      const preset = String(presetId || '').trim();
      const model = String(modelId || '').trim();
      if (!preset || !model) return { ok: false, found: false, error: 'preset_and_model_required' };
      const path = hostKind === 'hub'
        ? `/api/admin/model-catalog/lookup?preset=${encodeURIComponent(preset)}&model=${encodeURIComponent(model)}`
        : '/api/admin/model-catalog/lookup';
      const res = hostKind === 'hub'
        ? await HOST.request(path)
        : await HOST.request(path, {
            method: 'POST',
            body: JSON.stringify({ preset_id: preset, model_id: model }),
          });
      try {
        return await res.json();
      } catch (_) {
        return { ok: false, found: false, status: res.status };
      }
    },

    // Hub only: the model catalog's own meta + explicit pull from models.dev.
    // The console never refreshes the catalog behind the operator's back — the
    // settings card is the single place that reaches the internet.
    async getModelCatalogMeta() {
      const res = await HOST.request('/api/admin/model-catalog');
      try {
        return await res.json();
      } catch (_) {
        return { ok: false, status: res.status };
      }
    },

    async updateModelCatalog() {
      const res = await HOST.request('/api/admin/model-catalog/update', { method: 'POST', body: await downloadCatalog() });
      try {
        return { status: res.status, ...(await res.json()) };
      } catch (_) {
        return { ok: false, status: res.status };
      }
    },

    async importVaultRoute(template, name) {
      const res = await HOST.request('/api/admin/routes/import', {
        method: 'POST',
        body: JSON.stringify({ template, name }),
      });
      return res.json();
    },

    async fetchVaultManifest(customHubUrl, customToken) {
      if (hostKind === 'full') {
        // POST body: the node token must not ride in the URL, where access/CDN logs
        // would retain it (the /api/vault/fetch proxy already uses the same shape).
        const payload = {};
        const hubUrl = typeof customHubUrl === 'string' ? customHubUrl.trim() : '';
        const nodeToken = typeof customToken === 'string' ? customToken.trim() : '';
        if (hubUrl) payload.hub_url = hubUrl;
        if (nodeToken && !isMaskedVaultToken(nodeToken)) {
          payload.node_token = nodeToken;
        }
        const res = await HOST.request('/api/vault/manifest', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        try {
          return await res.json();
        } catch (_) {
          return { ok: res.ok, status: res.status };
        }
      }
      const res = await HOST.request('/api/vault/manifest');
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    async fetchVaultCredentials(provider, key_label, customHubUrl, customToken, keys) {
      if (hostKind === 'full') {
        const hubUrl = typeof customHubUrl === 'string' ? customHubUrl.trim() : '';
        const nodeToken = typeof customToken === 'string' ? customToken.trim() : '';
        const payload = { provider };
        if (key_label !== undefined) payload.key_label = key_label;
        if (Array.isArray(keys)) payload.keys = keys;
        if (hubUrl) payload.hub_url = hubUrl;
        if (nodeToken && !isMaskedVaultToken(nodeToken)) {
          payload.node_token = nodeToken;
        }
        const res = await HOST.request('/api/vault/fetch', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        try {
          return await res.json();
        } catch (_) {
          return { ok: res.ok, status: res.status };
        }
      }
      const payload = { provider };
      if (key_label !== undefined) payload.key_label = key_label;
      if (Array.isArray(keys)) payload.keys = keys;
      const res = await HOST.request('/api/vault/fetch', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    async logout() {
      HOST.setToken('');
      if (hostKind === 'full') {
        try {
          await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'same-origin' });
        } catch (_) {}
      }
    },

    async getSystemVersion() {
      const res = await HOST.request('/api/admin/system/version');
      try {
        return await res.json();
      } catch (_) {
        return { ok: false };
      }
    },

    async checkSystemUpdate() {
      const res = await HOST.request('/api/admin/system/check-update');
      try {
        return await res.json();
      } catch (_) {
        return { ok: false };
      }
    },

    async setGithubMirror(enabled) {
      const res = await HOST.request('/api/admin/system/mirror', { method: 'POST', body: JSON.stringify({ enabled }) });
      try {
        return await res.json();
      } catch (_) {
        return { ok: false };
      }
    },

    async upgradeSystem() {
      const res = await HOST.request('/api/admin/system/upgrade', { method: 'POST' });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },

    async restartService() {
      const res = await HOST.request('/api/admin/restart', { method: 'POST' });
      try {
        return await res.json();
      } catch (_) {
        return { ok: res.ok, status: res.status };
      }
    },
  };

  HOST.api = HOST;

  window.HOST = HOST;
})();
