// models.js — 模型页 v2：listRow 列表 + 「添加模型」「编辑模型」两个弹框 + 模板导入。
// 列表行只能来自 core.js 的 listRow()（v2 §4.1）；折叠只出现在弹框内的
// <details class="adv-details">；时间统一走 fmtTime()。
// 模型名可能含点号 / 空格 / 斜杠（历史 bug）：所有 id 都是静态的，
// 模型名只作为普通文本与 data-* 值出现，从不进 CSS 选择器。

  // ============ 候选 / 路由的公共读法（列表行与两个弹框共用） ============

  // 候选（供应商:Key）的剩余冷却秒数：state.cooldownsAll 条目
  // target = p:<provider>:k:<key>[:m:<model>]。
  function candCooldownSec(pId, keyLabel) {
    let best = 0;
    const prefix = `p:${pId}:k:${keyLabel}`;
    for (const entry of state.cooldownsAll || []) {
      const t = String(entry?.target || '');
      if ((t === prefix || t.startsWith(`${prefix}:`)) && (entry.remaining_sec || 0) > best) {
        best = entry.remaining_sec || 0;
      }
    }
    return best;
  }

  function providerNameOf(pId) {
    return String(state.config?.providers?.[pId]?.name || pId || '');
  }

  // 单个候选现在能不能真正跑起来：供应商在、Key 在且启用、不在冷却、
  // 没有失败的测试结论（未测也算可用——只是还没证据）。
  function candUsable(c) {
    const pId = String(c.provider || '');
    const prov = state.config?.providers?.[pId];
    if (!prov || prov.enabled === false || c.enabled === false) return false;
    const keyLabel = String(c.key_label || '');
    const keys = (prov.api_keys || []).filter((k) => k && k.enabled !== false);
    const k = keyLabel && keys.find((x) => x.label === keyLabel);
    if (!k) return false;
    if (candCooldownSec(pId, k.label || k.id || '') > 0) return false;
    return keyHealthFlag(k) !== false;
  }

  // 列表行 / 弹框头的状态词：无来源 / 停用 / 可用 / 部分可用 / 不可用。
  function routeStatusOf(m) {
    const cands = (m?.candidates || []).filter(Boolean);
    if (m?.enabled === false) return { dot: 'off', word: '停用' };
    if (cands.length === 0) return { dot: 'off', word: '无来源' };
    const usable = cands.filter((c) => candUsable(c)).length;
    if (usable === cands.length) return { dot: 'ok', word: '可用' };
    if (usable > 0) return { dot: 'warn', word: '部分可用' };
    return { dot: 'err', word: '不可用' };
  }

  function modelProtocols(route) {
    const protocols = new Set();
    if (route?.enabled !== false) {
      for (const candidate of route?.candidates || []) {
        if (!candidate || candidate.enabled === false) continue;
        const provider = state.config?.providers?.[candidate.provider];
        if (provider?.enabled === false) continue;
        for (const protocol of providerProtocols(provider)) {
          // OCR has its own endpoint and is labelled separately in access info.
          if (protocol !== 'ocr') protocols.add(protocol);
        }
      }
    }
    return ['openai', 'anthropic', 'unknown'].filter((protocol) => protocols.has(protocol));
  }

  function modelProtocolStatus(protocols) {
    return protocolPills(protocols) || '<span class="text-xs text-muted">无启用协议</span>';
  }

  function modelSwitchRow(id, label, hint) {
    return `<label>${eh(label)}${fieldHint(hint, label)}</label><div class="fields"><input type="hidden" id="${id}"></div>`;
  }

  function routeStrategy(route) {
    return route.routing_strategy || state.config?.settings?.agent_routing_strategy || 'sticky_failover';
  }

  function strategyLabel(strategy) {
    return STRATEGY_LABELS[strategy] || strategy;
  }

  function providerCount(candidates) {
    return new Set(candidates.map((source) => source?.provider).filter(Boolean)).size;
  }

  function upstreamOf(source, name) {
    return String(source?.target_model || '').trim() || name;
  }

  function modelSourceGroups(candidates, name) {
    return [...new Map(candidates.filter(source => source?.provider)
      .map(source => [JSON.stringify([source.provider, upstreamOf(source, name)]), source])).values()];
  }

  // 类型由创建入口决定：「新建路由」保存 kind: 'route'，「添加模型」不写 kind。
  // 没有 kind 的旧配置按来源推断一次：不同供应商或上游模型视为路由。
  function isRouteModel(route, name) {
    if (route?.kind) return route.kind === 'route';
    return modelSourceGroups(route?.candidates || [], name).length > 1;
  }

  function modelSourceSummary(candidates, name) {
    const providers = providerCount(candidates);
    if (providers > 1) return `${providers} 家供应商`;
    const sources = modelSourceGroups(candidates, name).length;
    if (sources > 1) return `${sources} 个上游模型`;
    const keys = candidates.map((source) => source?.key_label);
    return `${new Set(keys.filter(Boolean)).size} 把 Key`;
  }

  const MODEL_ROUTE_PURPOSES = [
    { value: 'ordered', label: '会话', detail: '按顺序、轮流或速度使用多个来源' },
    { value: 'batch', label: '高并发', detail: '多个来源分担请求，适合 OCR 等批量请求' },
  ];

  function routePurpose(strategy) {
    if (['ordered', 'sticky_failover', 'round_robin', 'fast'].includes(strategy)) return 'ordered';
    if (['batch', 'least_busy'].includes(strategy)) return 'batch';
    return '';
  }

  function hasDispatchChoice(route) {
    if (edDlg.creating && route === edDlg.draft) return true;
    return (route.candidates || []).length > 1;
  }

  // 状态格统一画法：.dot + 一个词（列表、候选表、弹框头共用）。
  function dotWord(dot, word, title) {
    return `<span class="fields" title="${eh(title ? word + '：' + title : word)}"><span class="dot dot--${dot}"></span><span class="text-xs text-muted clip-text">${eh(word)}</span></span>`;
  }

  // 推理结果只属于编辑器里测试的供应商、上游模型和 Key 绑定。
  const candidateTests = new WeakMap();

  // 来源最后一次被调用：当天显示时分，跨天显示月日。
  function lastCallWord(at, now = new Date()) {
    const date = new Date(at * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return date.toDateString() === now.toDateString()
      ? `${p(date.getHours())}时${p(date.getMinutes())}分`
      : `${date.getMonth() + 1}月${date.getDate()}日`;
  }

  function lastCallStatus(candidate) {
    const call = edDlg.lastCalls?.get(JSON.stringify([candidate.provider, candidate.key_label, edUpstreamOf(candidate)]));
    if (!call) return '';
    return dotWord(call.ok ? 'ok' : 'err', lastCallWord(call.at), `最后一次调用${call.ok ? '成功' : '失败'}`);
  }

  async function loadLastCalls(editor) {
    if (isHubMode()) return;
    try {
      const usage = await window.HOST.getUsage('today', Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai');
      if (edDlg !== editor || !usage?.last_calls) return;
      editor.lastCalls = new Map(usage.last_calls.map((call) => [JSON.stringify([call.provider, call.key_id, call.model]), call]));
      drawEdCands();
    } catch (_) {}
  }

  // 这个来源的测试记录；供应商、Key 或上游模型改过就不再算数。
  function edTestOf(c) {
    const test = candidateTests.get(c);
    return test && test.provider === c.provider && test.keyLabel === String(c.key_label || '') && test.model === edUpstreamOf(c) ? test : null;
  }

  function candStatusHtml(c) {
    if (c.enabled === false) return dotWord('off', '已停用');
    const test = edTestOf(c);
    const keyLabel = String(c.key_label || '');
    if (test?.pending) return dotWord('off', '测试中…');
    if (test) {
      const res = test.res;
      if (res.valid) return dotWord('ok', `通过 · ${res.latency_ms}ms`, String(res.reply_text || '').trim() || '上游返回成功');
      return dotWord('err', `失败${res.status ? ` · ${res.status}` : ''}`, testErrorText(res) || '上游无响应');
    }
    const pId = String(c.provider || '');
    const prov = state.config?.providers?.[pId];
    if (!prov) return '<span class="text-xs text-muted">供应商不存在</span>';
    const keys = (prov.api_keys || []).filter((k) => k && (k.label || k.id));
    const k = keyLabel && keys.find((x) => x.label === keyLabel);
    if (!k) return '<span class="text-xs text-muted">无可用 Key</span>';
    const cd = candCooldownSec(pId, k.label || k.id || '');
    if (cd > 0) return dotWord('warn', `冷却 ${formatCooldown(cd)}`, '候选绑定 Key 正在冷却');
    if (keyHealthFlag(k) === false) return dotWord('err', 'Key 无效');
    return lastCallStatus(c) || dotWord('warn', '未测试');
  }

  function ordinaryKeyStatus(candidate, live) {
    if (candidate.enabled === false) return dotWord('off', '已停用');
    const provider = state.config?.providers?.[candidate.provider];
    if (!provider) return dotWord('err', '供应商不存在');
    if (provider.enabled === false) return dotWord('off', '供应商已停用');
    const key = candidate.key_label && provider.api_keys?.find((entry) => entry?.label === candidate.key_label);
    if (!key) return dotWord('err', 'Key 不存在');
    if (key.enabled === false) return dotWord('off', 'Key 已在供应商停用');
    if (!live) return dotWord('off', '已绑定');
    if (edTestOf(candidate)?.pending) return dotWord('off', '测试中…');

    const model = edUpstreamOf(candidate);
    const base = 'p:' + candidate.provider;
    const keyTarget = base + ':k:' + key.label;
    const modelTarget = base + ':m:' + model;
    let seconds = 0;
    for (const cd of state.cooldownsAll || []) {
      if (cd.target !== keyTarget && cd.target !== keyTarget + ':m:' + model && cd.target !== modelTarget) continue;
      if (cd.permanent) return dotWord('err', '已封禁');
      seconds = Math.max(seconds, Number(cd.remaining_sec) || 0);
    }
    if (seconds > 0) return dotWord('warn', '冷却 ' + formatCooldown(seconds));
    if (keyHealthFlag(key) === false) return dotWord('err', 'Key 无效');
    if (edTestOf(candidate)) return candStatusHtml(candidate);
    const called = lastCallStatus(candidate);
    if (called) return called;
    return keyHealthFlag(key) === true ? dotWord('ok', 'Key 已验证') : dotWord('off', '未测试');
  }

  function sourceKeyOptions(provider, current = '') {
    const keys = state.config?.providers?.[provider]?.api_keys || [];
    const options = keys.filter((key) => key?.label && (key.enabled !== false || key.label === current))
      .map((key) => ({ value: key.label, label: key.enabled === false ? key.label + '（已停用）' : key.label }));
    if (current && !options.some((option) => option.value === current)) {
      options.push({ value: current, label: current + '（本地缺失）' });
    }
    return options;
  }

  // 选 Key 全站都用这一个胶囊下拉。
  function keyPickSelect(options, value, onChange, { multiple = true, placeholder = '选择 Key（可多选）' } = {}) {
    return makePillSelect({
      options, value, multiple, ariaLabel: placeholder, placeholder, disabled: !options.length,
      searchable: true, searchPlaceholder: '搜索 Key', emptySearch: '没有匹配的 Key', onChange,
    });
  }

  // 多选 Key 的一格：条件不足时显示原因，否则原地更新下拉（不打断展开中的浮层）。
  function drawKeySlot(slot, { options, values, hint, onChange }) {
    if (!slot) return;
    if (hint) {
      const note = ce('span');
      note.className = 'text-muted clip-text';
      note.textContent = note.title = hint;
      slot.replaceChildren(note);
      slot._pillSelect = null;
    } else if (slot._pillSelect) {
      slot._pillSelect.setOptions(options, [...values]);
    } else {
      slot._pillSelect = keyPickSelect(options, [...values], onChange);
      slot.replaceChildren(slot._pillSelect.el);
    }
  }

  // 候选去重键：供应商 + 上游模型（空 = 路由名）+ Key 标签。
  function candKeyOf(c, routeName) {
    return JSON.stringify([c.provider, String(c.target_model || '').trim() || routeName, c.key_label || '']);
  }

  // 落盘前把每个候选补齐后端契约缺省：enabled 缺省 true、weight ≥1、
  // max_concurrency ≥0（后端读的就是这三个字段）。
  function normCands(cands) {
    for (const c of cands) {
      c.enabled = c.enabled !== false;
      c.weight = Math.max(1, Number(c.weight) || 1);
      c.max_concurrency = Math.max(0, Number(c.max_concurrency) || 0);
    }
  }

  // 添加模型与添加来源共用的模型能力徽标缓存。
  const modelCapCache = Object.create(null);

  function capKey(provId, model) {
    return JSON.stringify([String(provId || ''), String(model || '')]);
  }

  function capPills(provId, model) {
    const info = modelCapCache[capKey(provId, model)];
    if (!info || info.ok === false || !info.found) return '';
    let html = '';
    const effort = Array.isArray(info.efforts) && info.efforts.some(Boolean);
    if (effort || info.supports_toggle || info.toggle) html += '<span class="pill">思考</span>';
    const ctx = fmtTokens(info.context_tokens);
    if (ctx) html += `<span class="pill tabular">${eh(ctx)}</span>`;
    return html;
  }

  function capSub(provId, model) {
    const info = modelCapCache[capKey(provId, model)];
    if (!info || info.ok === false || !info.found) return '';
    return capabilitySummary(info);
  }

  // 行内异步补能力徽标：结果回来时只改这一行的 .name / .sub。
  function paintRowCap(rowEl, provId, model) {
    if (!rowEl || !rowEl.isConnected) return;
    const nameEl = rowEl.querySelector('.name');
    if (nameEl) nameEl.innerHTML = `${eh(model)}${capPills(provId, model)}`;
    const subEl = rowEl.querySelector('.sub');
    if (subEl) subEl.textContent = capSub(provId, model);
  }

  function resolveCap(provId, model, rowEl, onCap) {
    const key = capKey(provId, model);
    if (modelCapCache[key] !== undefined) {
      paintRowCap(rowEl, provId, model);
      return;
    }
    const preset = presetIdForProvider(provId);
    if (!preset || !model) return;
    fetchModelInfo(preset, model).then((info) => {
      modelCapCache[key] = info && info.ok !== false ? info : null;
      paintRowCap(rowEl, provId, model);
      if (typeof onCap === 'function') onCap();
    });
  }

  // ============ 测试（真实发一句「你好」；三个入口共用同一套画法） ============

  function resetTestOut(id) {
    const out = $(id);
    if (!out) return;
    out.hidden = true;
    out.className = 'm-test-out';
    out.innerHTML = '';
  }

  function busyTest(out, text) {
    if (!out) return;
    out.hidden = false;
    out.className = 'm-test-out';
    out.innerHTML = `<div class="gw-test-meta">${eh(text)}</div>`;
  }

  // 测试输出卡（.m-test-out）：meta 行 + 成功给回复 / 失败给原因。
  function paintTest(out, res, ms, provider, keyLabel, model) {
    if (!out) return;
    const ok = Boolean(res && res.valid === true);
    const meta = [
      ok ? '可用' : '失败',
      res && res.status ? `HTTP ${res.status}` : '',
      `${(res && res.latency_ms) || ms}ms`,
      `${provider || ''}${keyLabel ? ` / ${keyLabel}` : ''}`,
      `${model || ''}`,
    ].filter(Boolean).join(' · ');
    out.className = `m-test-out${ok ? ' m-test-out--ok' : ' m-test-out--err'}`;
    if (ok) {
      const reply = String((res && res.reply_text) || '').trim();
      out.innerHTML = `<div class="gw-test-meta">${eh(meta)}</div>`
        + `<pre class="gw-test-reply">${eh(reply || '（上游返回成功，但没有可显示的文本）')}</pre>`;
    } else {
      const bits = [meta];
      if (res && res.reason) bits.push(`reason=${res.reason}`);
      if (res && res.err_type) bits.push(`err_type=${res.err_type}`);
      const errText = res && res.error ? testErrorText(res) : '';
      out.innerHTML = `<div class="gw-test-meta">${eh(bits.join(' · '))}</div>`
        + (errText ? `<div class="gw-test-error">${eh(errText)}</div>` : '');
    }
  }

  // Routes can serve several APIs. A probe choice never changes routing.
  function probeTypePicker(id) {
    return isHubMode() ? '' : `<div id="${id}_slot"></div>`;
  }

  function mountProbeTypePicker(id, name, onChange) {
    const slot = $(`${id}_slot`);
    if (!slot) return;
    const options = { '': '自动', completions: 'Chat', messages: 'Messages', responses: 'Responses',
      embedding: 'Embedding', reranker: 'Rerank', ocr: 'OCR' };
    const picker = makePillSelect({
      id, sm: true, ariaLabel: '测试接口',
      value: ['embedding', 'reranker', 'ocr'].includes(name) ? name : '',
      options: Object.entries(options).map(([value, label]) => ({ value, label })),
      onChange: (_value, _opt, changed) => { if (changed !== false) onChange(); },
    });
    slot.replaceWith(picker.el);
  }

  // 同时最多 4 个测试；关弹框或点「停止」时整组取消。
  const TEST_PARALLEL = 4;

  function testLimiter() {
    const abort = new AbortController();
    const queue = [];
    let active = 0;
    const pump = () => {
      while (active < TEST_PARALLEL && queue.length) {
        const { job, done } = queue.shift();
        active++;
        job(abort.signal).then(done, () => done(null)).finally(() => { active--; pump(); });
      }
    };
    return {
      run(job) {
        return new Promise((done) => {
          if (abort.signal.aborted) return done(null);
          queue.push({ job, done });
          pump();
        });
      },
      cancel() {
        abort.abort();
        queue.splice(0).forEach(({ done }) => done(null));
      },
    };
  }

  // 上游错误常是一整段 JSON，只取其中那句说明。
  function testErrorText(res) {
    const raw = String(res?.error || res?.reason || '');
    let said = '';
    try {
      const body = JSON.parse(raw);
      said = (Array.isArray(body) ? body[0] : body)?.error?.message || '';
    } catch (_) {}
    return scrubUiText(said || raw);
  }

  // 真实发一句「你好」。取消时返回 null。
  async function testOnce({ provider, keyLabel, model, type, signal }) {
    const started = performance.now();
    const payload = { provider, key_label: keyLabel, model };
    let res;
    try {
      if (type) {
        const probe = await window.HOST.testCandidate({ ...payload, type }, { signal });
        res = { ...probe, valid: probe.ok === true, reply_text: probe.text };
      } else {
        res = await window.HOST.testKey(payload, { signal });
      }
    } catch (err) {
      if (signal?.aborted) return null;
      res = { valid: false, error: `测试异常：${scrubUiText(err?.message || String(err))}` };
    }
    return signal?.aborted ? null : { res, ms: Math.round(performance.now() - started) };
  }

  // Magpie provider/list_change.go inspired this display-only comparison.
  // It reads two existing lists; no network, credentials, or saved model changes.
  function modelListChange(before, after) {
    if (!Array.isArray(before)) return '';
    const old = new Set(before), next = new Set(after);
    const added = [...next].filter(id => !old.has(id)).length;
    const removed = [...old].filter(id => !next.has(id)).length;
    return [added && `新增 ${added}`, removed && `减少 ${removed}`].filter(Boolean).join('、') || '与上次相同';
  }

  async function probeUpstream(provId) {
    const p = state.config?.providers?.[provId] || {};
    try {
      const res = await window.HOST.probeModels({
        provider: provId,
        base_url: p.base_url || '',
        api_type: normalizeApiType(p.api_type),
      });
      const models = Array.isArray(res?.models) ? res.models : [];
      if (models.length > 0) {
        const change = modelListChange(state.modelProbeTimes[provId] && Object.hasOwn(state.probedModelsByProvider, provId)
          ? state.probedModelsByProvider[provId] : undefined, models);
        state.probedModelsByProvider[provId] = models;
        state.modelProbeTimes[provId] = Date.now();
        return { ok: true, count: models.length, change };
      }
      // 拉取失败只显示一句原因，引导「手动填写」。
      const reason = res?.error ? scrubUiText(String(res.error)) : '上游没有返回任何模型';
      return { ok: false, reason };
    } catch (e) {
      return { ok: false, reason: scrubUiText(e?.message || String(e)) };
    }
  }

  // ============ 来源选择器（「添加模型」弹框与「添加来源」面板共用） ============
  // 状态放在调用方的 st 对象里（字段同名：provId / keyLabel /
  // pickedModels / manualOpen / probingFor）；这里只画、只接线。

  // 只列「启用且有 Key」的供应商（胶囊下拉，06-add-model.png）。
  function mountUsableProviderPill(slot, id, curVal, onChange) {
    if (!slot) return null;
    slot.innerHTML = '';
    const provs = Object.entries(state.config?.providers || {})
      .filter(([, p]) => {
        if (!p || p.enabled === false) return false;
        return (p.api_keys || []).some((k) => k && k.enabled !== false);
      })
      .sort((a, b) => String(a[1]?.name || a[0]).localeCompare(String(b[1]?.name || b[0])));
    const opts = [{ value: '', label: '选择供应商' }].concat(provs.map(([pId, p]) => {
      const n = (p.api_keys || []).filter((k) => k && k.enabled !== false).length;
      const name = p.name || pId;
      return { value: pId, label: name, meta: `${n} 把 Key 可用`, avatar: { name } };
    }));
    const ps = makePillSelect({
      id,
      options: opts,
      value: curVal || '',
      placeholder: '选择供应商',
      full: true,
      ariaLabel: '选择供应商',
      onChange,
    });
    slot.appendChild(ps.el);
    slot._pillSelect = ps;
    return ps;
  }

  // 胶囊上的测试圆点；悬停看各把 Key 的结果。
  function paintChipTest(chip, test, model) {
    let dot = chip.querySelector('.dot');
    if (!test) {
      dot?.remove();
      chip.setAttribute('aria-label', model);
      return;
    }
    if (!dot) {
      dot = ce('span');
      chip.appendChild(dot);
    }
    dot.className = `dot dot--${test.state}`;
    chip.title = test.note;
    chip.setAttribute('aria-label', `${model}，${test.word}`);
  }

  // 模型胶囊：单击选中；右键（触屏长按）弹出测试和复制。
  function modelChip(mo, ctx) {
    const picked = ctx.picked.has(mo);
    const chip = ce('button');
    chip.type = 'button';
    chip.className = `probe-pill model-chip${picked ? ' model-chip--picked' : ''}`;
    chip.dataset.mo = mo;
    chip.setAttribute('aria-pressed', picked ? 'true' : 'false');
    chip.title = capSub(ctx.provId, mo);
    const name = ce('span');
    name.className = 'name';
    name.innerHTML = `${eh(mo)}${capPills(ctx.provId, mo)}`;
    chip.appendChild(name);
    paintChipTest(chip, ctx.tests?.get(mo), mo);

    const wrap = buildMenu([
      ctx.onTest && { label: '测试这个模型', onClick: () => ctx.onTest(mo) },
      { label: '复制模型 ID', onClick: () => copyToClipboard(mo, `已复制 ${mo}`) },
    ], { label: `模型 ${mo} 的操作`, align: 'left' });
    wrap.classList.add('chip-menu');
    const trigger = wrap.querySelector('.menu-btn');
    trigger.hidden = true;
    trigger.classList.add('hidden');
    const pop = wrap.querySelector('.menu-pop');
    wrap.prepend(chip);

    let held = false;
    let timer = 0;
    const open = () => { if (pop.hidden) toggleMenuPop(pop); };
    chip.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      clearTimeout(timer);
      open();
    });
    chip.addEventListener('pointerdown', (event) => {
      held = false;
      if (event.pointerType === 'touch') timer = setTimeout(() => { held = true; open(); }, 500);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      chip.addEventListener(type, () => clearTimeout(timer));
    }
    clk(chip, () => {
      if (held) { held = false; return; }
      closeAllMenus();
      ctx.onToggle(mo, !picked);
    });
    return wrap;
  }

  // 上游模型可被不同的对外名称复用，保存时只在当前配置内去重。
  // 手填的模型（不在拉取结果里）也列出来，保证「已选」看得见。
  function drawModelRows(box, ctx) {
    if (!box) return;
    const scrolled = box.scrollTop;
    box.innerHTML = '';
    box.classList.remove('mlistbox-sc--chips');
    if (!ctx.provId) {
      box.appendChild(listRow({ title: '请先选择供应商', cls: 'text-muted' }));
      return;
    }
    const cached = state.probedModelsByProvider[ctx.provId] || [];
    const f = String(ctx.filter || '').trim().toLowerCase();
    const hit = (mo) => !f || String(mo).toLowerCase().includes(f);
    const pickedManual = [...ctx.picked].filter((mo) => !cached.includes(mo) && hit(mo));
    const models = cached.filter(hit).concat(pickedManual);
    if (models.length === 0) {
      const hint = cached.length > 0 ? `没有匹配「${eh(f)}」的上游模型`
        : ctx.error ? '拉取失败。可点「重新拉取」，或用「手动填写」直接填 ID'
          : '还没有拉取到上游模型：点「重新拉取」，或用「手动填写」直接填 ID';
      const row = listRow({ title: hint, sub: ctx.error && !cached.length ? eh(ctx.error) : '', cls: 'text-muted' });
      row.classList.add('row--wrap');
      box.appendChild(row);
      return;
    }
    box.classList.add('mlistbox-sc--chips');
    for (const mo of models) {
      const item = modelChip(mo, ctx);
      box.appendChild(item);
      resolveCap(ctx.provId, mo, item, ctx.onCap || null);
    }
    box.scrollTop = scrolled;
  }

  // ---- 胶囊测试 ----

  function clearPickerTests(st) {
    st.limiter?.cancel();
    st.limiter = null;
    st.tests = new Map();
  }

  function paintPickerTests(st, prefix) {
    const out = $(`${prefix}_test_out`);
    if (!out) return;
    const done = [...st.tests.entries()];
    out.hidden = !done.length;
    const failed = done.some(([, test]) => test.state === 'err');
    const passed = done.length && done.every(([, test]) => test.state === 'ok');
    out.className = `m-test-out${failed ? ' m-test-out--err' : passed ? ' m-test-out--ok' : ''}`;
    out.innerHTML = done.map(([model, test]) =>
      `<div class="${test.state === 'err' ? 'gw-test-error' : 'gw-test-meta'}">${eh(model)} · ${eh(test.note)}</div>`).join('');
  }

  // 用当前选中的每把 Key（没选就用第一把）各发一次，全部通过才算通过。
  async function testPickerModel(st, model, prefix, type) {
    if (st.tests.get(model)?.state === 'warn') return;
    const options = sourceKeyOptions(st.provId);
    const chosen = options.map((option) => option.value).filter((label) => st.keyLabels.has(label));
    const labels = chosen.length ? chosen : options.slice(0, 1).map((option) => option.value);
    if (!labels.length) return toast('这个供应商没有启用的 Key', 'warn');
    st.limiter ||= testLimiter();
    const tests = st.tests;
    const provider = st.provId;
    const show = (test) => {
      if (test) tests.set(model, test);
      else tests.delete(model);
      const chip = [...($(`${prefix}_models`)?.querySelectorAll('[data-mo]') || [])].find((item) => item.dataset.mo === model);
      if (chip) paintChipTest(chip, test, model);
      paintPickerTests(st, prefix);
    };
    show({ state: 'warn', word: '测试中', note: '测试中…' });
    const results = await Promise.all(labels.map((keyLabel) =>
      st.limiter.run((signal) => testOnce({ provider, keyLabel, model, type, signal }))));
    // 换了供应商、Key 或关了弹框：这批结果作废。
    if (st.tests !== tests) return;
    if (results.some((result) => !result)) return show(null);
    const ok = results.every((result) => result.res.valid === true);
    const note = results.map(({ res, ms }, i) => {
      if (res.valid === true) {
        const reply = String(res.reply_text || '').trim().slice(0, 40);
        return [`${labels[i]}：通过`, `${res.latency_ms || ms}ms`, reply].filter(Boolean).join(' · ');
      }
      const why = (testErrorText(res) || '上游无响应').replace(/\s+/g, ' ').slice(0, 200);
      return [`${labels[i]}：失败`, res.status || '', why].filter(Boolean).join(' · ');
    }).join('；');
    show({ state: ok ? 'ok' : 'err', word: ok ? '测试通过' : '测试失败', note });
  }

  // 「模型」段骨架（.mlistbox，06-add-model.png）：筛选 / 拉取时间 / 重新拉取 / 手动填写 / 滚动列表。
  function pickerTpl(prefix) {
    return `
      <div class="dlg-secline">模型</div>
      <div class="col-full">
        <div class="mlistbox">
          <div class="mlistbox-tool">
            <div class="search-box">
              <span class="search-ico">${window.uiIcon ? window.uiIcon('search') : ''}</span>
              <input class="input search-input" id="${prefix}_filter" placeholder="选择供应商后筛选上游模型" aria-label="筛选上游模型">
            </div>
            <span class="text-xs text-muted clip-text" id="${prefix}_probe_note"></span>
            <button class="btn btn--sm btn--ghost" id="${prefix}_reprobe" type="button">重新拉取</button>
            <button class="btn btn--sm btn--ghost" id="${prefix}_manual" type="button">手动填写</button>
          </div>
          <div class="mlistbox-sc" id="${prefix}_models"></div>
        </div>
        <div class="mt-2" id="${prefix}_manual_box" hidden>
          <textarea class="textarea" id="${prefix}_manual_text" placeholder="每行一个上游模型 ID，多个模型用换行分隔"></textarea>
          <div class="fields mt-1">
            <button class="btn" id="${prefix}_manual_ok" type="button">填入所选</button>
            <span class="text-xs text-muted">换行分隔的每个模型都会被勾选</span>
          </div>
        </div>
      </div>`;
  }

  // 勾选模型的统一入口（行点击与勾选框 change 都走这里）。
  function togglePickerModel(st, mo, next, hooks) {
    if (next) st.pickedModels.add(mo);
    else st.pickedModels.delete(mo);
    hooks.draw();
    if (hooks.onPicked) hooks.onPicked();
  }

  // 「模型」段接线：筛选、重新拉取、手动填写、勾选。st.probingFor 记录正在
  // 拉取的供应商，换供应商时旧拉取不打断新状态。
  function wirePicker(prefix, st, hooks) {
    $(`${prefix}_filter`)?.addEventListener('input', () => hooks.draw());
    clk($(`${prefix}_reprobe`), () => hooks.probe());
    clk($(`${prefix}_manual`), () => {
      st.manualOpen = !st.manualOpen;
      hooks.draw();
      if (st.manualOpen) $(`${prefix}_manual_text`)?.focus();
    });
    clk($(`${prefix}_manual_ok`), () => {
      const lines = String($(`${prefix}_manual_text`)?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!lines.length) return toast('请先填写至少一个模型 ID', 'warn');
      for (const m of lines) st.pickedModels.add(m);
      const ta = $(`${prefix}_manual_text`);
      if (ta) ta.value = '';
      hooks.draw();
      if (hooks.onPicked) hooks.onPicked();
      toast('已勾选手填的模型', 'ok');
    });
  }

  async function probePicker(st, draw) {
    const provId = st.provId;
    if (!provId || st.probingFor === provId) return;
    const picked = st.pickedModels;
    st.probingFor = provId;
    st.probeError = '';
    draw();
    const r = await probeUpstream(provId);
    if (st.pickedModels !== picked) return;
    st.probingFor = '';
    st.probeError = r.reason || '';
    st.probeChange = r.change || '';
    if (st === amState && r.ok) toast([`拉取到 ${r.count} 个上游模型`, r.change].filter(Boolean).join(' · '), 'ok');
    draw();
  }

  // 「模型」段重绘：列表 + 筛选框占位 + 手填框显隐 + 拉取说明。
  function drawPickerModels(prefix, st, hooks) {
    drawModelRows($(`${prefix}_models`), {
      provId: st.provId,
      filter: $(`${prefix}_filter`)?.value || '',
      picked: st.pickedModels,
      error: st.probingFor ? '' : st.probeError,
      tests: st.tests,
      onTest: isHubMode() ? null : (mo) => testPickerModel(st, mo, prefix, $(hooks.probeId)?.value),
      onCap: hooks.onCap || null,
      onToggle: (mo, next) => togglePickerModel(st, mo, next, hooks),
    });
    const filter = $(`${prefix}_filter`);
    if (filter) {
      const n = (state.probedModelsByProvider[st.provId] || []).length;
      filter.placeholder = st.provId
        ? (n > 0 ? `筛选该供应商的 ${n} 个上游模型` : '筛选上游模型')
        : '选择供应商后筛选上游模型';
    }
    const manualBox = $(`${prefix}_manual_box`);
    if (manualBox) {
      manualBox.hidden = !st.manualOpen;
      manualBox.classList.toggle('hidden', !st.manualOpen);
    }
    const note = $(`${prefix}_probe_note`);
    if (!note) return;
    const ts = state.modelProbeTimes[st.provId];
    const n = state.probedModelsByProvider[st.provId]?.length;
    if (st.probingFor) note.textContent = '正在拉取上游模型…';
    else if (st.probeError) note.textContent = '拉取失败';
    else note.textContent = ts && n ? [`${fmtTime(ts)}拉取 · ${n} 个上游模型`, st.probeChange].filter(Boolean).join(' · ') : '';
    note.title = note.textContent;
  }

  // 换供应商：已选了模型先确认；确认后清空 Key 与模型并重画（有缓存直接用，
  // 没有就自动拉一次）。
  async function changePickerProv(st, nextId, hooks) {
    if (nextId === st.provId) return;
    const manual = $(`${hooks.prefix}_manual_text`);
    if (st.pickedModels.size > 0 || manual?.value.trim()) {
      const ok = await confirmDialog({
        title: '更换供应商？',
        message: '已填写或已勾选的模型会被清空。',
        danger: true,
        confirmText: '更换',
      });
      if (!ok) {
        const slot = $(hooks.provSlotId);
        if (slot && slot._pillSelect) slot._pillSelect.setValue(st.provId);
        return;
      }
    }
    resetPickerState(st);
    st.provId = nextId;
    if (hooks.afterChange) hooks.afterChange();
    if (nextId && !Object.hasOwn(state.probedModelsByProvider, nextId)) {
      await probePicker(st, hooks.draw);
    } else {
      hooks.draw();
    }
  }

  function resetPickerState(st) {
    clearPickerTests(st);
    st.provId = '';
    st.keyLabels = new Set();
    st.defaultedFor = '';
    st.pickedModels = new Set();
    st.manualOpen = false;
    st.probingFor = '';
    st.probeError = '';
    st.probeChange = '';
  }

  // ============ 模型列表：名称和行内开关 / 单行来源摘要 ============

  let modelLastRequests = null;
  let modelActivityPending = false;
  let modelRowSaving = false;

  function renderModelActivity() {
    const times = modelLastRequests?.revision === window.HOST.sessionRevision ? modelLastRequests.times : null;
    $('modelsList')?.querySelectorAll('[data-model-activity]').forEach((note) => {
      const timestamp = Object.hasOwn(times || {}, note.dataset.modelActivity)
        ? Number(times[note.dataset.modelActivity]) : 0;
      note.textContent = timestamp > 0 ? ` · 最近请求 ${fmtTime(timestamp)}` : '';
      const summary = note.closest('.sub');
      if (summary) summary.title = summary.textContent + (timestamp > 0 ? `（${new Date(timestamp * 1000).toLocaleString()}）` : '');
    });
  }

  async function refreshModelActivity() {
    const host = window.HOST;
    if (modelActivityPending || !host.getToken()) return;
    const revision = host.sessionRevision;
    modelActivityPending = true;
    try {
      const res = await host.getModelActivity();
      if (revision === host.sessionRevision && res?.ok && res.last_requested_at) {
        modelLastRequests = {revision, times: res.last_requested_at};
        renderModelActivity();
      }
    } catch (_) {
      // Keep the available snapshot when the activity request fails.
    } finally {
      modelActivityPending = false;
    }
  }

  function canUseLegacyModel(name) {
    return !isHubMode() && ['chat', 'embedding', 'reranker', 'ocr'].includes(name) &&
      (state.config?.kb_models?.[name] || []).some(source => source?.enabled);
  }

  async function setModelRowEnabled(name, enabled, control) {
    const route = state.config?.agent_models?.[name];
    if (!route) return;
    // makeSwitch paints optimistically. Keep the old state until storage confirms the write.
    control.setAttribute('aria-checked', String(route.enabled !== false));
    if (modelRowSaving || (route.enabled !== false) === enabled) return;
    const host = window.HOST;
    const revision = host.sessionRevision;
    const current = () => revision === host.sessionRevision;
    const install = config => {
      if (!current() || !config || config.ok === false || !config.agent_models ||
          !Number.isFinite(config._version) || config._version < Number(state.config?._version || 0)) return false;
      displayConfig(config);
      return true;
    };
    const restoreFocus = document.activeElement === control;
    const snapshot = structuredClone(state.config);
    snapshot.agent_models[name].enabled = enabled;
    for (const model of Object.values(snapshot.agent_models)) if (model) delete model._keySel;
    modelRowSaving = true;
    $('modelsList')?.querySelectorAll('.model-row-switch').forEach(el => { el.disabled = true; });
    try {
      const res = await host.saveConfig(snapshot);
      if (!current()) return;
      const data = res?.data;
      if (isSaveConflict(res, data)) {
        try { install(await host.getConfig()); } catch (_) {}
        if (current()) toast('配置已被改动，本次未保存。请核对后重试。', 'warn');
        return;
      }
      if (res?.status !== 200 || data?.ok === false) {
        const error = data?.error;
        toast(scrubUiText(typeof error === 'string' ? error : error?.message || '未能切换模型状态，请重试'), 'err');
        return;
      }
      const saved = data?.config || data;
      if (!install(saved)) {
        const fresh = await host.getConfig().catch(() => null);
        if (!current()) return;
        if (!install(fresh)) {
          toast('服务器已接收保存，但未确认模型状态。请刷新核对。', 'warn');
          return;
        }
      }
      const effective = state.config?.agent_models?.[name];
      if (!effective || (effective.enabled !== false) !== enabled) {
        toast('当前配置的模型状态与本次操作不同，请核对。', 'warn');
        return;
      }
      toast(enabled ? '已启用' : canUseLegacyModel(name) ? '已停用此配置，同名旧通道不受影响' : '已停用', 'ok');
    } catch (error) {
      if (current()) toast(scrubUiText(error?.message || '未能确认保存结果，请刷新重试'), 'err');
    } finally {
      modelRowSaving = false;
      const controls = $('modelsList')?.querySelectorAll('.model-row-switch') || [];
      for (const el of controls) el.disabled = false;
      if (current() && restoreFocus && [control, document.body].includes(document.activeElement) &&
          state.activeTab === 'models') {
        [...controls].find(el => el.dataset.modelToggle === name)?.focus();
      }
    }
  }

  function renderModelsList() {
    const container = $('modelsList');
    if (!container) return;
    // 列表即将重建：挂在旧 DOM 上的「⋯」浮层会变成死元素，先关掉。
    closeAllMenus();
    container.innerHTML = '';

    const models = state.config?.agent_models || {};
    const routeNames = new Map(Object.entries(models).map(([name, model]) => [name, isRouteModel(model, name)]));
    const countEl = $('modelsCount');
    const routeCount = [...routeNames.values()].filter(Boolean).length;
    if (countEl) countEl.textContent = `${routeNames.size - routeCount} 个普通模型 · ${routeCount} 条路由`;

    const q = state.modelQuery || '';
    const orderedKeys = Object.keys(models).sort().filter((mName) => {
      if (!q) return true;
      const m = models[mName] || {};
      const cands = (m.candidates || []).map((c) => `${c.provider} ${c.target_model}`).join(' ');
      return `${mName} ${cands}`.toLowerCase().includes(q);
    });

    if (orderedKeys.length === 0) {
      const filtered = Boolean(q);
      const empty = ce('div');
      empty.className = 'gcard card-pad';
      const msg = ce('p');
      msg.className = 'text-muted';
      msg.textContent = filtered
        ? '没有匹配的模型'
        : '还没有模型：选一个供应商，挑它下面的一个模型，网关就能对外提供它';
      empty.appendChild(msg);
      if (!filtered) {
        const btn = ce('button');
        btn.type = 'button';
        // 页头已有唯一的「添加模型」主按钮；空状态这里用普通按钮（v2 §4.3）。
        btn.className = 'btn mt-3';
        btn.textContent = '添加模型';
        clk(btn, () => openAddModelDialog());
        empty.appendChild(btn);
      }
      container.appendChild(empty);
      return;
    }

    for (const multi of [false, true]) {
      const names = orderedKeys.filter((name) => routeNames.get(name) === multi);
      if (!names.length) continue;
      const title = ce('h2');
      title.className = 'glabel';
      title.textContent = multi ? '路由' : '普通模型';
      const group = ce('div');
      group.className = 'gcard';
      container.append(title, group);
      for (const mName of names) {
        const m = models[mName];
        const cands = m.candidates || [];
        const first = cands.find(Boolean);
        const upstream = String(first?.target_model || '').trim() || mName;
        const providers = [...new Set(cands.filter(Boolean).map(c => c.provider).filter(Boolean))];
        const meta = multi ? [providers.map(providerNameOf).join('、'), strategyLabel(routeStrategy(m))] :
          first ? [providerNameOf(first.provider), upstream !== mName ? upstream : ''] : ['还没有来源：点开添加'];
        if (!isHubMode()) {
          const protocols = modelProtocols(m).map(protocol => PROTOCOL_LABELS[protocol]).filter(Boolean);
          if (protocols.length) meta.push(protocols.join(' / '));
          else if (m.enabled !== false) meta.push('无启用协议');
          if (m.enabled === false && canUseLegacyModel(mName)) meta.push('同名旧通道仍启用');
        }
        const st = routeStatusOf(m);
        const control = makeSwitch({
          on: m.enabled !== false,
          label: `启用${multi ? '路由' : '模型'} ${mName}`,
          disabled: modelRowSaving,
          onChange: next => setModelRowEnabled(mName, next, control),
        });
        control.classList.add('model-row-switch');
        control.dataset.modelToggle = mName;
        const row = listRow({
          cls: 'model-list-row',
          title: `<button type="button" class="text-link model-row-open">${eh(mName)}</button>`,
          sub: eh(meta.filter(Boolean).join(' · ')) +
            (isHubMode() ? '' : `<span data-model-activity="${eh(mName)}"></span>`),
          status: { dot: st.dot, label: st.word },
          count: modelSourceSummary(cands, mName),
          trailing: control,
          chevron: false,
          onOpen: () => openModelEditDialog(mName),
        });
        for (const field of row.querySelectorAll('.row-status, .row-count')) field.title = field.textContent;
        clk(row.querySelector('.model-row-open'), () => openModelEditDialog(mName));
        if (!isHubMode()) row.querySelector('.name').append(accessModelTools(mName));
        group.appendChild(row);
      }
    }
    renderModelActivity();
  }

  // 保存 / 删除成功后：列表滚到那一行并短暂高亮（借 .expanded 的悬停底色）。
  function flashModelRow(mName) {
    renderModelsList();
    const container = $('modelsList');
    if (!container) return;
    const target = [...container.querySelectorAll('.row .model-row-open')]
      .find((el) => el.textContent === mName);
    const rowEl = target ? target.closest('.row') : null;
    if (!rowEl) return;
    rowEl.scrollIntoView({ block: 'center' });
    rowEl.classList.add('expanded');
    setTimeout(() => rowEl.classList.remove('expanded'), 1600);
  }

  // ============ 添加模型弹框（一个窗口，不分步） ============

  const amState = {
    provId: '',
    keyLabels: new Set(),
    defaultedFor: '',
    tests: new Map(),
    limiter: null,
    pickedModels: new Set(),
    names: Object.create(null), // 上游模型 → 对外模型名草稿（'' = 跟随上游）
    manualOpen: false,
    probingFor: '',
    probeError: '',
  };

  function amPickerHooks() {
    return {
      draw: drawAddModels,
      probeId: 'am_probe',
      probe: () => probePicker(amState, drawAddModels),
      onPicked: () => {
        drawAddNames();
        drawAddSummary();
      },
    };
  }

  function amProvChanged() {
    amState.names = Object.create(null);
    amState.manualOpen = false;
    amState.probeError = '';
    $('am_manual_text').value = '';
    resetTestOut('am_test_out');
    drawAddKeySection();
    drawAddModels();
    drawAddNames();

  }

  function onAddProvChange(nextId) {
    return changePickerProv(amState, nextId, {
      provSlotId: 'am_prov_slot',
      prefix: 'am',
      draw: drawAddModels,
      afterChange: () => amProvChanged(),
    });
  }

  function drawAddKeySection() {
    const options = sourceKeyOptions(amState.provId);
    // 换供应商后默认第一把；操作者清空后不再代选。
    if (options.length && amState.defaultedFor !== amState.provId) {
      amState.keyLabels = new Set([options[0].value]);
      amState.defaultedFor = amState.provId;
    }
    drawKeySlot($('am_key_slot'), {
      options,
      values: amState.keyLabels,
      hint: !amState.provId ? '请先选择供应商' : options.length ? '' : '没有启用的 Key',
      onChange(values) {
        amState.keyLabels = new Set(values);
        clearPickerTests(amState);
        resetTestOut('am_test_out');
        drawAddModels();
        drawAddSummary();
      },
    });
    drawAddSummary();
  }

  function drawAddModels() {
    drawPickerModels('am', amState, amPickerHooks());
  }

  function addNameOf(model) {
    return String(amState.names[model] || '').trim() || String(model || '').trim();
  }

  function updateAddNameHint() {
    const models = [...amState.pickedModels];
    const names = models.map(addNameOf);
    const existing = state.config?.agent_models || {};
    const hints = $('am_name_box')?.querySelectorAll('[data-am-hint]') || [];
    hints.forEach((hint, i) => {
      const name = names[i];
      const route = Object.hasOwn(existing, name) && existing[name];
      toggle(hint, Boolean(route));
      if (!route) return;
      const crossSource = route.candidates?.some((source) => source?.provider && (source.provider !== amState.provId || upstreamOf(source, name) !== models[i]));
      hint.title = hint.textContent = `并入「${name}」${crossSource ? ' · 多来源路由' : ''} · 沿用${strategyLabel(routeStrategy(route))}`;
    });
    const button = $('btnSaveAddModel');
    if (button) button.textContent = names.length && names.every((name) => Object.hasOwn(existing, name))
      ? '并入现有配置' : '添加模型';
  }

  function drawAddNames() {
    const box = $('am_name_box');
    if (!box) return;
    const models = [...amState.pickedModels];
    if (models.length === 0) {
      box.innerHTML = '<div class="text-xs text-muted">先选择上游模型</div>';
      updateAddNameHint();
      return;
    }
    if (models.length === 1) {
      const m = models[0];
      box.innerHTML = `<input class="input input--code" id="am_name_one" aria-label="对外模型名" value="${eh(amState.names[m] || '')}" placeholder="默认与上游一致：${eh(m)}">`
        + '<div class="route-merge-note clip-text" data-am-hint hidden></div>';
      const inp = $('am_name_one');
      inp?.addEventListener('input', () => {
        amState.names[m] = inp.value;
        updateAddNameHint();
      });
    } else {
      // 多个模型：每模型一行，默认与上游一致。
      box.innerHTML = models.map((m) => `<div class="input-row mt-1">${lineText(m)}<input class="input input--code" data-amname="${eh(m)}" value="${eh(amState.names[m] || '')}" placeholder="默认与上游一致" aria-label="${eh(m)} 的对外模型名"></div><div class="route-merge-note clip-text" data-am-hint hidden></div>`).join('');
      box.querySelectorAll('input[data-amname]').forEach((inp) => {
        inp.addEventListener('input', () => {
          amState.names[inp.getAttribute('data-amname')] = inp.value;
          updateAddNameHint();
        });
      });
    }
    updateAddNameHint();
  }

  function drawAddSummary() {
    const el = $('am_summary');
    const saveBtn = $('btnSaveAddModel');
    const n = amState.pickedModels.size;
    const keys = [...amState.keyLabels];
    if (saveBtn) saveBtn.disabled = n === 0 || !keys.length || amState.saving;
    const testBtn = $('am_test');
    if (testBtn) testBtn.disabled = n === 0 || !keys.length;
    if (!el) return;
    if (!keys.length) el.title = el.textContent = '请选择 Key';
    else if (!n) el.title = el.textContent = '还没有选择模型';
    else el.title = el.textContent = '已选 ' + n + ' 个模型 · 绑定 ' + keys.join('、');
  }

  function buildAddForm() {
    const box = $('am_form');
    if (!box) return;
    box.innerHTML = `
      <label>供应商</label><div id="am_prov_slot"></div>
      <label>Key</label><div id="am_key_slot"></div>
      ${pickerTpl('am')}
      <label>对外模型名</label><div id="am_name_box"></div>
      ${isHubMode() ? '' : `<label>测试接口</label><div class="fields">${probeTypePicker('am_probe')}</div>`}
    `;

    mountUsableProviderPill($('am_prov_slot'), 'am_prov', amState.provId, (val) => onAddProvChange(String(val || '')));
    mountProbeTypePicker('am_probe', '', () => {
      clearPickerTests(amState);
      resetTestOut('am_test_out');
      drawAddModels();
    });
    toggle('am_test', !isHubMode());
    wirePicker('am', amState, amPickerHooks());
    drawAddKeySection();
    drawAddModels();
    drawAddNames();
    drawAddSummary();
  }

  function openAddModelDialog(providerId = '') {
    resetPickerState(amState);
    amState.provId = typeof providerId === 'string' ? providerId : '';
    amState.names = Object.create(null);
    resetTestOut('am_test_out');
    buildAddForm();
    openDialog('addModelDialog', { focus: amState.provId ? 'am_filter' : 'am_prov' });
    if (amState.provId && !Object.hasOwn(state.probedModelsByProvider, amState.provId)) {
      probePicker(amState, drawAddModels);
    }
  }

  async function requestCloseAddDialog() {
    if (amState.saving) return;
    if (amState.pickedModels.size > 0 || $('am_manual_text')?.value.trim()) {
      const ok = await confirmDialog({
        title: '放弃添加模型？',
        message: '已选的供应商、Key 与上游模型不会被保存。',
        danger: true,
        confirmText: '放弃修改',
      });
      if (!ok) return;
    }
    clearPickerTests(amState);
    closeDialog('addModelDialog');
  }

  // 尾部「测试已选」：所选模型逐个用所选 Key 发「你好」，结果标在胶囊上。
  async function testAddModel() {
    if (!amState.provId || !amState.pickedModels.size) return;
    const type = $('am_probe')?.value;
    await Promise.all([...amState.pickedModels].map((model) => testPickerModel(amState, model, 'am', type)));
  }

  // 每个所选模型按点选顺序保存 Key 绑定；只在同一对外名称内去重。
  async function saveAddModel() {
    if (amState.saving) return;
    const models = [...amState.pickedModels];
    if (!amState.provId) return toast('请选择供应商', 'warn');
    if (!state.config?.providers?.[amState.provId]) return toast('供应商不存在，请先在供应商页创建', 'warn');
    if (models.length === 0) return toast('请勾选或手动填写至少一个上游模型', 'warn');
    if (models.some((model) => addNameOf(model) === '__proto__')) return toast('请换一个对外模型名', 'warn');

    const keys = sourceKeyOptions(amState.provId).map((option) => option.value).filter((label) => amState.keyLabels.has(label));
    if (!keys.length) return toast('请选择 Key', 'warn');
    const routeFlags = {
      enabled: true,
      active_key: '',
      no_reasoning: routePurpose(routeStrategy({})) === 'batch',
      force_non_stream: false,
    };

    state.config = state.config || { providers: {}, agent_models: {} };
    state.config.agent_models = state.config.agent_models || {};

    const saved = new Set();
    for (const model of models) {
      const routeName = addNameOf(model);
      if (!routeName) return toast('对外模型名不能为空', 'warn');
      const sources = keys.map((label) => ({
        provider: amState.provId,
        target_model: model,
        key_label: label,
        enabled: true,
        weight: 1,
        max_concurrency: 0,
      }));

      const configs = state.config.agent_models;
      const existingRoute = Object.hasOwn(configs, routeName) && configs[routeName];
      if (existingRoute) {
        existingRoute.candidates = existingRoute.candidates || [];
        const used = new Set(existingRoute.candidates.map((existing) => candKeyOf(existing, routeName)));
        const fresh = sources.filter((source) => !used.has(candKeyOf(source, routeName)));
        if (!fresh.length) continue;
        existingRoute.candidates.push(...fresh);
        saved.add(routeName);
        continue;
      }

      state.config.agent_models[routeName] = {
        origin: isHubMode() ? 'vault' : 'local',
        ...routeFlags,
        candidates: sources,
      };
      // 同名旧 KB 通道一起删（不存在时是空操作）。
      if (state.config.kb_models) delete state.config.kb_models[routeName];
      saved.add(routeName);
    }
    const savedNames = [...saved];

    if (savedNames.length === 0) return toast('这些模型和 Key 已绑定到所填的对外名称', 'warn');
    amState.saving = true;
    drawAddSummary();
    const pendingName = savedNames.length === 1 ? savedNames[0] : '';
    const pending = pendingName
      ? { scope: 'agent_models', key: pendingName, value: state.config.agent_models[pendingName] }
      : null;
    const ok = await persistConfig(`已保存 ${savedNames.length === 1 ? savedNames[0] : `${savedNames.length} 个模型`}`, pending);
    amState.saving = false;
    if (!ok) {
      await loadData();
      drawAddSummary();
      return;
    }
    clearPickerTests(amState);
    closeDialog('addModelDialog');
    flashModelRow(savedNames[0]);
  }

  // ============ 编辑模型弹框 ============

  let edDlg = { orig: '', draft: null, snapshot: '' };
  let edDragIdx = -1;

  // 「添加来源」内嵌面板的会话状态（复用添加模型的来源与模型控件）。
  const edAdd = {
    provId: '',
    keyLabels: new Set(),
    tests: new Map(),
    limiter: null,
    pickedModels: new Set(),
    manualOpen: false,
    probingFor: '',
    probeError: '',
  };

  function edPickerHooks() {
    return {
      draw: drawEdAddModels,
      probeId: 'me_probe',
      probe: () => probePicker(edAdd, drawEdAddModels),
    };
  }

  function edUpstreamOf(c) {
    return upstreamOf(c, edDlg.orig || '');
  }

  // 单 Key 并发按「供应商 + 上游模型」存在节点的供应商上，只有高并发调度使用。
  // 编辑中的改动先放在 edDlg.limits，随模型一起保存；0 表示清除。
  function savedConcurrency(c) {
    return Number(state.config?.providers?.[c.provider]?.model_concurrency?.[edUpstreamOf(c)]) || 0;
  }

  function modelConcurrency(c) {
    return edDlg.limits[JSON.stringify([c.provider, edUpstreamOf(c)])] ?? savedConcurrency(c);
  }

  function setModelConcurrency(c, value) {
    const key = JSON.stringify([c.provider, edUpstreamOf(c)]);
    if (value === savedConcurrency(c)) delete edDlg.limits[key];
    else edDlg.limits[key] = value;
  }

  function applyModelLimits(config, limits) {
    const changes = Object.entries(limits || {});
    if (!changes.length) return config;
    const providers = { ...config.providers };
    for (const [key, value] of changes) {
      const [id, model] = JSON.parse(key);
      if (!providers[id]) continue;
      const map = { ...providers[id].model_concurrency };
      if (value) map[model] = value;
      else delete map[model];
      providers[id] = { ...providers[id], model_concurrency: map };
      if (!Object.keys(map).length) delete providers[id].model_concurrency;
    }
    return { ...config, providers };
  }

  function isEdDirty() {
    if (!edDlg.draft) return false;
    const nameVal = String($('ed_m_name')?.value ?? '').trim();
    const pendingSources = $('me_add_box')?.hidden === false &&
      (edAdd.pickedModels.size > 0 || $('me_ac_manual_text')?.value.trim());
    return Boolean(pendingSources || edDlg.keyDraft?.picked.size || Object.keys(edDlg.limits).length) || routeEditorSnapshot(nameVal, edDlg.draft) !== edDlg.snapshot;
  }

  function routeEditorSnapshot(name, draft) {
    const copy = structuredClone(draft);
    copy.enabled = copy.enabled !== false;
    copy.no_reasoning = Boolean(copy.no_reasoning);
    copy.force_non_stream = Boolean(copy.force_non_stream);
    normCands(copy.candidates);
    if (copy.routing_options) {
      copy.routing_options.disable_failover = Boolean(copy.routing_options.disable_failover);
      copy.routing_options.minimum_vision_effort = Boolean(copy.routing_options.minimum_vision_effort);
      copy.routing_options.rate_limit_policy ||= '';
      copy.routing_options.distribution ||= '';
      copy.routing_options.first_byte_timeout_sec ||= 0;
      copy.routing_options.total_timeout_sec ||= 0;
    }
    return JSON.stringify({ name: name.trim(), draft: copy }, (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
    });
  }

  async function requestCloseEditDialog() {
    if (edDlg.saving) return;
    if (isEdDirty()) {
      const ok = await confirmDialog({
        title: '放弃修改？',
        message: edDlg.creating ? '这条新路由尚未保存。' : `${edDlg.orig} 的修改还没有保存，放弃后这些改动会丢失。`,
        danger: true,
        confirmText: '放弃修改',
      });
      if (!ok) return;
    }
    // 关闭即取消还没返回的测试。
    stopEdTests();
    clearPickerTests(edAdd);
    closeDialog('modelEditDialog');
  }

  function drawEdHeader() {
    const t = $('me_title');
    if (t) t.title = t.textContent = edDlg.creating ? '新建路由' : edDlg.orig;
    const st = routeStatusOf(edDlg.draft);
    const stEl = $('me_status');
    if (stEl) {
      stEl.hidden = Boolean(edDlg.creating);
      stEl.innerHTML = `<span class="dot dot--${st.dot}" aria-hidden="true"></span><span>${eh(st.word)}</span>`;
    }
    $('me_protocols').innerHTML = isHubMode() ? '' : modelProtocolStatus(modelProtocols(edDlg.draft));
    const draft = edDlg.draft;
    const count = modelSourceGroups(draft.candidates, edDlg.orig).length;
    const multi = edDlg.creating || isRouteModel(draft, edDlg.orig);
    const source = edOrdinarySource();
    const origin = isHubMode() ? '中枢配置' : '本地配置';
    $('me_route_meta').textContent = count ? `${multi ? '路由' : '普通模型'} · ${modelSourceSummary(draft.candidates, edDlg.orig)} · ${origin}` : '';
    $('btnDelModel').textContent = multi ? '删除路由' : '删除模型';
    toggle('btnDelModel', !edDlg.creating);
    $('btnSaveEditModel').textContent = edDlg.creating ? '创建路由' : '保存';
    syncRouteSave();
    // 绑定多把 Key 的模型与路由共用同一组策略卡片。
    const canChoose = hasDispatchChoice(draft);
    const routeMode = multi || edDlg.creating;
    $('me_source_title').textContent = routeMode ? '来源' : 'Key';
    const summary = $('me_single_source');
    summary.textContent = source ? `供应商：${providerNameOf(source.provider)} · 上游模型：${edUpstreamOf(source)}` : '';
    toggle('me_single_source_row', Boolean(source));
    toggle('me_add_key', Boolean(source));
    toggle('me_add_src', !source);
    // 单 Key 的普通模型没有可改写的请求项，只有节点上的并发设置。向量和重排没有流式。
    const nonstream = (!source || canChoose) && !isVectorRoute();
    const showConcurrency = !isHubMode() && Boolean(source);
    toggle('ed_m_nonstream_label', nonstream);
    toggle('ed_m_nonstream_slot', nonstream);
    toggle('ed_group_limit', showConcurrency);
    toggle('ed_m_conc_label', showConcurrency);
    toggle('ed_m_conc_slot', showConcurrency);
    if (showConcurrency) {
      const input = $('ed_m_conc');
      const value = modelConcurrency(source);
      if (document.activeElement !== input) input.value = value || '';
    }
    toggle('ed_route_label', canChoose);
    toggle('ed_route_strategies', canChoose);
    toggle('ed_route_options', canChoose && Boolean(routePurpose(routeStrategy(draft))));
    syncEditGroups();
  }

  function syncRouteSave() {
    $('btnSaveEditModel').disabled = Boolean(edDlg.saving || edDlg.keyDraft?.picked.size || edAdd.keyLabels.size ||
      (edDlg.creating && (!edDlg.draft.candidates.some((source) => source.enabled !== false) || !$('ed_m_name').value.trim())));
  }

  function syncRouteConcurrency() {
    const note = $('me_route_hint');
    if (!note) return;
    const draft = edDlg.draft;
    const enabled = draft.candidates.filter((candidate) => candidate.enabled !== false);
    if (edDlg.creating && !enabled.length) {
      note.textContent = '添加来源：可以是不同供应商、不同上游模型，或同一模型的多把 Key';
      return;
    }
    const strategy = routeStrategy(draft);
    if (edOrdinarySource() || !hasDispatchChoice(draft) || !routePurpose(strategy)) {
      note.textContent = '';
      return;
    }
    if (routePurpose(strategy) === 'ordered') {
      note.textContent = strategy === 'fast' ? '优先近期响应较快的来源，未测来源先采样'
        : strategy === 'sticky_failover' ? '开启粘性时按会话分配。无会话标识时使用配置顺序或最近成功的来源。'
          : sourceTableColumns(strategy, draft.candidates, false).showOrder ? '拖拽或输入序号调整顺序' : '';
      return;
    }
    const ocrLimit = !isHubMode() && $('ed_m_name')?.value.trim() === 'ocr'
      ? ` · OCR 接口并发 ${state.config?.settings?.ocr_max_inflight || DEFAULT_OCR_INFLIGHT}` : '';
    const capped = !isHubMode() && enabled.some((candidate) => modelConcurrency(candidate));
    const order = draft.routing_options?.distribution === 'ordered'
      ? (capped ? '按列表顺序分配，达到并发的来源跳到下一个。' : '按列表顺序分配，前面的失败才用后面的。')
      : (capped ? '各来源轮流，达到并发的来源跳过。' : '各来源轮流。');
    note.textContent = `${order}按供应商总 RPM 与 Key 限额调度${ocrLimit}`;
  }

  function renderEditRouteStrategy() {
    const draft = edDlg.draft;
    const strategy = routeStrategy(draft);
    const purpose = routePurpose(strategy);
    const legacy = !purpose;
    toggle('ed_route_legacy', legacy);
    $('ed_route_legacy_text').textContent = legacy ? `当前策略：${strategyLabel(strategy)}（在设置的原始 JSON 中编辑）` : '';
    $('ed_route_strategies').querySelectorAll('button[data-strategy]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.strategy === purpose));
    });
    $('ed_route_reset').disabled = !draft.routing_strategy;
    $('ed_route_global').textContent = draft.routing_strategy
      ? `全局默认：${strategyLabel(routeStrategy({}))}` : '跟随全局默认';
    renderRouteOptions(strategy, purpose);
    drawEdCands();
  }

  // 向量与重排没有思考链，相关开关不显示。
  function isVectorRoute() {
    return ['embedding', 'reranker'].includes(edDlg.orig);
  }

  // 切换等待不填时实际用的值：向量和重排固定 20 秒，其余跟随设置页的对话切换等待。
  function switchWaitDefault() {
    return isVectorRoute() ? 20 : Number(state.config?.settings?.agent_first_byte_timeout_sec) || 120;
  }

  function switchWaitHint() {
    if (isVectorRoute()) return '超过这个时间没返回就换另一家供应商。不填为 20 秒；只剩一家时仍等满。';
    const rule = '有后备来源时，流式等首段内容，非流式等完整响应。不填跟随设置页的对话切换等待。';
    return edDlg.orig === 'ocr' ? `${rule}只对对话接口的调用生效，/v1/ocr 固定等 60 秒。` : rule;
  }

  function totalLimitHint() {
    const rule = '从收到请求到开始回复最多等这么久，排队和换来源都算在内，超过返回超时。流式回复开始输出后不再计时。不填为不限。';
    return edDlg.orig === 'ocr' ? `${rule}只对对话接口的调用生效。` : rule;
  }

  // 总时长上限短于切换等待时，第一个来源就会用完时间，换不到下一个。
  function syncTotalLimitNote() {
    const total = $('ed_route_total');
    if (!total) return;
    const wait = Number($('ed_route_timeout')?.value) || switchWaitDefault();
    $('ed_route_total_note').textContent = total.value && Number(total.value) <= wait
      ? `不超过切换等待的 ${wait} 秒，实际只会尝试一个来源` : '';
  }

  // 分组标题和识图开关的显隐：组里一项都不显示时标题也收起。
  function syncEditGroups() {
    const draft = edDlg.draft;
    const canChoose = hasDispatchChoice(draft);
    const vision = canChoose && !isVectorRoute() && routePurpose(routeStrategy(draft)) === 'batch';
    toggle('ed_route_vision_label', vision);
    toggle('ed_route_vision_slot', vision);
    toggle('ed_group_route', canChoose);
    toggle('ed_group_rewrite', ['ed_route_vision_label', 'ed_m_dims_label', 'ed_concurrent_label', 'ed_m_noreas_label', 'ed_m_nonstream_label']
      .some((id) => $(id) && !$(id).hidden));
  }

  function renderRouteOptions(strategy, purpose) {
    const box = $('ed_route_options');
    const draft = edDlg.draft;
    toggle(box, hasDispatchChoice(draft) && Boolean(purpose));
    if (!purpose) {
      box.replaceChildren();
      return;
    }

    const options = draft.routing_options || {};
    const inheritedAffinity = purpose === 'ordered' && (!['round_robin', 'fast'].includes(strategy) || draft.routing_options);
    const mode = options.affinity ?? (inheritedAffinity ? 'auto' : 'off');
    const setOption = (key, value) => {
      const next = draft.routing_options ??= ['round_robin', 'fast'].includes(strategy) ? { affinity: 'off' } : {};
      if (value === undefined) delete next[key];
      else next[key] = value;
      if (!edDlg.startedWithOptions && !Object.keys(next).length) delete draft.routing_options;
    };
    box.innerHTML = `<div class="form-2col route-options">
      <label>分配顺序</label><div id="ed_route_distribution"></div>
      <label>智能粘性</label>
      <div class="fields"><input type="hidden" id="ed_route_sticky"><div id="ed_route_affinity"></div></div>
      <div class="dlg-secline">失败时</div>
      ${modelSwitchRow('ed_route_failover', '故障切换', '来源失败后尝试下一个可用来源')}
      <label for="ed_route_timeout">切换等待${fieldHint(switchWaitHint(), '切换等待')}</label><div class="fields">
        <input class="input input--short" id="ed_route_timeout" type="number" min="1" max="300" step="1"
          value="${eh(options.first_byte_timeout_sec || '')}" placeholder="${switchWaitDefault()}"> <span class="text-xs text-muted">秒</span>
      </div>
      ${isVectorRoute() ? '' : `<label for="ed_route_total">总时长上限${fieldHint(totalLimitHint(), '总时长上限')}</label><div class="fields">
        <input class="input input--short" id="ed_route_total" type="number" min="1" max="3600" step="1"
          value="${eh(options.total_timeout_sec || '')}" placeholder="不限"> <span class="text-xs text-muted">秒</span>
        <span class="text-xs text-muted" id="ed_route_total_note"></span>
      </div>`}
      <label>被限流时</label><div id="ed_route_rate"></div>
    </div>`;
    if (purpose === 'ordered') {
      $('ed_route_distribution').appendChild(makeSegPicker({
        presets: [
          { value: 'sticky_failover', label: '按会话' },
          { value: 'ordered', label: '顺序' },
          { value: 'round_robin', label: '轮流' },
          { value: 'fast', label: '速度优先' },
        ],
        value: strategy, custom: false,
        onChange: (value, changed) => { if (changed) setEditRouteStrategy(value); },
      }).el);
    } else {
      $('ed_route_distribution').appendChild(makeSegPicker({
        presets: [{ value: 'rotate', label: '轮流' }, { value: 'ordered', label: '顺序' }],
        value: options.distribution === 'ordered' ? 'ordered' : 'rotate', custom: false,
        onChange: (value, changed) => {
          if (!changed) return;
          setOption('distribution', value === 'ordered' ? 'ordered' : undefined);
          syncRouteConcurrency();
          drawEdCands();
        },
      }).el);
    }
    const affinity = $('ed_route_affinity');
    const affinityPicker = makePillSelect({
      ariaLabel: '会话保持',
      options: [{ value: 'auto', label: '自动' }, { value: 'session', label: '整个会话' }, { value: 'turn', label: '一轮之内' }],
      value: mode === 'off' ? 'auto' : mode,
      onChange: (value, option, changed) => { if (changed) setOption('affinity', value); },
    });
    affinity.appendChild(affinityPicker.el);
    toggle(affinity, mode !== 'off');
    mountFormSwitch('ed_route_sticky', mode !== 'off', '智能粘性', false, (enabled) => {
      setOption('affinity', enabled ? affinityPicker.getValue() : 'off');
      toggle(affinity, enabled);
    });
    mountFormSwitch('ed_route_failover', !options.disable_failover, '故障切换', false, (enabled) => {
      setOption('disable_failover', enabled ? undefined : true);
    });
    if (purpose === 'batch' && !isVectorRoute()) {
      $('ed_route_vision_slot').innerHTML = '<input type="hidden" id="ed_route_vision">';
      mountFormSwitch('ed_route_vision', Boolean(options.minimum_vision_effort), '最低识图思考', false,
        (enabled) => setOption('minimum_vision_effort', enabled));
    }
    $('ed_route_rate').appendChild(makePillSelect({
      ariaLabel: '被限流时',
      options: [{ value: '', label: '默认' }, { value: 'keep', label: '保持原位' }, { value: 'last', label: '排到最后' }],
      value: options.rate_limit_policy || '',
      onChange: (value, option, changed) => { if (changed) setOption('rate_limit_policy', value || undefined); },
    }).el);
    const timeout = $('ed_route_timeout');
    timeout.addEventListener('input', () => {
      if (timeout.validity.valid) setOption('first_byte_timeout_sec', timeout.valueAsNumber || undefined);
      syncTotalLimitNote();
    });
    const total = $('ed_route_total');
    total?.addEventListener('input', () => {
      if (total.validity.valid) setOption('total_timeout_sec', total.valueAsNumber || undefined);
      syncTotalLimitNote();
    });
    syncTotalLimitNote();
  }

  function setEditRouteStrategy(strategy) {
    const draft = edDlg.draft;
    const previous = routeStrategy(draft);
    if (strategy) draft.routing_strategy = strategy;
    else delete draft.routing_strategy;
    if (strategy && strategy !== previous) delete draft.active_key;
    if (strategy === 'round_robin' || strategy === 'fast') draft.routing_options ??= {};
    if (strategy === 'batch' && previous !== 'batch') {
      edDlg.reasoningSwitch.setValue(true);
      (draft.routing_options ??= {}).minimum_vision_effort ??= true;
    }
    renderEditRouteStrategy();
  }

  // 路由来源的限流只读展示：供应商总 RPM 由供应商「高级」设置，Key 限额在 Key 编辑里设置。
  // 旧配置留下的来源并发上限仍会生效，所以照实显示，不提供修改。
  function sourceLimitText(candidate, modelLimit = 0) {
    const provider = state.config?.providers?.[candidate.provider];
    const rpm = Number(provider?.rpm_per_key) || 0;
    const key = (provider?.api_keys || []).find((k) => k && (k.label || k.id) === candidate.key_label);
    const keyRpm = Number(key?.max_rpm) || 0;
    const conc = modelLimit || Number(candidate.max_concurrency) || 0;
    return [rpm ? `${rpm} 次/分` : '', keyRpm ? `Key ${keyRpm} 次/分` : '', conc ? `并发 ${conc}` : '']
      .filter(Boolean).join(' · ') || '不限';
  }

  function sourceTableColumns(strategy, candidates, ordinary) {
    return {
      showOrder: !ordinary && candidates.length > 1 && ['ordered', 'sticky_failover', 'round_robin', 'batch'].includes(strategy),
      showConcurrency: !ordinary,
    };
  }

  function drawEdCands() {
    const body = $('me_cand_body');
    if (!body) return;
    const draft = edDlg.draft;
    const cands = draft.candidates;
    const strategy = routeStrategy(draft);
    const ordinary = Boolean(edOrdinarySource());
    const { showOrder, showConcurrency } = sourceTableColumns(strategy, cands, ordinary);
    const concurrent = !ordinary && !isVectorRoute() && cands.length > 1 && routePurpose(strategy) === 'batch';
    const full = !isHubMode();
    toggle('ed_concurrent_label', concurrent);
    toggle('ed_concurrent_slot', concurrent);
    $(concurrent ? 'ed_concurrent_slot' : 'ed_m_noreas_slot').appendChild(edDlg.reasoningControl);
    const noreas = !concurrent && !isVectorRoute() && !(ordinary && !hasDispatchChoice(draft));
    toggle('ed_m_noreas_label', noreas);
    toggle('ed_m_noreas_slot', noreas);
    syncEditGroups();
    const leading = showOrder ? '<th scope="col" class="route-order-head">顺序</th>' : '';
    const table = body.closest('table');
    table.classList.toggle('sources-table', !ordinary);
    table.classList.toggle('sources-table--with-limit', showConcurrency);
    table.classList.toggle('model-keys-table', ordinary);
    $('me_cand_head').innerHTML = ordinary
      ? '<tr><th class="cell-flex" scope="col">Key</th><th scope="col">状态</th><th class="model-key-actions-head" scope="col">操作</th></tr>'
      : `<tr>${leading}<th class="cell-flex" scope="col">来源</th><th class="cell-key" scope="col">Key</th>${showConcurrency ? '<th class="model-limit-head" scope="col">限流/并发</th>' : ''}<th class="model-status-head" scope="col">状态</th><th class="model-key-actions-head" scope="col">操作</th></tr>`;
    syncRouteConcurrency();
    if (cands.length === 0) {
      body.innerHTML = `<tr><td colspan="${ordinary ? 3 : 4 + Number(showOrder) + Number(showConcurrency)}" class="text-muted">${ordinary ? '还没有绑定 Key' : '还没有来源'}</td></tr>`;
      return;
    }
    body.innerHTML = cands.map((candidate, i) => {
      if (ordinary) return `<tr data-i="${i}">
        <td>${lineText(candidate.key_label || '未绑定')}</td>
        <td id="me_cand_st_${i}">${ordinaryKeyStatus(candidate, full)}</td>
        <td class="model-action-cell"><div class="model-key-actions" id="me_cand_actions_${i}"></div></td>
      </tr>`;
      const name = providerNameOf(candidate.provider);
      const sortCell = showOrder ? `<td><div class="route-order">
        <span data-route-drag draggable="true" aria-hidden="true" title="拖拽调整顺序">⋮⋮</span>
        <input class="input input--compact tabular" type="number" min="1" max="${cands.length}" step="1" value="${i + 1}"
          aria-label="${eh(name)} / ${eh(edUpstreamOf(candidate))}：来源 ${i + 1} 的顺序" data-route-order>
      </div></td>` : '';
      return `<tr data-i="${i}">
        ${sortCell}
        <td>${lineText([name, edUpstreamOf(candidate)].filter(Boolean).join(' · '))}</td>
        <td>${lineText(candidate.key_label || '未绑定')}</td>
        ${showConcurrency ? `<td id="me_cand_conc_${i}"></td>` : ''}
        <td id="me_cand_st_${i}">${full ? candStatusHtml(candidate) : ordinaryKeyStatus(candidate, false)}</td>
        <td class="model-action-cell"><div class="model-key-actions" id="me_cand_actions_${i}"></div></td>
      </tr>`;
    }).join('');
    cands.forEach((candidate, i) => {
      const actions = $(`me_cand_actions_${i}`);
      if (full) {
        const test = ce('button');
        test.type = 'button';
        test.className = 'btn btn--sm btn--ghost';
        test.dataset.test = '';
        test.setAttribute('aria-label', ordinary ? `测试 Key ${candidate.key_label || i + 1}` : `测试来源 ${i + 1}`);
        syncTestButton(test, candidate);
        clk(test, () => runEdTest(candidate));
        actions.appendChild(test);
      }
      actions.appendChild(buildMenu([
        !ordinary && { label: '改上游模型', onClick: () => openEdUpstream(candidate) },
        !ordinary && { label: '更换 Key', onClick: () => openEdReplaceKey(candidate) },
        !ordinary && full && strategy === 'batch' && { label: '设置并发', onClick: () => openEdConcurrency(candidate) },
        { label: ordinary ? '移除 Key' : '移除来源', danger: true, onClick: () => removeEdCand(i) },
      ], { label: ordinary ? `Key ${candidate.key_label} 的更多操作` : `来源 ${i + 1} 的更多操作` }));
      if (ordinary) return;
      if (showConcurrency) {
        const cell = $(`me_cand_conc_${i}`);
        cell.textContent = cell.title = sourceLimitText(candidate, full && strategy === 'batch' ? modelConcurrency(candidate) : 0);
      }

    });
  }

  function moveRouteSource(candidates, from, to) {
    const valid = (i) => Number.isInteger(i) && i >= 0 && i < candidates.length;
    if (!valid(from) || !valid(to) || from === to) return false;
    const [source] = candidates.splice(from, 1);
    candidates.splice(to, 0, source);
    return true;
  }

  function applySourceOrder(input, restoreFocus) {
    const row = input.closest('tr[data-i]');
    if (!row) return;
    const from = Number(row.dataset.i);
    const to = input.valueAsNumber - 1;
    if (!moveRouteSource(edDlg.draft.candidates, from, to)) {
      input.value = String(from + 1);
      return;
    }
    drawEdCands();
    if (restoreFocus) $('me_cand_body').querySelector(`tr[data-i="${to}"] [data-route-order]`)?.focus();
  }

  function removeEdCand(i) {
    edDlg.draft.candidates.splice(i, 1);
    drawEdHeader();
    drawEdCands();
    drawEdAddKeys();
  }

  function wireEdCandBody(body) {
    body.addEventListener('change', (event) => {
      if (event.target.matches('[data-route-order]')) applySourceOrder(event.target, false);
    });
    body.addEventListener('keydown', (event) => {
      const input = event.target;
      if (!input.matches('[data-route-order]') || event.key !== 'Enter') return;
      event.preventDefault();
      applySourceOrder(input, true);
    });
    body.addEventListener('dragstart', (event) => {
      const row = event.target.closest('[data-route-drag]')?.closest('tr[data-i]');
      edDragIdx = row ? Number(row.dataset.i) : -1;
      if (!row || !event.dataTransfer) return;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(edDragIdx));
    });
    body.addEventListener('dragover', (event) => {
      if (edDragIdx < 0 || !event.target.closest('tr[data-i]')) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    });
    body.addEventListener('drop', (event) => {
      if (edDragIdx < 0) return;
      event.preventDefault();
      const row = event.target.closest('tr[data-i]');
      const from = edDragIdx;
      edDragIdx = -1;
      if (row && moveRouteSource(edDlg.draft.candidates, from, Number(row.dataset.i))) drawEdCands();
    });
    body.addEventListener('dragend', () => { edDragIdx = -1; });
  }

  function syncTestButton(button, c) {
    const pending = Boolean(edTestOf(c)?.pending);
    button.textContent = pending ? '测试中…' : '测试';
    button.disabled = pending || !c.provider || !c.key_label;
  }

  // 只重画这一行的状态和按钮，不打断别的行上的操作。
  function paintEdRow(c) {
    const i = edDlg.draft?.candidates.indexOf(c) ?? -1;
    if (i < 0) return;
    const cell = $(`me_cand_st_${i}`);
    if (cell) cell.innerHTML = edOrdinarySource() ? ordinaryKeyStatus(c, true) : candStatusHtml(c);
    const button = $(`me_cand_actions_${i}`)?.querySelector('[data-test]');
    if (button) syncTestButton(button, c);
  }

  // 用候选自己的 Key 绑定测一次。正在测的来源返回同一个请求。
  function testEdCandidate(c) {
    if (!c?.provider || !c.key_label || edDlg.saving) return Promise.resolve(null);
    const running = edTestOf(c);
    if (running?.pending) return running.promise;
    const editor = edDlg;
    editor.tests ||= testLimiter();
    const entry = { provider: c.provider, keyLabel: String(c.key_label), model: edUpstreamOf(c), pending: true };
    candidateTests.set(c, entry);
    const type = $('me_probe')?.value;
    entry.promise = editor.tests.run((signal) => testOnce({
      provider: entry.provider, keyLabel: entry.keyLabel, model: entry.model, type, signal,
    })).then((done) => {
      if (edDlg !== editor || candidateTests.get(c) !== entry) return null;
      if (done) candidateTests.set(c, { ...entry, pending: false, res: done.res });
      else candidateTests.delete(c);
      paintEdRow(c);
      return done;
    });
    paintEdRow(c);
    return entry.promise;
  }

  async function runEdTest(c) {
    const editor = edDlg;
    const done = await testEdCandidate(c);
    if (!done || edDlg !== editor) return;
    paintTest($('me_test_out'), done.res, done.ms, c.provider, c.key_label, edUpstreamOf(c));
    drawEdHeader();
  }

  function stopEdTests() {
    edDlg.testingAll = false;
    edDlg.tests?.cancel();
    edDlg.tests = null;
  }

  // 并发测试全部来源；进行中按钮变成「停止」。
  async function testAllEdCandidates() {
    const btn = $('me_test_all');
    const out = $('me_test_out');
    if (!btn || edDlg.saving) return;
    const editor = edDlg;
    if (editor.testingAll) return stopEdTests();
    const ordinary = Boolean(edOrdinarySource());
    const cands = editor.draft.candidates.filter((c) => c?.provider && c.key_label);
    if (cands.length === 0) {
      if (out) {
        out.hidden = false;
        out.className = 'm-test-out m-test-out--err';
        out.textContent = ordinary ? '先绑定一把 Key，再测试。' : '先在来源列表里加一个来源，再测试。';
      }
      return;
    }
    editor.testingAll = true;
    btn.textContent = '停止';
    let finished = 0;
    let okCount = 0;
    const progress = () => busyTest(out, `测试中 ${finished}/${cands.length} …`);
    progress();
    await Promise.all(cands.map(async (c) => {
      const done = await testEdCandidate(c);
      if (!done) return;
      finished++;
      if (done.res.valid === true) okCount++;
      if (edDlg === editor && editor.testingAll) progress();
    }));
    // 弹框可能已经为别的模型重新打开，不再碰它的控件。
    if (edDlg !== editor) return;
    const stopped = !editor.testingAll;
    editor.testingAll = false;
    btn.textContent = '测试全部';
    if (out && out.isConnected) {
      out.hidden = false;
      out.className = `m-test-out${stopped ? '' : okCount === cands.length ? ' m-test-out--ok' : ' m-test-out--err'}`;
      out.innerHTML = `<div class="gw-test-meta">${stopped ? `已停止，测完 ${finished}/${cands.length}，${okCount} 个可用`
        : `${ordinary ? 'Key' : '来源'}测试完成：${okCount}/${cands.length} 可用`}</div>`;
    }
    drawEdHeader();
  }

  function buildEditForm() {
    const box = $('me_form');
    if (!box) return;
    const draft = edDlg.draft;
    box.innerHTML = `
      <label for="ed_m_name">对外模型名</label>
      <div><input class="input input--code" id="ed_m_name" value="${eh(edDlg.orig)}" placeholder="${edDlg.creating ? '填写对外模型名' : '留空则用第一个来源的上游模型 ID'}"></div>
      <div class="dlg-secline"><span id="me_source_title">来源</span>${isHubMode() ? '' : `<div class="fields"><span>测试接口</span>${probeTypePicker('me_probe')}<button class="btn btn--sm" id="me_test_all" type="button">测试全部</button></div>`}</div>
      <div class="col-full">
        <div class="fields" id="me_single_source_row" hidden><p id="me_single_source" class="text-sm text-muted"></p><button type="button" class="btn btn--sm btn--ghost" id="me_single_upstream">改上游模型</button></div>
        <div class="table-wrap model-candidates-wrap"><table class="data-table data-table--compact sources-table">
          <thead id="me_cand_head"></thead>
          <tbody id="me_cand_body"></tbody>
        </table></div>
        <div class="fields mt-2">
          <button class="btn btn--sm" id="me_add_key" type="button" hidden>＋ 添加 Key</button>
          <button class="btn btn--sm" id="me_add_src" type="button">＋ 添加来源</button>
          <span id="me_route_hint" class="text-xs text-muted"></span>
        </div>
        <div class="mt-2" id="me_add_box" hidden></div>
      </div>
      <div class="dlg-secline" id="ed_group_route" hidden>分配</div>
      <label id="ed_route_label" hidden>调度策略</label>
      <div id="ed_route_strategies" hidden>
        <div class="route-strategies" role="group" aria-labelledby="ed_route_label">
          ${MODEL_ROUTE_PURPOSES.map(({ value, label, detail }) => `<button class="route-strategy" type="button" data-strategy="${value}" aria-pressed="false"><strong>${label}</strong><span>${detail}</span></button>`).join('')}
        </div>
        <div id="ed_route_legacy" class="text-xs text-muted mt-2" hidden><span id="ed_route_legacy_text"></span><p>选择上面的策略可迁移配置。</p></div>
        <div class="fields mt-2"><span class="text-xs text-muted" id="ed_route_global"></span><button id="ed_route_reset" class="text-link" type="button">恢复跟随全局</button></div>
      </div>
      <div class="col-full" id="ed_route_options" hidden></div>
      <div class="dlg-secline" id="ed_group_rewrite">请求改写</div>
      <label id="ed_route_vision_label" hidden>最低识图思考${fieldHint('使用目录已确认支持的最低档位', '最低识图思考')}</label>
      <div class="fields" id="ed_route_vision_slot" hidden></div>
      ${edDlg.orig === 'embedding' ? `<label id="ed_m_dims_label" for="ed_m_dims">向量维度${fieldHint('所有来源按这个维度返回，覆盖客户端传的值。改动后旧向量库需要重建；留空则跟随客户端', '向量维度')}</label>
      <div><input class="input input--short" id="ed_m_dims" type="number" min="1" max="65536" step="1" value="${eh(draft.dimensions || '')}" placeholder="跟随客户端"></div>` : ''}
      <label id="ed_concurrent_label" hidden>关闭思考</label><div id="ed_concurrent_slot" hidden></div>
      <label id="ed_m_noreas_label">剥离思考${fieldHint('移除请求里的思考参数', '剥离思考')}</label>
      <div id="ed_m_noreas_slot">
        <div class="fields" id="ed_m_noreas_control"><input type="hidden" id="ed_m_noreas"></div>
      </div>
      <label id="ed_m_nonstream_label">强制非流式${fieldHint('以非流式模式请求上游', '强制非流式')}</label>
      <div class="fields" id="ed_m_nonstream_slot"><input type="hidden" id="ed_m_nonstream"></div>
      <div class="dlg-secline" id="ed_group_limit" hidden>并发上限</div>
      <label for="ed_m_conc" id="ed_m_conc_label" hidden>单 Key 并发${fieldHint('高并发调度时单把 Key 同时最多处理这么多请求，满了分给其他来源。所有用到这个供应商和上游模型的高并发路由共用；留空不限', '单 Key 并发')}</label>
      <div id="ed_m_conc_slot" hidden><input class="input input--short" id="ed_m_conc" type="number" min="1" max="1000" step="1" placeholder="不限"></div>
    `;
    $('ed_route_strategies').querySelectorAll('button[data-strategy]').forEach((button) => {
      clk(button, () => {
        if (routeStrategy(draft) !== button.dataset.strategy &&
            !(['sticky_failover', 'round_robin', 'fast'].includes(routeStrategy(draft)) && button.dataset.strategy === 'ordered')) {
          setEditRouteStrategy(button.dataset.strategy);
        }
      });
    });
    clk($('ed_route_reset'), () => setEditRouteStrategy(''));
    for (const [id, key, label] of [
      ['ed_m_noreas', 'no_reasoning', '剥离思考'],
      ['ed_m_nonstream', 'force_non_stream', '强制非流式'],
    ]) {
      const control = mountFormSwitch(id, Boolean(draft[key]), label, false, (next) => { draft[key] = next; });
      if (key === 'no_reasoning') edDlg.reasoningSwitch = control;
    }
    edDlg.reasoningControl = $('ed_m_noreas_control');
    if (isVectorRoute()) {
      toggle('ed_m_noreas_label', false);
      toggle('ed_m_noreas_slot', false);
    }
    renderEditRouteStrategy();
    $('ed_m_dims')?.addEventListener('input', (event) => {
      const input = event.target;
      if (!input.validity.valid) return;
      if (input.value) draft.dimensions = input.valueAsNumber;
      else delete draft.dimensions;
      syncRouteSave();
    });
    $('ed_m_conc').addEventListener('input', (event) => {
      const input = event.target;
      const source = edOrdinarySource();
      if (!source || !input.validity.valid) return;
      setModelConcurrency(source, Number(input.value) || 0);
      syncRouteSave();
    });
    wireEdCandBody($('me_cand_body'));
    $('ed_m_name').addEventListener('input', () => {
      syncRouteConcurrency();
      syncRouteSave();
    });
    clk($('me_add_key'), openEdAddKeyPanel);
    clk($('me_single_upstream'), () => {
      const source = edOrdinarySource();
      if (source) openEdUpstream(source, $('me_single_upstream'));
    });
    clk($('me_add_src'), openEdAddSourcePanel);
    mountProbeTypePicker('me_probe', edDlg.orig, () => {
      stopEdTests();
      clearPickerTests(edAdd);
      resetTestOut('me_test_out');
      resetTestOut('me_ac_test_out');
      if ($('me_test_all')) $('me_test_all').textContent = '测试全部';
      if ($('me_ac_models')) drawEdAddModels();
      for (const c of draft.candidates) candidateTests.delete(c);
      drawEdCands();
    });
    clk($('me_test_all'), () => testAllEdCandidates());
  }

  function openModelEditDialog(mName, creating = false) {
    const m = creating ? { enabled: true, kind: 'route', origin: isHubMode() ? 'vault' : 'local', candidates: [] } : state.config?.agent_models?.[mName];
    if (!m) return;
    resetPickerState(edAdd);
    edAdd.keyLabels.clear();
        edAdd.defaultedFor = '';
    // 草稿是深拷贝：取消 / 放弃不碰 state.config，保存时才整体落回去。
    const clone = JSON.parse(JSON.stringify(m));
    clone.candidates = Array.isArray(clone.candidates) ? clone.candidates : [];
    // 旧路由第一次保存时记下类型，此后不再按来源推断。
    if (!clone.kind && isRouteModel(clone, mName)) clone.kind = 'route';
    const sourceGroups = modelSourceGroups(clone.candidates, mName);
    edDlg = { orig: mName, draft: clone, limits: {}, snapshot: '', startedWithOptions: Boolean(clone.routing_options), creating,
      singleSource: sourceGroups.length === 1 ? sourceGroups[0] : null,
      mergeSourceStamp: creating ? null : mergeSourceStamp(m) };
    $('modelEditDialog').inert = false;
    resetTestOut('me_test_out');
    buildEditForm();
    edDlg.snapshot = routeEditorSnapshot(mName, edDlg.draft);
    drawEdHeader();
    openDialog('modelEditDialog', { focus: 'ed_m_name' });
    if (!creating) loadLastCalls(edDlg);
  }

  // 普通模型加 Key：复用已绑定的供应商和上游模型，不拉取模型、不转换成路由。
  function edOrdinarySource() {
    if (edDlg.creating || isRouteModel(edDlg.draft, edDlg.orig)) return null;
    const sources = modelSourceGroups(edDlg.draft.candidates, edDlg.orig);
    return sources.length <= 1 ? sources[0] || edDlg.singleSource || null : null;
  }

  function newEdKeyCandidates(source, labels) {
    if (!source) return [];
    const model = edUpstreamOf(source);
    const used = new Set(edDlg.draft.candidates.filter((candidate) =>
      candidate.provider === source.provider && edUpstreamOf(candidate) === model).map((candidate) => candidate.key_label));
    return sourceKeyOptions(source.provider).filter(({ value }) => labels.has(value) && !used.has(value))
      .map(({ value }) => ({ provider: source.provider, target_model: model, key_label: value,
        enabled: true, weight: 1, max_concurrency: 0 }));
  }

  function openEdAddKeyPanel() {
    const source = edOrdinarySource();
    if (!source) return;
    closeEdAddSourcePanel();
    const box = $('me_add_box');
    toggle(box, true);
    box.innerHTML = `
      <div class="gcard gcard--padded">
        <div class="fields" id="me_key_choices" role="group" aria-label="可添加的 Key"></div>
        <div class="fields mt-3">
          <button class="btn btn--ghost" id="me_key_cancel" type="button">取消</button>
          <button class="btn btn--primary" id="me_key_confirm" type="button" disabled>添加</button>
        </div>
      </div>`;
    const pending = { picked: new Set() };
    edDlg.keyDraft = pending;
    const confirm = $('me_key_confirm');
    const sync = () => {
      confirm.disabled = pending.picked.size === 0;
      confirm.textContent = pending.picked.size ? `添加 ${pending.picked.size} 把 Key` : '添加';
      syncRouteSave();
    };
    const draw = () => {
      const all = new Set(sourceKeyOptions(source.provider).map(({ value }) => value));
      const options = newEdKeyCandidates(source, all).map(({ key_label: key }) => ({ value: key, label: key }));
      // 默认选第一把；之后的重画保留操作者的选择。
      if (options.length && !pending.drawn) pending.picked.add(options[0].value);
      pending.drawn = true;
      const slot = $('me_key_choices');
      slot._pillSelect = null;
      drawKeySlot(slot, {
        options,
        values: pending.picked,
        hint: options.length ? '' : '没有可添加的 Key；请在供应商页添加或启用 Key。',
        onChange(values) {
          pending.picked = new Set(values);
          sync();
        },
      });
      sync();
    };
    clk($('me_key_cancel'), () => { closeEdAddSourcePanel(); $('me_add_key').focus(); });
    clk(confirm, () => {
      const current = edOrdinarySource();
      if (!current || current.provider !== source.provider || edUpstreamOf(current) !== edUpstreamOf(source)) {
        closeEdAddSourcePanel();
        return toast('模型来源已变化，请重新打开 Key 选择', 'warn');
      }
      const fresh = newEdKeyCandidates(source, pending.picked);
      if (!fresh.length || fresh.length !== pending.picked.size) {
        pending.picked.clear();
        draw();
        return toast('可用 Key 已变化，请重新选择', 'warn');
      }
      edDlg.draft.candidates.push(...fresh);
      closeEdAddSourcePanel();
      drawEdHeader();
      drawEdCands();
      $('me_add_key').focus();
    });
    draw();
    ($('me_key_choices').querySelector('button') || $('me_key_cancel')).focus();
  }

  // ----「添加来源」内嵌面板（复用添加模型的来源与模型控件）----

  // Key 是否已添加取决于选中的模型，不按供应商全局禁用。
  function routeKeyPlan(provId, models, labels, candidates, routeName) {
    const provider = state.config?.providers?.[provId];
    if (!provider || provider.enabled === false) return { options: [], fresh: [] };
    const targets = [...new Set([...models].map((m) => String(m).trim()).filter(Boolean))];
    const used = new Set(candidates.map((c) => candKeyOf(c, routeName)));
    const fresh = [];
    const options = sourceKeyOptions(provId).map((option) => {
      let existing = 0;
      for (const model of targets) {
        const candidate = {
          provider: provId, target_model: model, key_label: option.value,
          enabled: true, weight: 1, max_concurrency: 0,
        };
        if (used.has(candKeyOf(candidate, routeName))) existing++;
        else if (labels.has(option.value)) fresh.push(candidate);
      }
      return {
        ...option,
        disabled: existing === targets.length,
        meta: existing ? (existing === targets.length ? '已添加' : existing + ' 个模型已添加') : '',
      };
    });
    return { options, fresh };
  }

  function edRouteKeyPlan() {
    return routeKeyPlan(edAdd.provId, edAdd.pickedModels, edAdd.keyLabels, edDlg.draft.candidates, edDlg.orig);
  }

  function drawEdAddKeys() {
    const slot = $('me_ac_key_slot');
    if (!slot) return;
    const { options } = edRouteKeyPlan();
    const allowed = new Set(options.filter((option) => !option.disabled).map((option) => option.value));
    edAdd.keyLabels = new Set([...edAdd.keyLabels].filter((key) => allowed.has(key)));
    // 选好供应商和模型后默认第一把可用的 Key；操作者清空后不再代选。
    const choice = JSON.stringify([edAdd.provId, [...edAdd.pickedModels].sort()]);
    if (!edAdd.keyLabels.size && edAdd.defaultedFor !== choice && edAdd.pickedModels.size && allowed.size) {
      edAdd.keyLabels.add([...allowed][0]);
      edAdd.defaultedFor = choice;
    }
    drawKeySlot(slot, {
      options,
      values: edAdd.keyLabels,
      hint: !edAdd.provId ? '请先选择供应商' : !edAdd.pickedModels.size ? '请先勾选上游模型' : options.length ? '' : '没有启用的 Key',
      onChange(values) {
        edAdd.keyLabels = new Set(values);
        clearPickerTests(edAdd);
        resetTestOut('me_ac_test_out');
        drawPickerModels('me_ac', edAdd, edPickerHooks());
        syncEdAddButton();
      },
    });
    syncEdAddButton();
  }

  function syncEdAddButton() {
    const button = $('me_ac_ok');
    if (!button) return;
    const count = edRouteKeyPlan().fresh.length;
    button.disabled = count === 0;
    button.textContent = count ? '添加 ' + count + ' 个来源' : '添加来源';
    syncRouteSave();
  }

  function drawEdAddModels() {
    drawPickerModels('me_ac', edAdd, edPickerHooks());
    drawEdAddKeys();
  }

  function onEdAddProvChange(nextId) {
    return changePickerProv(edAdd, nextId, {
      provSlotId: 'me_ac_prov_slot',
      prefix: 'me_ac',
      draw: drawEdAddModels,
      afterChange: () => {
        $('me_ac_manual_text').value = '';
        resetTestOut('me_ac_test_out');
        edAdd.keyLabels.clear();
        edAdd.defaultedFor = '';
      },
    });
  }

  function buildEdAddSourcePanel() {
    const boxEl = $('me_add_box');
    if (!boxEl) return;
    boxEl.innerHTML = `
      <div class="gcard gcard--padded">
        <div class="form-2col">
          <div class="dlg-secline">来源</div>
          <label>供应商</label>
          <div id="me_ac_prov_slot"></div>
          ${pickerTpl('me_ac')}
          <label>Key</label><div id="me_ac_key_slot"></div>
        </div>
        <div class="m-test-out" id="me_ac_test_out" hidden></div>
        <div class="fields mt-3">
          <button class="btn btn--ghost" id="me_ac_cancel" type="button">取消</button>
          <button class="btn btn--primary" id="me_ac_ok" type="button">添加来源</button>
        </div>
      </div>
    `;
    mountUsableProviderPill($('me_ac_prov_slot'), 'me_ac_prov', '', (val) => onEdAddProvChange(String(val || '')));
    wirePicker('me_ac', edAdd, edPickerHooks());
    clk($('me_ac_cancel'), closeEdAddSourcePanel);
    clk($('me_ac_ok'), confirmEdAddSource);
    drawEdAddModels();
  }

  function openEdAddSourcePanel() {
    closeEdAddSourcePanel();
    const boxEl = $('me_add_box');
    if (boxEl) {
      boxEl.hidden = false;
      boxEl.classList.remove('hidden');
    }
    buildEdAddSourcePanel();
    $('me_ac_prov_slot')?.querySelector('button')?.focus();
  }

  function closeEdAddSourcePanel() {
    closeAllPillSelects();
    resetPickerState(edAdd);
    edAdd.keyLabels.clear();
        edAdd.defaultedFor = '';
    delete edDlg.keyDraft;
    const boxEl = $('me_add_box');
    if (boxEl) {
      boxEl.hidden = true;
      boxEl.classList.add('hidden');
      boxEl.innerHTML = '';
      syncRouteSave();
    }
  }

  function confirmEdAddSource() {
    if (!edAdd.provId) return toast('请选择供应商', 'warn');
    if (!state.config?.providers?.[edAdd.provId]) return toast('供应商不存在，请先在供应商页创建', 'warn');
    const { fresh } = edRouteKeyPlan();
    if (!fresh.length) {
      drawEdAddKeys();
      return toast('没有可添加的来源，请重新选择 Key', 'warn');
    }
    edDlg.draft.candidates.push(...fresh);
    closeEdAddSourcePanel();
    drawEdHeader();
    drawEdCands();
  }

  function replacementRouteKeyOptions(candidate) {
    const { options } = routeKeyPlan(candidate.provider, [edUpstreamOf(candidate)], new Set(),
      edDlg.draft.candidates.filter((other) => other !== candidate), edDlg.orig);
    const current = candidate.key_label;
    return sourceKeyOptions(candidate.provider, current).map((option) => {
      if (option.value === current) return { ...option, disabled: true, meta: '当前 Key' };
      return options.find((existing) => existing.value === option.value) || { ...option, disabled: true };
    });
  }

  function openEdReplaceKey(candidate) {
    if (edAdd.pickedModels.size || edAdd.keyLabels.size || $('me_ac_manual_text')?.value.trim()) {
      return toast('请先完成或取消正在添加的来源', 'warn');
    }
    closeEdAddSourcePanel();
    const box = $('me_add_box');
    toggle(box, true);
    box.innerHTML = '<div class="gcard gcard--padded"><div class="clip-text" id="me_replace_title"></div>'
      + '<div class="fields mt-2" id="me_replace_slot"></div>'
      + '<div class="fields mt-3"><button class="btn btn--ghost" type="button" id="me_replace_cancel">取消</button>'
      + '<button class="btn btn--primary" type="button" id="me_replace_ok" disabled>更换 Key</button></div></div>';
    const title = $('me_replace_title');
    title.title = title.textContent = '更换 Key：' + providerNameOf(candidate.provider) + ' / ' + edUpstreamOf(candidate);
    const cancel = $('me_replace_cancel');
    const confirm = $('me_replace_ok');
    const options = replacementRouteKeyOptions(candidate);
    const picker = keyPickSelect(options, '', (value) => { confirm.disabled = !value; },
      { multiple: false, placeholder: '选择新的 Key' });
    $('me_replace_slot').appendChild(picker.el);
    function closeAndFocus() {
      closeEdAddSourcePanel();
      const i = edDlg.draft.candidates.indexOf(candidate);
      if (i >= 0) $('me_cand_actions_' + i)?.querySelector('.menu-btn')?.focus();
    }
    clk(cancel, closeAndFocus);
    clk(confirm, () => {
      const value = picker.getValue();
      if (!edDlg.draft.candidates.includes(candidate) ||
          !replacementRouteKeyOptions(candidate).some((option) => option.value === value && !option.disabled)) {
        return toast('可用 Key 已变化，请重新选择', 'warn');
      }
      candidate.key_label = value;
      candidateTests.delete(candidate);
      drawEdHeader();
      drawEdCands();
      closeAndFocus();
    });
    (picker.btn.disabled ? cancel : picker.btn).focus();
  }

  // 改上游模型 ID：只换 ID，顺序、Key、启停和思考档位保持。普通模型的多把 Key 共用一个
  // 上游，一起改。对外模型名不变（弹框里已固定着原名）。
  function openEdUpstream(candidate, trigger) {
    if (edAdd.pickedModels.size || edAdd.keyLabels.size || $('me_ac_manual_text')?.value.trim()) {
      return toast('请先完成或取消正在添加的来源', 'warn');
    }
    closeEdAddSourcePanel();
    const box = $('me_add_box');
    toggle(box, true);
    box.innerHTML = '<div class="gcard gcard--padded"><div class="clip-text" id="me_up_title"></div>'
      + '<div class="fields mt-2"><input class="input input--code" id="me_up_value" aria-label="上游模型 ID" list="me_up_list" autocomplete="off" spellcheck="false">'
      + '<datalist id="me_up_list"></datalist></div>'
      + '<div class="text-xs text-muted mt-2">发给上游的模型 ID，可以手动填写。对外模型名不变。</div>'
      + '<div class="fields mt-3"><button class="btn btn--ghost" type="button" id="me_up_cancel">取消</button>'
      + '<button class="btn btn--primary" type="button" id="me_up_ok">确定</button></div></div>';
    const ordinary = Boolean(edOrdinarySource());
    const from = edUpstreamOf(candidate);
    const title = $('me_up_title');
    title.title = title.textContent = '改上游模型：' + providerNameOf(candidate.provider)
      + (ordinary ? '' : ' / ' + (candidate.key_label || '未绑定'));
    const input = $('me_up_value');
    input.value = from;
    for (const model of state.probedModelsByProvider?.[candidate.provider] || []) {
      const option = ce('option');
      option.value = String(model);
      $('me_up_list').appendChild(option);
    }
    function closeAndFocus() {
      closeEdAddSourcePanel();
      trigger?.focus?.();
    }
    clk($('me_up_cancel'), closeAndFocus);
    clk($('me_up_ok'), () => {
      const to = input.value.trim();
      if (!to) return toast('请填写上游模型 ID', 'warn');
      if (to === from) return closeAndFocus();
      const draft = edDlg.draft;
      if (!draft.candidates.includes(candidate)) return closeAndFocus();
      const changing = ordinary
        ? draft.candidates.filter((c) => c.provider === candidate.provider && edUpstreamOf(c) === from)
        : [candidate];
      const taken = new Set(draft.candidates.filter((c) => !changing.includes(c))
        .map((c) => candKeyOf(c, edDlg.orig || '')));
      if (changing.some((c) => taken.has(candKeyOf({ ...c, target_model: to }, edDlg.orig || '')))) {
        return toast('这个上游模型和 Key 的来源已经存在', 'warn');
      }
      for (const c of changing) {
        c.target_model = to;
        candidateTests.delete(c);
      }
      if (ordinary && edDlg.singleSource) edDlg.singleSource = changing[0];
      closeEdAddSourcePanel();
      drawEdHeader();
      drawEdCands();
      syncRouteSave();
    });
    input.focus();
    input.select();
  }

  function openEdConcurrency(candidate) {
    if (edAdd.pickedModels.size || edAdd.keyLabels.size || $('me_ac_manual_text')?.value.trim()) {
      return toast('请先完成或取消正在添加的来源', 'warn');
    }
    closeEdAddSourcePanel();
    const box = $('me_add_box');
    toggle(box, true);
    box.innerHTML = '<div class="gcard gcard--padded"><div class="clip-text" id="me_conc_title"></div>'
      + '<div class="fields mt-2"><input class="input input--short" id="me_conc_value" type="number" min="1" max="1000" step="1" placeholder="不限" aria-label="单 Key 并发">'
      + '<span class="text-xs text-muted">单 Key 同时请求数上限。用到这个模型的高并发路由共用。</span></div>'
      + '<div class="fields mt-3"><button class="btn btn--ghost" type="button" id="me_conc_cancel">取消</button>'
      + '<button class="btn btn--primary" type="button" id="me_conc_ok">确定</button></div></div>';
    const title = $('me_conc_title');
    title.title = title.textContent = '设置并发：' + providerNameOf(candidate.provider) + ' / ' + edUpstreamOf(candidate);
    const input = $('me_conc_value');
    input.value = modelConcurrency(candidate) || '';
    function closeAndFocus() {
      closeEdAddSourcePanel();
      const i = edDlg.draft.candidates.indexOf(candidate);
      if (i >= 0) $('me_cand_actions_' + i)?.querySelector('.menu-btn')?.focus();
    }
    clk($('me_conc_cancel'), closeAndFocus);
    clk($('me_conc_ok'), () => {
      if (!input.checkValidity()) return input.reportValidity();
      setModelConcurrency(candidate, Number(input.value) || 0);
      drawEdCands();
      syncRouteSave();
      closeAndFocus();
    });
    input.focus();
  }

  // ---- 编辑弹框的保存 / 删除 ----

  function mergeSourceStamp(route) {
    return route && routeEditorSnapshot('', { ...route, _keySel: undefined, candidates: route.candidates || [] });
  }

  // Keep both routes live until the server confirms this transaction. A generic
  // conflict retry would overwrite the other editor's entire destination route.
  async function mergeEditedModel(editor, name) {
    const host = window.HOST;
    const session = host.sessionRevision;
    const current = () => session === host.sessionRevision && edDlg === editor;
    const orig = editor.orig;
    editor.mergeTarget = name;
    const base = state.config;
    if (!base?.agent_models || !Object.hasOwn(base.agent_models, name) || !Object.hasOwn(base.agent_models, orig) ||
        mergeSourceStamp(base.agent_models[orig]) !== editor.mergeSourceStamp) {
      return toast('源模型已变更或目标已移除；没有保存。请重新打开模型，核对来源后再合并。', 'warn');
    }
    const next = applyModelLimits(structuredClone(base), editor.limits);
    for (const model of Object.values(next.agent_models)) if (model) delete model._keySel;
    const group = next.agent_models[name];
    const candidates = group.candidates ||= [];
    const seen = new Set(candidates.map(c => candKeyOf(c, name)));
    const addition = structuredClone(editor.draft.candidates);
    normCands(addition);
    const expected = [];
    for (const c of addition) {
      // Unspecified upstream ID means the source route's old public name.
      if (!String(c.target_model || '').trim()) c.target_model = orig;
      const key = candKeyOf(c, name);
      if (!seen.has(key)) {
        seen.add(key);
        expected.push(key);
        candidates.push(c);
      }
    }
    if (!expected.length) return toast(`${name} 已包含这些来源，没有新增`, 'warn');
    delete next.agent_models[orig];
    if (next.kb_models) delete next.kb_models[orig];
    const snapshot = (cfg, min) => cfg && cfg.ok !== false && cfg.agent_models && cfg.providers &&
      Number.isFinite(cfg._version) && cfg._version >= min;
    const dialog = $('modelEditDialog');
    editor.saving = true;
    dialog.inert = true;
    syncRouteSave();
    try {
      const res = await host.saveConfig(next);
      if (!current()) return;
      const data = res?.data;
      if (isSaveConflict(res, data)) {
        const fresh = await host.getConfig().catch(() => null);
        if (!current()) return;
        if (snapshot(fresh, Number(state.config?._version || 0))) displayConfig(fresh);
        toast('配置已被改动，未合并。请核对最新配置后重试。', 'warn');
        return;
      }
      if (res?.status !== 200 || !data || data.ok === false) {
        const error = data?.error;
        toast(scrubUiText(typeof error === 'string' ? error : error?.message || '模型没有合并，请重试'), 'err');
        return;
      }
      const minimum = Math.max(Number(base._version || 0) + 1, Number(data._version || 0));
      let saved = data.config || data;
      if (!snapshot(saved, minimum)) saved = await host.getConfig().catch(() => null);
      if (!current()) return;
      if (!snapshot(saved, minimum)) {
        toast('服务器已接收保存，但未确认合并结果。请刷新核对。', 'warn');
        return;
      }
      if (saved._version < Number(state.config?._version || 0)) saved = state.config;
      else displayConfig(saved, { saved: true });
      const confirmed = saved.agent_models?.[name]?.candidates || [];
      const keys = new Set(confirmed.map(c => candKeyOf(c, name)));
      if (Object.hasOwn(saved.agent_models, orig) || !expected.every(key => keys.has(key))) {
        toast('当前配置与本次合并结果不同，请核对。', 'warn');
        return;
      }
      stopEdTests();
      clearPickerTests(edAdd);
      closeDialog('modelEditDialog');
      flashModelRow(name);
      toast(`已并入 ${name}（现有 ${confirmed.length} 个来源）`, 'ok');
    } catch (e) {
      if (current()) toast(scrubUiText(e?.message || '未能确认合并结果，请刷新核对'), 'err');
    } finally {
      editor.saving = false;
      if (edDlg === editor) {
        dialog.inert = false;
        syncRouteSave();
      }
    }
  }

  async function saveEditModel() {
    const draft = edDlg.draft;
    const orig = edDlg.orig;
    if (!draft || edDlg.saving || edDlg.keyDraft?.picked.size || edAdd.keyLabels.size) return;
    const typedName = String($('ed_m_name')?.value ?? '').trim();
    const fallbackName = String(draft.candidates[0]?.target_model || '').trim();
    const finalName = typedName || fallbackName;
    if (!finalName) return toast('请填写对外模型名，或先添加一个来源', 'warn');
    if (draft.candidates.length === 0) return toast(edOrdinarySource() ? '请至少绑定一把 Key' : '请至少添加一个来源', 'warn');
    if (draft.candidates.some((source) => !source.key_label)) return toast('请为每个来源选择一把 Key', 'warn');
    const invalid = [$('ed_route_timeout'), $('ed_route_total')].find((input) => input && !input.checkValidity());
    if (!edOrdinarySource() && invalid) {
      invalid.reportValidity();
      return;
    }
    if (edDlg.creating) {
      syncRouteSave();
      if ($('btnSaveEditModel').disabled) return;
      if (typedName === '__proto__') return toast('请换一个对外模型名', 'warn');
      if (routeNameTaken(typedName)) return toast('已存在同名模型或路由，请换个名称', 'warn');
      normCands(draft.candidates);
      const current = state.config;
      const next = applyModelLimits({ ...current, agent_models: { ...current?.agent_models, [typedName]: draft } }, edDlg.limits);
      state.config = next;
      edDlg.saving = true;
      syncRouteSave();
      const ok = await persistConfig('已创建路由');
      edDlg.saving = false;
      syncRouteSave();
      if (ok) {
        stopEdTests();
        clearPickerTests(edAdd);
        closeDialog('modelEditDialog');
        flashModelRow(typedName);
      } else if (state.config === next) state.config = current;
      return;
    }

    if (finalName !== orig && (Object.hasOwn(state.config?.agent_models || {}, finalName) || edDlg.mergeTarget === finalName)) {
      return mergeEditedModel(edDlg, finalName);
    }
    state.config = state.config || { providers: {}, agent_models: {} };
    state.config.agent_models = state.config.agent_models || {};
    state.config = applyModelLimits(state.config, edDlg.limits);
    draft.enabled = draft.enabled !== false;
    normCands(draft.candidates);

    if (finalName !== orig) {
      // 上游模型为空的来源，调度器拿路由名当上游模型；改名只改「客户端叫它
      // 什么」，先把旧名字钉进这些来源。
      for (const c of draft.candidates) {
        if (!String(c.target_model || '').trim()) c.target_model = orig;
      }
      delete state.config.agent_models[orig];
    }
    state.config.agent_models[finalName] = draft;
    if (state.config.kb_models) {
      delete state.config.kb_models[orig];
      delete state.config.kb_models[finalName];
    }
    edDlg.saving = true;
    const ok = await persistConfig('模型配置保存成功', {
      scope: 'agent_models',
      key: finalName,
      value: draft,
      removeKey: finalName !== orig ? orig : null,
      limits: edDlg.limits,
    });
    edDlg.saving = false;
    if (ok) {
      stopEdTests();
      clearPickerTests(edAdd);
      closeDialog('modelEditDialog');
      flashModelRow(finalName);
    } else {
      // 没存上（冲突等）：回读服务端配置，弹框留着让操作者重试。
      await loadData();
    }
  }

  async function deleteEditModel() {
    if (edDlg.saving) return;
    const orig = edDlg.orig;
    if (!orig) return;
    const noun = isRouteModel(state.config.agent_models?.[orig], orig) ? '路由' : '模型';
    const ok = await confirmDialog({
      title: `删除${noun}`,
      message: `确定删除${noun} ${orig} 吗？它的所有来源都会一起删除。`,
      confirmText: '删除',
    });
    if (!ok) return;
    delete state.config.agent_models[orig];
    // 同名旧 KB 通道必须一起走：留着它会在下一次配置往返时复活幽灵路由。
    if (state.config.kb_models) delete state.config.kb_models[orig];
    const saved = await persistConfig(`${noun}已删除`);
    if (saved) {
      stopEdTests();
      clearPickerTests(edAdd);
      closeDialog('modelEditDialog');
      renderModelsList();
    } else {
      // 没删成 → 回读服务端配置（路由还在），弹框留在原地。
      await loadData();
    }
  }

  // ============ 页面接线 ============

  let hubRouteBusy = false;
  let hubRouteLoad = 0;
  let pickedHubRoute = '';
  let hubRouteBlocked = false;
  let hubRouteSkipped = 0;

  function routeNameTaken(name) {
    return Object.hasOwn(state.config?.agent_models || {}, name) || Boolean(state.config?.kb_models?.[name]?.length);
  }

  function syncHubRouteSave(message = '') {
    const input = $('hubRouteName');
    const name = input.value.trim();
    const conflict = name && routeNameTaken(name);
    input.disabled = hubRouteBusy;
    input.setAttribute('aria-invalid', String(Boolean(conflict)));
    const picker = $('hubRoutePicker').querySelector('button.pillsel');
    if (picker) picker.disabled = hubRouteBusy;
    $('hubRouteMessage').textContent = message || (conflict ? '本地已有同名配置，请换个名称。'
      : hubRouteBlocked ? '没有可导入的来源。' : hubRouteSkipped ? `${hubRouteSkipped} 个来源不可用，导入时跳过。` : '');
    $('btnSaveHubRoute').disabled = Boolean(hubRouteBusy || !pickedHubRoute || !name || conflict || hubRouteBlocked);
  }

  async function openHubRouteDialog() {
    const request = ++hubRouteLoad;
    pickedHubRoute = '';
    hubRouteBlocked = false;
    hubRouteSkipped = 0;
    $('hubRouteName').value = '';
    $('hubRoutePicker').replaceChildren();
    $('hubRoutePreview').replaceChildren();
    toggle('hubRouteFields', false);
    syncHubRouteSave('正在读取 Hub 路由模板…');
    openDialog('hubRouteDialog', { focus: 'btnCloseHubRoute' });
    const manifest = await loadVaultManifest({ force: true });
    if (request !== hubRouteLoad || $('hubRouteDialog').hidden) return;
    if (!manifest) return syncHubRouteSave('无法读取 Hub。请检查设置中的中枢连接。');
    const templates = Object.entries(manifest.agent_models || {});
    if (!templates.length) return syncHubRouteSave('Hub 暂无可导入的模板。');
    const eligible = templates.filter(([, route]) => route?.candidates?.length &&
      route.candidates.every((source) => manifest.providers[source?.provider]?.enabled === true));
    if (!eligible.length) return syncHubRouteSave('Hub 暂未提供可用的供应商状态，请检查 Hub 版本。');
    const routes = new Map(eligible);
    const picker = makePillSelect({
      ariaLabel: 'Hub 模板', placeholder: '选择模型或路由', searchable: true, searchPlaceholder: '搜索模板',
      options: [...routes.keys()].sort().map((value) => ({ value, label: value })),
      onChange(name) {
        pickedHubRoute = name;
        $('hubRouteName').value = name;
        const route = routes.get(name);
        const preview = $('hubRoutePreview');
        const sources = ce('div');
        sources.className = 'gcard';
        hubRouteSkipped = 0;
        for (const source of route.candidates) {
          const hubProvider = manifest.providers[source.provider];
          const local = state.config?.providers?.[source.provider];
          const key = local?.api_keys?.find((item) => item?.label === source.key_label);
          let problem = '';
          if (source.enabled === false || !source.key_label || !hubProvider.keys?.includes(source.key_label)) {
            problem = 'Hub 来源或 Key 已不可用';
          } else if (!/^[A-Za-z0-9](?:[A-Za-z0-9._ -]{0,62}[A-Za-z0-9._-])?$/.test(source.provider)) {
            problem = `供应商 ID「${source.provider}」含有节点不支持的字符`;
          } else if (local && local.origin !== 'vault') {
            problem = '与本地供应商冲突';
          } else if (local?.enabled === false) {
            problem = '本机供应商已停用';
          } else if (key?.enabled === false) {
            problem = '本机 Key 已停用';
          }
          const status = problem || (!local ? '导入时拉取供应商及此 Key'
            : !key?.key ? '导入时从 Hub 补拉此 Key' : '本机已可用');
          if (problem) hubRouteSkipped += 1;
          sources.append(listRow({
            title: eh(source.target_model || name),
            sub: eh([hubProvider.name || source.provider, source.key_label].join(' · ')),
            note: eh(status),
          }));
        }
        const caption = ce('p');
        caption.className = 'text-xs text-muted';
        const count = modelSourceGroups(route.candidates, name).length;
        caption.textContent = `${isRouteModel(route, name) ? '路由' : '普通模型'} · ${modelSourceSummary(route.candidates, name)} · ${strategyLabel(route.routing_strategy) || '跟随 Full 默认策略'}`;
        preview.replaceChildren(caption, sources);
        hubRouteBlocked = hubRouteSkipped === route.candidates.length;
        syncHubRouteSave();
        if (routeNameTaken(name)) { $('hubRouteName').focus(); $('hubRouteName').select(); }
      },
    });
    $('hubRoutePicker').replaceChildren(picker.el);
    toggle('hubRouteFields', true);
    syncHubRouteSave();
  }

  async function saveHubRoute() {
    if ($('btnSaveHubRoute').disabled) return;
    hubRouteBusy = true;
    syncHubRouteSave('正在导入路由并检查来源…');
    let message = '';
    try {
      const result = await window.HOST.importVaultRoute(pickedHubRoute, $('hubRouteName').value.trim());
      if (result?.ok) {
        closeDialog('hubRouteDialog');
        await loadData();
        const skipped = result.skipped?.length || 0;
        toast(skipped ? `已导入路由，跳过 ${skipped} 个不可用来源` : '已从 Hub 导入路由', skipped ? 'warn' : 'ok');
        flashModelRow(result.name);
      } else {
        const provider = state.vaultManifest?.providers?.[result?.provider]?.name || result?.provider;
        message = ({
          route_exists: '本地已有同名配置，请换个名称。',
          version_conflict: '本地配置刚刚更新，请重试。',
          template_unavailable: '模板已不可用，请关闭后重新读取。',
          source_unavailable: `来源不可用：${[result?.provider, result?.key_label].filter(Boolean).join(' / ')}`,
          hub_not_configured: '请先配置中枢连接。',
          hub_manifest_failed: '读取 Hub 模板失败，请检查中枢连接。',
          hub_provider_failed: `拉取「${provider || 'Hub 供应商'}」配置或 Key 失败。`,
          save_failed: '本机保存失败，请重试。',
        })[result?.error] || '导入失败，请检查 Hub 连接后重试。';
        toast(message, 'err');
        if (result?.error === 'route_exists' || result?.error === 'version_conflict') await loadData();
      }
    } catch (_) {
      message = '导入失败，请检查 Hub 连接后重试。';
      toast(message, 'err');
    } finally {
      hubRouteBusy = false;
      syncHubRouteSave(message);
    }
  }

  function setupModelsPage() {
    clk($('btnNewRoute'), () => openModelEditDialog('', true));
    if (!isHubMode()) {
      toggle('btnImportHubRoute', true);
      clk($('btnImportHubRoute'), openHubRouteDialog);
      const closeImport = () => { if (!hubRouteBusy) closeDialog('hubRouteDialog'); };
      registerDialog('hubRouteDialog', closeImport);
      clk($('btnCloseHubRoute'), closeImport);
      clk($('btnCancelHubRoute'), closeImport);
      clk($('btnSaveHubRoute'), saveHubRoute);
      $('hubRouteName').addEventListener('input', () => syncHubRouteSave());
    }
    // 有副作用的弹框统一注册关闭动作：Esc / 遮罩 / ✕ 都走同一入口，
    // 有改动先确认。
    registerDialog('addModelDialog', () => requestCloseAddDialog());
    registerDialog('modelEditDialog', () => requestCloseEditDialog());
    clk($('btnCloseAddModel'), () => requestCloseAddDialog());
    clk($('btnCancelAddModel'), () => requestCloseAddDialog());
    clk($('btnSaveAddModel'), () => saveAddModel());
    // Hub 不做 Key/模型探测：中枢的边缘端点已删除，这里连按钮都不要出现。
    if ($('am_test')) $('am_test').hidden = isHubMode();
    clk($('am_test'), () => testAddModel());
    clk($('btnCloseEditModel'), () => requestCloseEditDialog());
    clk($('btnCancelEditModel'), () => requestCloseEditDialog());
    clk($('btnSaveEditModel'), () => saveEditModel());
    clk($('btnDelModel'), () => deleteEditModel());

    clk($('btnAddModel'), () => openAddModelDialog());

  }

  window.addEventListener('DOMContentLoaded', setupModelsPage);

  function templateRouteMissingKeyLabels(mName, tpl, localProviders) {
    const cands = Array.isArray(tpl?.candidates) ? tpl.candidates : [];
    const missing = new Set();
    for (const c of cands) {
      const lbl = String(c?.key_label || '').trim();
      if (!lbl) continue;
      const keys = localProviders[c?.provider]?.api_keys || [];
      const hasKey = keys.some((k) => k && (k.label === lbl || k.id === lbl));
      if (!hasKey) missing.add(`${c.provider}:${lbl}`);
    }
    return [...missing];
  }
