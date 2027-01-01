/**
 * Projection Engine: Computes safe, scoped runtime configuration for VM nodes.
 *
 * CRITICAL INVARIANTS:
 * 1. PHYSICAL ZERO-LEAK: No provider or key marked with origin: "local" may ever be projected.
 * 2. SCOPE ISOLATION: Nodes only receive providers and models allowed in their scope.
 */

const FIXED_KB_CHANNELS = ['chat', 'ocr', 'embedding', 'reranker'];
const FIXED_KB_SET = new Set(FIXED_KB_CHANNELS);

export function projectConfigForNode(node, config, presetsMap = {}) {
  const isFullNode = node?.role === 'full';
  const scopeProviders = node.scope?.providers || ['*'];
  const scopeModels = node.scope?.models || ['*'];

  const allowAllProviders = isFullNode || scopeProviders.includes('*');
  const allowAllModels = isFullNode || scopeModels.includes('*');

  const projectedProviders = {};
  const projectedAdapterRules = {};

  const sourceProviders = config.providers || {};
  for (const [pId, pData] of Object.entries(sourceProviders)) {
    if (!pData) continue;

    // 1. Physical zero-leak check on provider
    if (pData.origin === 'local' || pData.is_local) {
      continue;
    }

    // 2. Scope check on provider
    if (!allowAllProviders && !scopeProviders.includes(pId)) {
      continue;
    }

    // 3. Filter keys within provider (physical zero-leak)
    const rawKeys = Array.isArray(pData.api_keys) ? pData.api_keys : [];
    const validKeys = rawKeys.filter((k) => {
      if (!k || !k.enabled) return false;
      if (k.origin === 'local' || k.is_local) return false;
      if (!k.key) return false;
      return true;
    });

    if (validKeys.length === 0) {
      // No exportable keys for this provider
      continue;
    }

    // Clone provider data safely
    const projectedProvider = {
      id: pData.id || pId,
      name: pData.name || pId,
      preset_id: pData.preset_id || '',
      api_type: pData.api_type || '',
      base_url: pData.base_url || '',
      anthropic_base_url: pData.anthropic_base_url || '',
      auto_complete: pData.auto_complete,
      endpoint_urls: pData.endpoint_urls,
      enabled: Boolean(pData.enabled),
      origin: 'vault',
      rule_hash: pData.rule_hash || '',
      api_keys: validKeys.map((k) => {
        const keyOut = {
          id: k.id || k.label,
          label: k.label,
          key: k.key,
          enabled: true,
          origin: 'vault',
          auth_type: k.auth_type || 'api_key',
        };
        if (k.weight) keyOut.weight = k.weight;
        if (k.max_rpm) keyOut.max_rpm = k.max_rpm;
        if (k.project_id) keyOut.project_id = k.project_id;
        if (k.location) keyOut.location = k.location;
        if (k.remark) keyOut.remark = k.remark;
        return keyOut;
      }),
      model_aliases: pData.model_aliases || {},
    };
    if (pData.rpm_per_key) projectedProvider.rpm_per_key = pData.rpm_per_key;
    if (Array.isArray(pData.protocols) && pData.protocols.length > 0) projectedProvider.protocols = pData.protocols;
    if (pData.quota_reset_at) projectedProvider.quota_reset_at = pData.quota_reset_at;
    if (pData.hide_client_name) projectedProvider.hide_client_name = true;
    if (pData.pass_errors) projectedProvider.pass_errors = true;

    // Attach adapter rules directly on ProviderConfig (for Go ProxyConfig deserialization)
    // and keep top-level adapter_rules map for backward compatibility.
    if (pData.adapter_rules && Object.keys(pData.adapter_rules).length > 0) {
      projectedProvider.adapter_rules = pData.adapter_rules;
      projectedAdapterRules[pId] = pData.adapter_rules;
    } else if (pData.preset_id && presetsMap[pData.preset_id]?.adapter_rules) {
      projectedProvider.adapter_rules = presetsMap[pData.preset_id].adapter_rules;
      projectedAdapterRules[pId] = presetsMap[pData.preset_id].adapter_rules;
    }

    projectedProviders[pId] = projectedProvider;
  }

  // Filter agent_models by scope (Lite ignores fixed KB 4-channels)
  const projectedModels = {};
  const sourceModels = config.agent_models || {};
  for (const [mName, mRoute] of Object.entries(sourceModels)) {
    if (!mRoute || !mRoute.enabled) continue;
    if (!isFullNode && FIXED_KB_SET.has(mName)) continue;

    if (!allowAllModels && !scopeModels.includes(mName)) {
      continue;
    }

    // Filter candidates to ensure they only reference projected providers
    const validCandidates = (mRoute.candidates || []).filter((c) => {
      if (!c || !c.enabled) return false;
      const provider = projectedProviders[c.provider];
      if (!provider?.enabled) return false;
      return Boolean(c.key_label) && provider.api_keys.some((key) => key.label === c.key_label);
    });

    if (validCandidates.length > 0) {
      const projectedRoute = {
        enabled: true,
        active_key: mRoute.active_key || '',
        routing_strategy: mRoute.routing_strategy || '',
        candidates: validCandidates,
      };
      if (mRoute.no_reasoning) projectedRoute.no_reasoning = true;
      if (mRoute.force_non_stream) projectedRoute.force_non_stream = true;
      if (mRoute.dimensions) projectedRoute.dimensions = mRoute.dimensions;
      if (mRoute.routing_options) projectedRoute.routing_options = mRoute.routing_options;
      projectedModels[mName] = projectedRoute;
    }
  }

  // Project settings according to node role. Removed fields are stripped even when
  // the KV still carries them from an older Hub: nodes ignore them (unknown field),
  // but a dead credential field has no business riding in a payload we hand out.
  const projectedSettings = { ...(config.settings || {}) };
  delete projectedSettings.proxy_keys;
  if (!isFullNode) {
    delete projectedSettings.ocr_max_inflight;
    delete projectedSettings.kb_global_max_concurrency;
  }

  const out = {
    providers: projectedProviders,
    agent_models: projectedModels,
    settings: projectedSettings,
    adapter_rules: projectedAdapterRules,
  };

  // Full nodes also receive projected kb_models (chat, ocr, embedding, reranker)
  if (isFullNode) {
    const projectedKbModels = {};
    const sourceKb = config.kb_models || {};
    for (const cat of FIXED_KB_CHANNELS) {
      if (Array.isArray(sourceKb[cat]) && sourceKb[cat].length > 0) {
        const validKb = sourceKb[cat]
          .filter((c) => c?.key_label && c.enabled !== false && projectedProviders[c.provider]?.enabled &&
            projectedProviders[c.provider].api_keys.some((key) => key.label === c.key_label))
          .map((c) => ({
            provider: c.provider,
            key_label: c.key_label,
            model: c.model || c.target_model || '',
            ...(c.max_concurrency ? { max_concurrency: Number(c.max_concurrency) } : {}),
            enabled: true,
          }));
        if (validKb.length > 0) projectedKbModels[cat] = validKb;
      } else if (projectedModels[cat]?.candidates?.length > 0) {
        projectedKbModels[cat] = projectedModels[cat].candidates.map((c) => ({
          provider: c.provider,
          key_label: c.key_label,
          model: c.target_model || c.model || '',
          ...(c.max_concurrency ? { max_concurrency: Number(c.max_concurrency) } : {}),
          enabled: true,
        }));
      }
    }
    out.kb_models = projectedKbModels;
  }

  return out;
}
