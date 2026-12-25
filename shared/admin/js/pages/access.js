// Full 模型页的接入卡片、模型复制与模型目录查询。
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

  // 只读接入清单显示目录资料，而不把单一上游的能力当成整个路由的保证。
  function accessCatalogSources(name, catalogConfig) {
    const route = catalogConfig?.agent_models?.[name];
    const legacy = catalogConfig?.kb_models?.[name] || [];
    const useLegacy = legacy.some(source => source?.enabled) && (!route?.enabled || !route?.candidates?.length);
    const candidates = useLegacy ? legacy : route?.enabled === false ? [] : (route?.candidates || []);
    const sources = new Map();
    for (const candidate of candidates) {
      if (!candidate || candidate.enabled === false) continue;
      const provider = catalogConfig?.providers?.[candidate.provider];
      if (!provider || provider.enabled === false) continue;
      const preset = String(provider.preset_id || candidate.provider || '').trim();
      const model = String((useLegacy ? candidate.model : candidate.target_model) ||
        provider.model_aliases?.[name] || name).trim();
      if (preset && model) {
        const providerId = candidate.provider;
        const providerName = String(provider.name || '').trim() || providerId;
        sources.set(JSON.stringify([providerId, model]), {preset, model, providerId, providerName});
      }
    }
    return [...sources.values()];
  }

  function accessProviderText(sources) {
    const providers = new Map(sources.map(({providerId, providerName}) => [providerId, providerName]));
    const nameCounts = new Map();
    for (const name of providers.values()) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    return [...providers].map(([id, name]) => nameCounts.get(name) > 1 ? name + '（' + id + '）' : name).join('、');
  }

  function accessCatalogPresentation(sources, results) {
    const known = results.map(info => !!(info?.ok !== false && info?.found));
    if (!known.some(Boolean)) return {labels: [], detail: '', empty: results.some(info => !info || info.ok === false) ? '参数暂不可用' : '目录未收录'};
    const labels = [];
    const common = get => {
      const values = results.map((info, i) => known[i] ? get(info) : '');
      return values[0] && values.every(value => value === values[0]) ? values[0] : '';
    };
    const ctx = common(info => Number(info.context_tokens) > 0 ? String(info.context_tokens) : '');
    const out = common(info => Number(info.output_tokens) > 0 ? String(info.output_tokens) : '');
    const reasoning = common(info => {
      const efforts = Array.isArray(info.efforts) ? [...new Set(info.efforts.filter(Boolean))].sort() : [];
      return efforts.length ? '思考 ' + efforts.join('/') :
        info.supports_toggle || info.toggle || info.has_budget || info.budget || info.reasoning ? '思考' : '';
    });
    if (reasoning) labels.push(reasoning.length > 15 ? '思考' : reasoning);
    if (ctx) labels.push('上下文 ' + fmtTokens(ctx));
    if (out) labels.push('输出 ' + fmtTokens(out));
    const distinct = new Set(results.map((info, i) => known[i] ? capabilitySummary(info) : ''));
    if (sources.length > 1 && distinct.size > 1) labels.push('能力随来源');
    if (!labels.length) labels.push('模型参数');
    const detail = sources.map(({model, providerName, providerId}, i) => (providerName || providerId) + ' · ' + model + '：' +
      (known[i] ? capabilitySummary(results[i]) : results[i]?.ok !== false && results[i]?.found === false ? '目录未收录' : '目录查询暂不可用')
    ).join('；') + '。图片输入：当前目录未记录。';
    return {labels, detail};
  }

  // 模型页顶部的接入卡片（仅 Full）：网关地址、API Key，以及按协议统计的对外模型数。
  let accessLoadID = 0;

  function accessModelProtocols(name) {
    const route = state.config?.agent_models?.[name];
    const legacy = state.config?.kb_models?.[name] || [];
    if (legacy.some((source) => source?.enabled) && (!route?.enabled || !route.candidates?.length)) {
      if (name === 'chat') return modelProtocols({ candidates: legacy });
      if (['embedding', 'reranker', 'ocr'].includes(name)) return [name];
    }
    return modelProtocols(route);
  }

  function paintAccessCounts() {
    const models = state.gwModels;
    for (const [id, protocol] of [['accessOpenAIModels', 'openai'], ['accessClaudeModels', 'anthropic']]) {
      const count = models ? models.filter((name) => accessModelProtocols(name).includes(protocol)).length : 0;
      $(id).textContent = !models ? '' : count ? `${count} 个已配置模型` : '无已声明模型';
    }
    const copyAll = $('btnCopyAllModels');
    copyAll.disabled = !models?.length;
    copyAll.title = models ? `复制网关对外的 ${models.length} 个模型名，换行分隔` : '模型列表读取失败';
  }

  async function renderAccessCard() {
    if (isHubMode() || !$('gwCopyChips')) return;
    const values = accessCopyValues();
    $('accessOpenAI').title = $('accessOpenAI').textContent = values.openai;
    $('accessClaude').title = $('accessClaude').textContent = values.claude;
    $('accessKey').textContent = values.key ? maskKeyForDisplay(values.key) : '未配置，可在设置中生成';
    const copyLabels = { openai: 'OpenAI 兼容地址', claude: 'Anthropic 地址', key: 'API Key' };
    $('gwCopyChips').querySelectorAll('[data-copy]').forEach((btn) => {
      const kind = btn.dataset.copy;
      btn.disabled = !values[kind];
      btn.innerHTML = `${window.uiIcon('copy')}复制`;
      btn.onclick = () => copyToClipboard(accessCopyValues()[kind], `已复制 ${copyLabels[kind]}`);
    });
    const copyAll = $('btnCopyAllModels');
    copyAll.innerHTML = `${window.uiIcon('copy')}复制全部`;
    copyAll.onclick = () => copyToClipboard((state.gwModels || []).join('\n'), '已复制全部模型');
    // Re-read on every visit: routes and keys change on other tabs.
    const loadID = ++accessLoadID;
    const revision = window.HOST.sessionRevision;
    const info = await window.HOST.getAccessInfo().catch(() => null);
    if (loadID !== accessLoadID || revision !== window.HOST.sessionRevision) return;
    state.gwModels = info?.ok && Array.isArray(info.models) ? info.models : null;
    paintAccessCounts();
  }

  // 查询一行模型的全部来源后更新「?」的文字。只改已有按钮和浮层文字，
  // 保留键盘焦点与已打开的浮层；行已被重建时不再写入。
  async function loadAccessModelHelp(help, base, sources) {
    const results = await Promise.all(sources.map((source) =>
      Promise.resolve(fetchModelInfo(source.preset, source.model)).catch(() => null)));
    if (!help.isConnected) return false;
    const view = accessCatalogPresentation(sources, results);
    const line = [base, view.labels.length ? view.labels.join(' · ') : view.empty].join(' · ');
    const hint = [line, view.detail].filter(Boolean).join('。');
    help.querySelector('.qi')?.setAttribute('aria-label', '模型基础信息：' + hint);
    const tail = help.querySelector('.tip')?.lastChild;
    if (tail) tail.textContent = hint;
    return true;
  }

  // 模型行名称后的复制按钮与「?」（仅 Full）。「?」在悬停或聚焦时才查模型目录，
  // 打开模型页不会一次发出整页的目录请求；结果按会话缓存（fetchModelInfo）。
  function accessModelTools(name) {
    const wrap = ce('span');
    wrap.className = 'model-row-tools';
    const copy = ce('button');
    copy.type = 'button';
    copy.className = 'text-link model-row-copy';
    copy.innerHTML = window.uiIcon('copy');
    copy.title = `复制 ${name}`;
    copy.setAttribute('aria-label', copy.title);
    clk(copy, () => copyToClipboard(name, `已复制 ${name}`));
    const sources = accessCatalogSources(name, state.config);
    const base = '提供商：' + (accessProviderText(sources) || '暂无启用来源');
    const help = ce('span');
    help.innerHTML = fieldHint(sources.length ? `${base} · 读取参数…` : base, '模型基础信息');
    let asked = false;
    const load = () => {
      if (asked || !sources.length) return;
      asked = true;
      void loadAccessModelHelp(help, base, sources);
    };
    help.addEventListener('mouseenter', load);
    help.addEventListener('focusin', load);
    wrap.append(copy, help);
    return wrap;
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
