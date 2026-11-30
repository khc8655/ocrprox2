import { loadConfig, resolveKvBinding, resolveEnv } from '../../lib/config.js';
import { checkVaultAuth } from '../../lib/vaultauth.js';
import { getPresetMap } from '../../lib/presets.js';
import { touchNodeLastSeen } from '../../lib/nodes.js';
import { ruleHash } from '../../lib/rulehash.js';

export async function handleVaultManifestRequest(request, env, kv) {
  const auth = await checkVaultAuth(request, env, kv);
  if (!auth.ok) return auth.response;

  const config = await loadConfig(kv);
  const presetsMap = getPresetMap();

  if (!auth.isAdmin && auth.node) {
    const clientIp =
      (request.headers.get('eo-connecting-ip') ||
        request.headers.get('cf-connecting-ip') ||
        request.headers.get('x-forwarded-for') ||
        '')
        .split(',')[0]
        .trim() || null;
    let usageDigest = null;
    const usageHeader = request.headers.get('x-node-usage');
    if (usageHeader && usageHeader.length < 8192) {
      try {
        usageDigest = JSON.parse(usageHeader);
      } catch (_) {}
    }
    try {
      await touchNodeLastSeen(auth.node.id, kv, config._version || 1, {
        ip: clientIp,
        binaryVersion: (request.headers.get('x-node-version') || '').trim(),
        usage: usageDigest,
      });
    } catch (_) {}
  }
  const scopeProvs = !auth.isAdmin ? (auth.node?.scope?.providers || ['*']) : ['*'];
  const allowAllProvs = auth.isAdmin || scopeProvs.includes('*');
  const scopeModels = !auth.isAdmin ? (auth.node?.scope?.models || ['*']) : ['*'];
  const allowAllModels = auth.isAdmin || scopeModels.includes('*');

  const manifest = {};
  for (const [pId, pData] of Object.entries(config.providers || {})) {
    if (!pData || pData.origin === 'local' || pData.is_local) continue;
    if (!allowAllProvs && !scopeProvs.includes(pId)) continue;

    // Mirror the routing projection in lib/projection.js: enabled, non-local keys with
    // actual key material are exportable. A key without material would be listed here
    // as fetchable while the runtime projection drops it (and a per-label fetch would
    // silently return nothing), so it must not appear in the manifest.
    const exportableKeys = (pData.api_keys || [])
      .filter((k) => k && k.enabled && k.origin !== 'local' && !k.is_local && k.key)
      .map((k) => k.label || k.id);

    if (exportableKeys.length === 0) continue;

    let rules = pData.adapter_rules;
    if (!rules && pData.preset_id && presetsMap[pData.preset_id]?.adapter_rules) {
      rules = presetsMap[pData.preset_id].adapter_rules;
    }

    // The preset version this provider's rules come from. Full nodes compare it
    // against their own library to decide whether the 「可更新」 badge is honest;
    // without it the node can only guess (it used to report "no update" whenever
    // the version was unknown, which hid real updates).
    const presetVersion = pData.preset_version
      || (pData.preset_id && presetsMap[pData.preset_id]?.version) || '';

    manifest[pId] = {
      name: pData.name || pId,
      enabled: Boolean(pData.enabled),
      preset_id: pData.preset_id || '',
      ...(presetVersion ? { preset_version: presetVersion } : {}),
      base_url: pData.base_url || '',
      anthropic_base_url: pData.anthropic_base_url || '',
      keys: exportableKeys,
      rule_hash: ruleHash(rules || {}),
      adapter_rules: rules || {},
      // Provider-wide RPM ceiling; the console shows it before a fetch so the operator
      // knows what the node is about to adopt.
      rpm_per_key: Number(pData.rpm_per_key) || 0,
    };
  }

  // Route templates (agent_models) mirror the routing projection in lib/projection.js:
  // enabled routes only, filtered by the caller's model scope, and every candidate must
  // reference a provider that survived into this manifest's providers section — dead
  // candidates are culled and a route with none left is dropped. Metadata only:
  // candidates carry key labels, never plaintext key material.
  const agentModels = {};
  for (const [mName, mRoute] of Object.entries(config.agent_models || {})) {
    if (!mRoute || !mRoute.enabled) continue;
    if (!allowAllModels && !scopeModels.includes(mName)) continue;

    const candidates = (mRoute.candidates || [])
      .filter((c) => {
        if (!c?.enabled || !Object.hasOwn(manifest, c.provider)) return false;
        const provider = manifest[c.provider];
        return provider.enabled && (!c.key_label || mRoute.allow_key_fallback || provider.keys.includes(c.key_label));
      })
      .map((c) => ({
        provider: c.provider,
        key_label: c.key_label || '',
        target_model: c.target_model || '',
        enabled: true,
        weight: Number(c.weight) || 0,
        // Same field name as the runtime projection passthrough and the node's
        // RouteCandidate JSON tag, so template import keeps the per-candidate cap.
        max_concurrency: Number(c.max_concurrency) || 0,
        ...(typeof c.reasoning_effort === 'string' && c.reasoning_effort ? { reasoning_effort: c.reasoning_effort } : {}),
      }));

    if (candidates.length === 0) continue;

    agentModels[mName] = {
      routing_strategy: mRoute.routing_strategy || config.settings?.agent_routing_strategy || 'sticky_failover',
      active_key: mRoute.active_key || '',
      no_reasoning: Boolean(mRoute.no_reasoning),
      force_non_stream: Boolean(mRoute.force_non_stream),
      allow_key_fallback: Boolean(mRoute.allow_key_fallback),
      ...(mRoute.routing_options ? { routing_options: mRoute.routing_options } : {}),
      candidates,
    };
  }

  return new Response(
    JSON.stringify({
      ok: true,
      _version: config._version || 1,
      providers: manifest,
      agent_models: agentModels,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

// EdgeOne Pages standard entry points
export async function onRequest(context) {
  const kv = resolveKvBinding(context);
  const env = resolveEnv(context);
  return handleVaultManifestRequest(context.request, env, kv);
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
    return handleVaultManifestRequest(request, resolvedEnv, kv);
  },
};
