// Full 接入信息与模型目录查询。
  function gatewayOrigin() {
    return location.origin || 'http://127.0.0.1:3425';
  }

  function accessCopyValues() {
    const settings = state.config?.settings || {};
    const origin = gatewayOrigin();
    return {
      openai: `${origin}/v1`,
      claude: origin,
      key: String(settings.client_key || settings.proxy_api_key || '').trim(),
    };
  }

  function renderGatewayModels() {
    const models = state.gwModels || [];
    const rows = models.map((name) => {
      const route = state.config?.agent_models?.[name];
      const legacy = state.config?.kb_models?.[name] || [];
      let protocols = modelProtocols(route);
      if (legacy.some((source) => source?.enabled) && (!route?.enabled || !route.candidates?.length)) {
        if (name === 'chat') protocols = modelProtocols({ candidates: legacy });
        if (['embedding', 'reranker', 'ocr'].includes(name)) protocols = [name];
      }
      return { name, protocols };
    });
    for (const [id, protocol] of [['accessOpenAIModels', 'openai'], ['accessClaudeModels', 'anthropic']]) {
      const count = rows.filter((row) => row.protocols.includes(protocol)).length;
      $(id).textContent = count ? `${count} 个已配置模型` : '无已声明模型';
    }
    $('gwModelCount').textContent = `模型 · ${models.length}`;
    $('btnCopyAllModels').disabled = !models.length;
    const box = $('gwModelChips');
    box.replaceChildren();
    if (!models.length) {
      const empty = ce('span');
      empty.className = 'card-pad text-muted text-sm';
      empty.textContent = '暂无对外模型';
      box.appendChild(empty);
      return;
    }
    for (const { name, protocols } of rows) {
      const row = ce('div');
      row.className = 'access-model-entry';
      const btn = ce('button');
      btn.type = 'button';
      btn.className = 'text-link access-model-copy';
      btn.innerHTML = `${lineText(name)}${window.uiIcon('copy')}`;
      btn.title = `复制 ${name}`;
      clk(btn, () => copyToClipboard(name, `已复制 ${name}`));
      row.appendChild(btn);
      const badges = ce('div');
      badges.className = 'fields protocol-pills';
      badges.innerHTML = modelProtocolStatus(protocols);
      row.appendChild(badges);
      box.appendChild(row);
    }
  }

  let accessLoadID = 0;

  function renderAccessModelState(loading) {
    for (const id of ['accessOpenAIModels', 'accessClaudeModels']) $(id).textContent = '—';
    $('gwModelCount').textContent = '模型';
    $('btnCopyAllModels').disabled = true;
    const box = $('gwModelChips');
    box.setAttribute('aria-busy', String(loading));
    const message = ce('span');
    message.className = 'card-pad text-muted text-sm';
    message.setAttribute('role', 'status');
    message.textContent = loading ? '正在读取模型…' : '模型列表读取失败';
    box.replaceChildren(message);
    if (!loading) {
      const retry = ce('button');
      retry.type = 'button';
      retry.className = 'text-link';
      retry.textContent = '重试';
      clk(retry, renderAccessView);
      message.append(' · ', retry);
    }
  }

  async function renderAccessView() {
    const values = accessCopyValues();
    $('accessOpenAI').title = $('accessOpenAI').textContent = values.openai;
    $('accessClaude').title = $('accessClaude').textContent = values.claude;
    const key = values.key;
    $('accessKey').textContent = key
      ? maskKeyForDisplay(key)
      : '未配置，可在设置中生成';
    const copyLabels = { openai: 'OpenAI 兼容地址', claude: 'Anthropic 地址', key: 'API Key' };
    $('gwCopyChips').querySelectorAll('[data-copy]').forEach((btn) => {
      const kind = btn.dataset.copy;
      btn.disabled = !values[kind];
      btn.innerHTML = `${window.uiIcon('copy')}复制`;
      btn.onclick = () => copyToClipboard(accessCopyValues()[kind], `已复制 ${copyLabels[kind]}`);
    });
    $('btnCopyAllModels').innerHTML = `${window.uiIcon('copy')}复制全部`;
    $('btnCopyAllModels').onclick = () => copyToClipboard((state.gwModels || []).join('\n'), '已复制全部模型');
    const loadID = ++accessLoadID;
    renderAccessModelState(true);
    const info = await window.HOST.getAccessInfo().catch(() => null);
    if (loadID !== accessLoadID) return;
    if (!info?.ok || !Array.isArray(info.models)) {
      renderAccessModelState(false);
      return;
    }
    state.gwModels = info.models;
    $('gwModelChips').removeAttribute('aria-busy');
    renderGatewayModels();
  }

  // --- Per-model capability (model catalog) ---
  // One (preset, model) query via window.HOST.modelInfo — the node answers from
  // its store (Full) and the Hub from KV. The console never keeps a model table
  // of its own: a copy here would drift from the catalog the gateway ships.
  // Last answer per pair is memoized for the session, so moving between
  // candidates does not re-ask the same question.
  function modelInfoKey(presetId, modelId) {
    return `${String(presetId || '').trim()}/${String(modelId || '').trim()}`;
  }

  function fetchModelInfo(presetId, modelId) {
    const preset = String(presetId || '').trim();
    const model = String(modelId || '').trim();
    if (!preset || !model) return Promise.resolve(null);
    const key = modelInfoKey(preset, model);
    const cache = state.modelInfoCache;
    if (cache[key]) return Promise.resolve(cache[key]);
    if (typeof window.HOST.modelInfo !== 'function') return Promise.resolve(null);
    return window.HOST.modelInfo(preset, model).then((res) => {
      // A failed query is not cached: a transient 503 must not freeze the
      // "unknown" answer for the rest of the session.
      if (res && res.ok !== false) cache[key] = res;
      return res || null;
    }).catch(() => null);
  }

  // The upstream preset a candidate actually resolves against: the provider's
  // preset_id when bound (minimax-cn -> minimax), else the provider id itself.
  function presetIdForProvider(pId) {
    const prov = state.config?.providers?.[pId] || {};
    return String(prov.preset_id || pId || '').trim();
  }

  // Summary line for the add-model form. Mirrors the catalog contract:
  //   "上下文 200K · 最大输出 64K · 思考 low / medium / high"    (effort ladder)
  //   "上下文 128K · 最大输出 16K · 思考：仅开关"                  (toggle)
  //   "上下文 128K · 思考：不支持"                                (reasoning=false)
  //   "能力信息未知（models.dev 未收录）"                          (found=false)
  function capabilitySummary(info) {
    if (!info || info.ok === false || !info.found) return '能力信息未知（models.dev 未收录）';
    const parts = [];
    const ctx = fmtTokens(info.context_tokens);
    if (ctx) parts.push(`上下文 ${ctx}`);
    const out = fmtTokens(info.output_tokens);
    if (out) parts.push(`最大输出 ${out}`);
    const efforts = Array.isArray(info.efforts) ? info.efforts : [];
    if (efforts.length > 0) parts.push(`思考 ${efforts.join(' / ')}`);
    else if (info.supports_toggle || info.toggle) parts.push('思考：仅开关');
    else if (info.has_budget || info.budget) {
      const b = info.budget || { min: info.budget_min, max: info.budget_max };
      const min = fmtTokens(b.min);
      const max = fmtTokens(b.max);
      parts.push(`思考：token 预算${min || max ? ` ${min || '?'}~${max || '不限'}` : ''}`);
    } else if (info.reasoning) parts.push('思考：支持（档位未知）');
    else parts.push('思考：不支持');
    // The numbers came from same-named entries under other providers (the
    // operator's reseller has no preset binding): say so instead of implying an
    // exact match.
    if (info.matched_by === 'model_id') parts.push('按同名模型');
    return parts.join(' · ');
  }
