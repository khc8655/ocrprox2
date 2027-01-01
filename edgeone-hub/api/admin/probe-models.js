import { checkAdminAuth, isMaskedSecret, resolveKvBinding, resolveEnv, loadConfig, findUnmaskedKey } from '../../lib/config.js';
import { getPresetMap } from '../../lib/presets.js';
import { resolveModelsUrl, scrubSecrets, extractModelIds, isSafePublicHttpUrl, vertexMode, vertexModels, vertexProbeModel, vertexKeyBase } from '../../lib/models.js';

const isMaskedKey = isMaskedSecret;

const PROBE_TIMEOUT_MS = 15000;

function json(payload, init = {}) {
  return new Response(JSON.stringify(payload), { ...init, headers: { 'content-type': 'application/json' } });
}

export async function handleProbeModels(request, env, fetchImplOrOpts) {
  const authErr = checkAdminAuth(request, env);
  if (authErr) return authErr;

  const method = request.method.toUpperCase();
  if (method !== 'POST') {
    return new Response(
      JSON.stringify({ ok: false, error: 'method_not_allowed' }),
      { status: 405, headers: { 'content-type': 'application/json' } }
    );
  }

  let body = {};
  try {
    body = await request.json();
  } catch (_) {
    return new Response(
      JSON.stringify({ ok: false, error: 'invalid_json_body' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }

  let apiKey = typeof (body.api_key || body.key) === 'string' ? (body.api_key || body.key).trim() : '';
  const provider = body.provider;
  const keyLabel = body.key_label || body.keyLabel || '';
  let baseUrl = body.base_url || body.baseUrl;
  let apiType = body.api_type || body.apiType;
  let targetProvider;

  if (provider) {
    const kv = resolveKvBinding(env);
    const config = await loadConfig(kv);
    const prov = config?.providers?.[provider];
    targetProvider = prov || {};
    const defaults = getPresetMap()[prov?.preset_id || provider];
    if (!Object.keys(targetProvider.adapter_rules || {}).length && defaults) targetProvider = { ...targetProvider, adapter_rules: defaults.adapter_rules };
    if (prov && (!apiKey || isMaskedKey(apiKey))) {
      const resolvedKey = findUnmaskedKey(prov, keyLabel);
      if (resolvedKey) {
        apiKey = resolvedKey;
        const presets = getPresetMap();
        baseUrl = prov.base_url || presets[prov.preset_id || provider]?.base_url || '';
        baseUrl = vertexKeyBase(baseUrl, (prov.api_keys || []).find((k) => k?.key === resolvedKey));
        apiType = prov.api_type || apiType;
      } else {
        baseUrl = baseUrl || prov.base_url;
        apiType = apiType || prov.api_type;
      }
    }
  }

  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return new Response(
      JSON.stringify({ ok: false, error: 'api_key_required' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }

  if (isMaskedKey(apiKey)) {
    return new Response(
      JSON.stringify({ ok: false, error: 'cannot_probe_with_masked_key' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }

  if (!baseUrl && provider) {
    const presets = getPresetMap();
    if (presets[provider]?.base_url) {
      baseUrl = presets[provider].base_url;
    }
  }

  if (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim()) {
    return new Response(
      JSON.stringify({ ok: false, error: 'base_url_required' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }

  const mode = vertexMode(baseUrl);
  const vertex = mode === 'project';
  const express = mode === 'express';
  const cleanKey = apiKey.trim();
  // A Vertex listing is the location's built-in list; the address says which.
  const at = mode ? baseUrl.replace(/\/+$/, '').replace(/\/endpoints\/openapi$/, '') : '';
  const location = /\/locations\/([^/]+)/.exec(at)?.[1] || '';
  const listed = () => (baseUrl.replace(/\/+$/, '').endsWith('/endpoints/openapi')
    ? vertexModels(location).map((id) => `google/${id}`) : vertexModels(location));
  if (cleanKey.startsWith('{') && (mode || /"private_key"/.test(cleanKey))) {
    let account;
    try { account = JSON.parse(cleanKey); } catch (_) {}
    if (vertex && account?.type === 'service_account' && account.client_email && account.private_key &&
        (!baseUrl.includes('{project_id}') || /^[a-z0-9][a-z0-9.:-]*$/.test(account.project_id || ''))) {
      return json({ ok: true, offline: true, models: listed() });
    }
    return json({ ok: false, error: 'Vertex AI 服务账号 JSON 需要有效的 Google Cloud 项目地址和凭据' }, { status: 400 });
  }
  if (vertex && /[{}]/.test(baseUrl)) {
    return new Response(
      JSON.stringify({ ok: false, error: '请在 Vertex AI 接口地址中填入实际项目 ID 和区域' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }
  const targetUrl = mode
    ? `${at}/publishers/google/models/${vertexProbeModel(location)}:countTokens`
    : resolveModelsUrl(baseUrl, targetProvider);
  if (!isSafePublicHttpUrl(targetUrl)) {
    return new Response(
      JSON.stringify({ ok: false, valid: false, error: 'unsafe_upstream_url' }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }

  const fetchFn =
    typeof fetchImplOrOpts === 'function'
      ? fetchImplOrOpts
      : fetchImplOrOpts?.fetchImpl || env?.fetchImpl || globalThis.fetch;

  const authHeader = cleanKey.startsWith('Bearer ') ? cleanKey : `Bearer ${cleanKey}`;
  // As the node signs it: an API key by its own header; an OAuth token, and
  // the OpenAI-compatible endpoint, as a bearer.
  const keyed = express || (vertex && !/\/endpoints\/openapi\/*$/.test(baseUrl) && !cleanKey.startsWith('ya29.'));
  const headers = keyed
    ? { accept: 'application/json', 'content-type': 'application/json', 'x-goog-api-key': cleanKey }
    : { accept: 'application/json', authorization: authHeader, ...(mode ? { 'content-type': 'application/json' } : {}) };

  if (!mode && (provider === 'anthropic' || provider === 'claude' || apiType === 'anthropic-messages')) {
    headers['x-api-key'] = cleanKey.replace(/^Bearer\s+/i, '');
    headers['anthropic-version'] = '2023-06-01';
  }

  let resp;

  try {
    resp = await fetchFn(targetUrl, {
      redirect: 'manual',
      headers,
      signal: globalThis.AbortSignal?.timeout?.(PROBE_TIMEOUT_MS),
      ...(mode ? { method: 'POST', redirect: 'manual', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }) } : { method: 'GET' }),
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        ok: false,
        status: 0,
        error: scrubSecrets(err?.message || 'network_error', [cleanKey]),
      }),
      { status: 502, headers: { 'content-type': 'application/json' } }
    );
  }

  if (!resp.ok) {
    let errorMsg = `Upstream returned status ${resp.status}`;
    try {
      const errData = await resp.json();
      if (errData?.error?.message) {
        errorMsg = errData.error.message;
      } else if (typeof errData?.error === 'string') {
        errorMsg = errData.error;
      } else if (errData?.message) {
        errorMsg = errData.message;
      }
    } catch (_) {
      try {
        const rawText = await resp.text();
        if (rawText && rawText.length < 256) {
          errorMsg = rawText;
        }
      } catch (_) {}
    }

    const httpStatus = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
    return new Response(
      JSON.stringify({
        ok: false,
        status: resp.status,
        error: scrubSecrets(errorMsg, [cleanKey]),
      }),
      { status: httpStatus, headers: { 'content-type': 'application/json' } }
    );
  }

  // Parse upstream models response
  let data;
  try {
    data = await resp.json();
  } catch (_) {
    return new Response(
      JSON.stringify({ ok: false, error: 'invalid_json_from_upstream' }),
      { status: 502, headers: { 'content-type': 'application/json' } }
    );
  }

  if (mode && !(data?.totalTokens > 0)) {
    return json({ ok: false, error: 'Vertex AI 未返回有效的 Token 计数' }, { status: 502 });
  }
  const models = mode ? listed() : extractModelIds(data);
  return new Response(
    JSON.stringify({
      ok: true,
      models,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

// EdgeOne Pages standard entry points
export async function onRequest(context) {
  const env = resolveEnv(context);
  const fetchImpl = context?.fetch || env?.fetchImpl || globalThis.fetch;
  return handleProbeModels(context.request, env, fetchImpl);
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
    const resolvedEnv = resolveEnv(env || context);
    const fetchImpl = context?.fetch || resolvedEnv?.fetchImpl || globalThis.fetch;
    return handleProbeModels(request, resolvedEnv, fetchImpl);
  },
};
