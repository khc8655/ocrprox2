/**
 * Model catalog admin API.
 *
 *   POST /api/admin/model-catalog/update        pull models.dev, slim it, store in KV
 *   GET  /api/admin/model-catalog               catalog meta for the settings page
 *   GET  /api/admin/model-catalog/data          raw catalog JSON (what a Full node pulls)
 *   GET  /api/admin/model-catalog/lookup?preset=…&model=…
 *                                               one (preset, model) capability
 *
 * update and meta require the Hub admin credential. /data additionally accepts
 * a valid enabled Full node token (authenticateVaultCaller, same as
 * /api/vault/*): a node syncs its catalog cache with NODE_TOKEN and never holds
 * the Hub admin password. Lite tokens get 403 — lite does not consume the
 * catalog (it would blow the 1 MB node-config body limit).
 *
 * /lookup serves the Hub console itself (route-editor reasoning dropdown and the
 * add-model capability summary), so it stays admin-only; a Full node has its own
 * POST /api/admin/model-catalog/lookup backed by the embedded bundle.
 *
 * Failures during an update never touch KV: an unreachable upstream or an
 * invalid payload leaves the previously stored catalog exactly as it was.
 */

import { checkAdminAuth, resolveKvBinding, resolveEnv } from '../../lib/config.js';
import { loadCatalog, lookup, lookupByModelID, meta, readCatalogText, saveCatalog, slimModelsDev, unpackCatalog } from '../../lib/model-catalog.js';
import { OVERRIDES, PROVIDER_MAP } from '../../lib/generated-model-map.js';
import { authenticateVaultCaller } from '../../lib/vaultauth.js';

const MODELS_DEV_SOURCES = [
  { url: 'https://models.dev/api.json', timeout: 12000 },
  { url: 'https://models.opencode.ai/api.json', timeout: 8000 },
];

function jsonResponse(payload, status, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

export async function handleModelCatalogRequest(request, env, kv, fetchImpl = globalThis.fetch?.bind(globalThis)) {
  // Auth is per-action: GET /data is node-consumable (a Full node syncs its
  // catalog cache with its node token, same rule as /api/vault/*), while meta
  // and update stay admin-only (update writes KV and reaches the internet).
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const parts = url.pathname.split('/').filter(Boolean);
  const idx = parts.indexOf('model-catalog');
  const action = idx >= 0 && parts.length > idx + 1 ? parts[idx + 1] : null;

  if (method === 'GET' && action === 'data') {
    const auth = await authenticateVaultCaller(request, env, kv);
    if (!auth.ok) return auth.response;
  } else {
    const authErr = checkAdminAuth(request, env);
    if (authErr) return authErr;
  }

  // GET /api/admin/model-catalog/data — the raw catalog text, byte-for-byte as stored.
  if (method === 'GET' && action === 'data') {
    const text = await readCatalogText(kv);
    if (!text) return jsonResponse({ ok: false, error: 'catalog_not_found' }, 404);
    return new Response(text, {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  // GET /api/admin/model-catalog — meta only (present / fetched_at / model_count / bytes).
  if (method === 'GET' && !action) {
    return jsonResponse({ ok: true, ...(await meta(kv)) }, 200);
  }

  // GET /api/admin/model-catalog/lookup?preset=deepseek&model=deepseek-v4-pro
  // Query params (not a token in the URL's path): both values are model ids, not
  // credentials. found=false means "not in the catalog" — the caller must fall
  // back to its preset rules instead of reading it as "no capability".
  if (method === 'GET' && action === 'lookup') {
    const catalog = await loadCatalog(kv);
    if (!catalog) return jsonResponse({ ok: false, error: 'catalog_not_found' }, 404);
    const preset = (url.searchParams.get('preset') || '').trim();
    const model = (url.searchParams.get('model') || '').trim();
    if (!preset || !model) {
      return jsonResponse({ ok: false, error: 'preset_and_model_required' }, 400);
    }
    const exact = lookup(catalog, PROVIDER_MAP, OVERRIDES, preset, model);
    if (exact.found) return jsonResponse({ ok: true, ...exact }, 200);
    // Same-named fallback: an unbound provider (reseller) still gets the vendor's
    // canonical numbers, labelled as such by the console.
    const fallback = lookupByModelID(catalog, model);
    return jsonResponse({ ok: true, ...(fallback.found ? fallback : exact) }, 200);
  }

  // POST /api/admin/model-catalog/update
  if (method === 'POST' && action === 'update') {
    let catalog;
    const now = new Date().toISOString();
    if (request.body) {
      try {
        catalog = unpackCatalog(await request.json(), now);
      } catch {
        return jsonResponse({ ok: false, error: 'catalog_invalid' }, 400);
      }
    } else {
      const failures = [];
      for (const { url, timeout } of MODELS_DEV_SOURCES) {
        try {
          const res = await fetchImpl(url, {
            headers: { accept: 'application/json', 'accept-encoding': 'gzip' },
            signal: globalThis.AbortSignal?.timeout?.(timeout),
          });
          if (!res?.ok) {
            failures.push(`http_${res?.status || 'none'}`);
            continue;
          }
          const text = await res.text();
          try {
            catalog = slimModelsDev(JSON.parse(text), now);
            break;
          } catch (err) {
            failures.push(err instanceof SyntaxError ? 'models.dev_invalid' : 'catalog_invalid');
          }
        } catch (err) {
          failures.push(['TimeoutError', 'AbortError'].includes(err?.name) ? 'timeout' : 'network_error');
        }
      }
      if (!catalog) {
        const error = failures.find(f => f.endsWith('_invalid')) || 'models.dev_unreachable';
        return jsonResponse({ ok: false, error, detail: failures.join(' / ') }, error === 'catalog_invalid' ? 500 : 502);
      }
    }
    let bytes;
    try {
      bytes = await saveCatalog(kv, JSON.stringify(catalog));
    } catch (err) {
      const error = err.message === 'catalog_write_failed' ? err.message : 'catalog_invalid';
      return jsonResponse({ ok: false, error }, 500);
    }

    return jsonResponse(
      { ok: true, fetched_at: catalog.fetched_at, model_count: catalog.model_count, bytes },
      200
    );
  }

  if (method === 'GET' || method === 'POST') {
    return jsonResponse({ ok: false, error: action ? 'not_found' : 'method_not_allowed' }, action ? 404 : 405);
  }
  return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
}

// EdgeOne Pages standard entry points
export async function onRequest(context) {
  const kv = resolveKvBinding(context);
  const env = resolveEnv(context);
  const fetchImpl = context?.fetch?.bind(context) || env?.fetchImpl;
  return handleModelCatalogRequest(context.request, env, kv, fetchImpl);
}

export async function onRequestGet(context) {
  return onRequest(context);
}

export async function onRequestPost(context) {
  return onRequest(context);
}

export async function onRequestPut(context) {
  return onRequest(context);
}

export async function onRequestPatch(context) {
  return onRequest(context);
}

export async function onRequestDelete(context) {
  return onRequest(context);
}

// EdgeOne fetch entry point
export default {
  async fetch(request, env, context) {
    const kv = resolveKvBinding(context || env, env?.KV || env?.EDGE_KV);
    const resolvedEnv = resolveEnv(env || context);
    const fetchImpl = context?.fetch?.bind(context) || resolvedEnv?.fetchImpl;
    return handleModelCatalogRequest(request, resolvedEnv, kv, fetchImpl);
  },
};