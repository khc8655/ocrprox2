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
if (method === 'GET' && action === 'data') {
const text = await readCatalogText(kv);
if (!text) return jsonResponse({ ok: false, error: 'catalog_not_found' }, 404);
return new Response(text, {
status: 200,
headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});
}
if (method === 'GET' && !action) {
return jsonResponse({ ok: true, ...(await meta(kv)) }, 200);
}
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
const fallback = lookupByModelID(catalog, model);
return jsonResponse({ ok: true, ...(fallback.found ? fallback : exact) }, 200);
}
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
export default {
async fetch(request, env, context) {
const kv = resolveKvBinding(context || env, env?.KV || env?.EDGE_KV);
const resolvedEnv = resolveEnv(env || context);
const fetchImpl = context?.fetch?.bind(context) || resolvedEnv?.fetchImpl;
return handleModelCatalogRequest(request, resolvedEnv, kv, fetchImpl);
},
};