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

  // 「任一 Key」的来源取该供应商里最好的一把：有可用取最快可用，
  // 否则第一个非冷却的，再退到第一把。
  function pickBestKeyFor(pId, prov) {
    const keys = (prov?.api_keys || []).filter((k) => k && k.enabled !== false);
    if (keys.length === 0) return null;
    const usable = keys.filter((k) => candCooldownSec(pId, k.label || k.id || '') === 0 && keyHealthFlag(k) !== false);
    const pool = usable.length ? usable : keys.filter((k) => candCooldownSec(pId, k.label || k.id || '') === 0);
    const src = pool.length ? pool : keys;
    return src.reduce((bestK, k) => {
      if (!bestK) return k;
      const a = (keyHealthFlag(k) === true ? Number(k.last_test.latency_ms) : Infinity);
      const b = (keyHealthFlag(bestK) === true ? Number(bestK.last_test.latency_ms) : Infinity);
      return a < b ? k : bestK;
    }, null);
  }

  // 单个候选现在能不能真正跑起来：供应商在、Key 在且启用、不在冷却、
  // 没有失败的测试结论（未测也算可用——只是还没证据）。
  function candUsable(c) {
    const pId = String(c.provider || '');
    const prov = state.config?.providers?.[pId];
    if (!prov || prov.enabled === false || c.enabled === false) return false;
    const keyLabel = String(c.key_label || '');
    const keys = (prov.api_keys || []).filter((k) => k && k.enabled !== false);
    const k = keyLabel ? keys.find((x) => (x.label || x.id) === keyLabel) || null : pickBestKeyFor(pId, prov);
    if (!k) return false;
    if (candCooldownSec(pId, k.label || k.id || '') > 0) return false;
    return keyHealthFlag(k) !== false;
  }

  // 列表行 / 弹框头的状态词：无来源 / 停用 / 可用 / 部分可用 / 不可用。
  function routeStatusOf(m) {
    const cands = (m?.candidates || []).filter(Boolean);
    if (cands.length === 0) return { dot: 'off', word: '无来源' };
    if (m.enabled === false) return { dot: 'off', word: '停用' };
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

  const MODEL_ROUTE_PURPOSES = [
    { value: 'ordered', label: '会话', detail: '同一模型可按顺序、轮流或速度使用多个来源' },
    { value: 'batch', label: '高并发', detail: '不同上游模型轮流接单，适合 OCR 等批量请求' },
  ];

  function routePurpose(strategy) {
    if (['ordered', 'sticky_failover', 'round_robin', 'fast'].includes(strategy)) return 'ordered';
    if (['batch', 'least_busy'].includes(strategy)) return 'batch';
    return '';
  }

  function hasDispatchChoice(route) {
    if (edDlg.creating && route === edDlg.draft) return true;
    const candidates = route.candidates || [];
    if (candidates.length > 1) return true;
    const source = candidates[0];
    if (!source || source.key_label) return false;
    const keys = state.config?.providers?.[source.provider]?.api_keys || [];
    return keys.filter((key) => key && key.enabled !== false).length > 1;
  }

  // 状态格统一画法：.dot + 一个词（列表、候选表、弹框头共用）。
  function dotWord(dot, word, title) {
    return `<span class="fields"${title ? ` title="${eh(title)}"` : ''}><span class="dot dot--${dot}"></span><span class="text-xs text-muted">${eh(word)}</span></span>`;
  }

  // 推理结果只属于编辑器里测试的供应商、上游模型和 Key 绑定。
  const candidateTests = new WeakMap();

  function candStatusHtml(c) {
    if (c.enabled === false) return dotWord('off', '已停用');
    const test = candidateTests.get(c);
    const keyLabel = String(c.key_label || '');
    if (test && test.provider === c.provider && test.keyLabel === keyLabel && test.model === edUpstreamOf(c)) {
      const res = test.res;
      if (res.valid) return dotWord('ok', `通过 · ${res.latency_ms}ms`, String(res.reply_text || '').trim() || '上游返回成功');
      return dotWord('err', `失败${res.status ? ` · ${res.status}` : ''}`, res.error || res.reason || '上游无响应');
    }
    const pId = String(c.provider || '');
    const prov = state.config?.providers?.[pId];
    if (!prov) return '<span class="text-xs text-muted">供应商不存在</span>';
    const keys = (prov.api_keys || []).filter((k) => k && (k.label || k.id));
    const k = keyLabel ? keys.find((x) => (x.label || x.id) === keyLabel) || null : pickBestKeyFor(pId, prov);
    if (!k) return '<span class="text-xs text-muted">无可用 Key</span>';
    const cd = candCooldownSec(pId, k.label || k.id || '');
    if (cd > 0) return dotWord('warn', `冷却 ${formatCooldown(cd)}`, '候选绑定 Key 正在冷却');
    if (keyHealthFlag(k) === false) return dotWord('err', 'Key 无效');
    return dotWord('warn', '未测试');
  }

  // 每候选 Key 下拉选项（供胶囊下拉 makePillSelect 使用）：第一项「任一」，
  // 其后是真实存在的 Key 标签；已绑定但本地缺失的标签照样保留。
  function keyOptsList(c) {
    const prov = state.config?.providers?.[c.provider] || {};
    const keys = (prov.api_keys || []).filter((k) => k && (k.label || k.id));
    const wanted = String(c.key_label || '');
    const opts = [{ value: '', label: '任一' }];
    for (const k of keys) {
      const label = String(k.label || k.id);
      const off = k.enabled === false ? '（已禁用）' : '';
      opts.push({ value: label, label: `${label}${off}` });
    }
    if (wanted && !keys.some((k) => String(k.label || k.id) === wanted)) {
      opts.push({ value: wanted, label: `${wanted}（本地缺失）` });
    }
    return opts;
  }

  // 候选去重键：供应商 ‡ 上游模型（空 = 路由名，调度器同序回退）‡ Key 标签。
  function candKeyOf(c, routeName) {
    return `${c.provider}‡${String(c.target_model || '').trim() || routeName}‡${c.key_label || ''}`;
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

  // 「已添加」判定：这个供应商下哪些上游模型已经是任何路由的来源。
  function existingTargets(pId) {
    const set = new Set();
    for (const [name, route] of Object.entries(state.config?.agent_models || {})) {
      for (const c of (route?.candidates || [])) {
        if (c && c.provider === pId) set.add(String(c.target_model || '').trim() || String(name));
      }
    }
    return set;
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
      const errText = res && res.error ? scrubUiText(String(res.error)) : '';
      out.innerHTML = `<div class="gw-test-meta">${eh(bits.join(' · '))}</div>`
        + (errText ? `<div class="gw-test-error">${eh(errText)}</div>` : '');
    }
  }

  async function testOnce({ provider, keyLabel, model, candidate }) {
    const started = performance.now();
    const res = await window.HOST.testKey({
      provider,
      key_label: keyLabel,
      model,
    });
    if (candidate && res) candidateTests.set(candidate, { provider, keyLabel, model, res });
    return { res, ms: Math.round(performance.now() - started) };
  }

  async function testWithUi({ btn, saveBtnId, outId, provider, keyLabel, model, candidate }) {
    const out = $(outId);
    const saveBtn = $(saveBtnId);
    if (saveBtn) saveBtn.disabled = true;
    const old = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '测试中…';
    }
    busyTest(out, `正在用 ${providerNameOf(provider)}${keyLabel ? ` / ${keyLabel}` : ''} 请求 ${model} …`);
    try {
      const { res, ms } = await testOnce({ provider, keyLabel, model, candidate });
      if (out && out.isConnected) paintTest(out, res, ms, provider, keyLabel, model);
      return res;
    } catch (err) {
      if (out && out.isConnected) {
        out.hidden = false;
        out.className = 'm-test-out m-test-out--err';
        out.textContent = `测试异常：${scrubUiText(err && err.message ? err.message : String(err))}`;
      }
      return null;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = old;
      }
      if (saveBtn) saveBtn.disabled = saveBtnId === 'btnSaveAddModel' && amState.pickedModels.size === 0;
    }
  }

  async function probeUpstream(provId, noteEl) {
    const setNote = (t) => { if (noteEl) noteEl.textContent = t; };
    const p = state.config?.providers?.[provId] || {};
    setNote('正在拉取上游模型…');
    try {
      const res = await window.HOST.probeModels({
        provider: provId,
        base_url: p.base_url || '',
        api_type: normalizeApiType(p.api_type),
      });
      const models = Array.isArray(res?.models) ? res.models : [];
      if (models.length > 0) {
        state.probedModelsByProvider[provId] = models;
        state.modelProbeTimes[provId] = Date.now();
        setNote('');
        return { ok: true, count: models.length };
      }
      // 拉取失败只显示一句原因，引导「手动填写」。
      const reason = res?.error ? scrubUiText(String(res.error)) : '上游没有返回任何模型';
      setNote(`拉取失败：${reason}。可用「手动填写」直接填模型 ID`);
      return { ok: false, reason };
    } catch (e) {
      const reason = scrubUiText(e?.message || String(e));
      setNote(`拉取失败：${reason}。可用「手动填写」直接填模型 ID`);
      return { ok: false, reason };
    }
  }

  // ============ 来源选择器（「添加模型」弹框与「添加来源」面板共用） ============
  // 状态放在调用方的 st 对象里（字段同名：provId / anyKey / pickedKeys /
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

  // Key 芯片组（06-add-model.png）：第一颗「任一可用」；点具体 Key 显示序号角标与状态点；
  // 全取消回到「任一可用」。停用的 Key 不出现；冷却中标黄点可选。
  function drawKeyChips(box, st, onChange, explicitMode = false) {
    if (!box) return;
    box.innerHTML = '';
    const prov = state.config?.providers?.[st.provId] || {};
    const keys = (prov.api_keys || []).filter((k) => k && k.enabled !== false);
    if (!st.provId || keys.length === 0) {
      const span = ce('span');
      span.className = 'text-xs text-muted';
      span.textContent = st.provId ? '该供应商没有启用的 Key' : '请先选择供应商';
      box.appendChild(span);
      return;
    }
    const anyBtn = ce('button');
    anyBtn.type = 'button';
    anyBtn.className = `kchip${st.anyKey ? ' on' : ''}`;
    anyBtn.textContent = '任一可用';
    anyBtn.title = '不选具体 Key：每个模型生成 1 个来源，网关在该供应商的启用 Key 里自动挑';
    clk(anyBtn, () => {
      st.anyKey = true;
      st.pickedKeys.length = 0;
      onChange();
    });
    if (!explicitMode) box.appendChild(anyBtn);

    keys.forEach((k, idx) => {
      const label = String(k.label || k.id || `key-${idx}`);
      const cooling = candCooldownSec(st.provId, label) > 0;
      const flag = keyHealthFlag(k);
      const ord = st.pickedKeys.indexOf(label);
      const chip = ce('button');
      chip.type = 'button';
      chip.className = `kchip${ord >= 0 ? ' on' : ''}`;
      chip.title = cooling ? `${label}：冷却中，仍可选择` : label;
      if (ord >= 0) {
        const badge = ce('i');
        badge.className = 'ord';
        badge.textContent = String(ord + 1);
        chip.appendChild(badge);
      }
      const txt = ce('span');
      txt.className = 'clip-text';
      txt.textContent = label;
      chip.appendChild(txt);
      const dot = ce('span');
      const dotCls = cooling ? 'dot--warn' : (flag === true ? 'dot--ok' : (flag === false ? 'dot--err' : ''));
      dot.className = `dot${dotCls ? ` ${dotCls}` : ''}`;
      dot.setAttribute('aria-hidden', 'true');
      chip.appendChild(dot);
      clk(chip, () => {
        if (ord < 0) {
          st.anyKey = false;
          st.pickedKeys.push(label);
        } else {
          const i = st.pickedKeys.indexOf(label);
          if (i >= 0) st.pickedKeys.splice(i, 1);
        }
        if (!explicitMode && st.pickedKeys.length === 0) st.anyKey = true;
        onChange();
      });
      box.appendChild(chip);
    });
  }

  function modelCb(mo, picked, disabled) {
    const label = ce('label');
    label.className = 'fields';
    const cb = ce('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(picked);
    cb.disabled = Boolean(disabled);
    cb.setAttribute('data-mo', mo);
    cb.setAttribute('aria-label', `选择上游模型 ${mo}`);
    label.appendChild(cb);
    return label;
  }

  // 上游模型多选列表：筛选、复选、能力徽标；已存在的标「已添加」并禁用。
  // 手填的模型（不在拉取结果里）也列出来，保证「已选」看得见。
  function drawModelRows(box, ctx) {
    if (!box) return;
    box.innerHTML = '';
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
      const hint = cached.length === 0
        ? '还没有拉取到上游模型：点「重新拉取」，或用「手动填写」直接填 ID'
        : `没有匹配「${eh(f)}」的上游模型`;
      box.appendChild(listRow({ title: hint, cls: 'text-muted' }));
      return;
    }
    for (const mo of models) {
      const exists = ctx.existing.has(mo);
      const picked = ctx.picked.has(mo);
      const row = listRow({
        tag: 'button',
        leading: modelCb(mo, picked, exists),
        title: `${eh(mo)}${capPills(ctx.provId, mo)}`,
        sub: eh(capSub(ctx.provId, mo)),
        status: exists ? { dot: 'off', label: '已添加' } : '',
        off: exists,
        cls: !exists && picked ? 'row--picked' : '',
        onOpen: exists ? null : () => ctx.onToggle(mo, !picked),
      });
      row.dataset.mo = mo;
      box.appendChild(row);
      if (!exists) resolveCap(ctx.provId, mo, row, ctx.onCap || null);
    }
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
    if (hooks.onDirty) hooks.onDirty();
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
      if (hooks.onDirty) hooks.onDirty();
      hooks.draw();
      if (st.manualOpen) $(`${prefix}_manual_text`)?.focus();
    });
    clk($(`${prefix}_manual_ok`), () => {
      const lines = String($(`${prefix}_manual_text`)?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!lines.length) return toast('请先填写至少一个模型 ID', 'warn');
      const existing = existingTargets(st.provId);
      let added = 0;
      let skipped = 0;
      for (const m of lines) {
        if (existing.has(m)) { skipped++; continue; }
        st.pickedModels.add(m);
        added++;
      }
      if (hooks.onDirty) hooks.onDirty();
      const ta = $(`${prefix}_manual_text`);
      if (ta) ta.value = '';
      hooks.draw();
      if (hooks.onPicked) hooks.onPicked();
      toast(added ? (skipped ? `已勾选 ${added} 个；${skipped} 个已是现有来源，跳过` : `已勾选 ${added} 个模型`) : '这些模型都已是现有来源', added ? 'ok' : 'warn');
    });
    // 勾选框自己的 change（行点击走 listRow 的 onOpen，两者都进 togglePickerModel）。
    $(`${prefix}_models`)?.addEventListener('change', (e) => {
      const cb = e.target instanceof Element ? e.target.closest('input[type="checkbox"][data-mo]') : null;
      if (!cb || cb.disabled) return;
      const mo = cb.getAttribute('data-mo') || '';
      if (mo) togglePickerModel(st, mo, cb.checked, hooks);
    });
  }

  async function probePicker(st, noteId, draw, opts = {}) {
    const provId = st.provId;
    if (!provId || st.probingFor === provId) return;
    st.probingFor = provId;
    if ('probeError' in st) st.probeError = '';
    draw();
    const r = await probeUpstream(provId, $(noteId));
    if (st.probingFor === provId) st.probingFor = '';
    if ('probeError' in st) st.probeError = r.ok ? '' : (r.reason || '拉取失败');
    if (opts.toast && r.ok) toast(`拉取到 ${r.count} 个上游模型`, 'ok');
    if (st.provId === provId) draw();
  }

  // 「模型」段重绘：列表 + 筛选框占位 + 手填框显隐 +（添加弹框独有）拉取说明。
  function drawPickerModels(prefix, st, hooks, existing) {
    drawModelRows($(`${prefix}_models`), {
      provId: st.provId,
      filter: $(`${prefix}_filter`)?.value || '',
      picked: st.pickedModels,
      existing,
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
    if ('probeError' in st) {
      const note = $(`${prefix}_probe_note`);
      if (note) {
        if (st.probingFor && st.probingFor === st.provId) {
          note.textContent = '正在拉取上游模型…';
        } else if (st.probeError) {
          note.textContent = st.probeError;
        } else {
          const ts = state.modelProbeTimes[st.provId];
          const models = state.probedModelsByProvider[st.provId];
          note.textContent = ts && models?.length
            ? `${fmtTime(ts)}拉取 · ${models.length} 个上游模型`
            : models ? '暂无上游模型，可重新拉取或手动填写' : '';
        }
        note.title = note.textContent;
      }
    }
  }

  // 换供应商：已选了模型先确认；确认后清空 Key 与模型并重画（有缓存直接用，
  // 没有就自动拉一次）。
  async function changePickerProv(st, nextId, hooks, noteId) {
    if (st.pickedModels.size > 0) {
      const ok = await confirmDialog({
        title: '更换供应商？',
        message: '已选的 Key 与上游模型会被清空。',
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
      await probePicker(st, noteId, hooks.draw, { toast: Boolean(optsToastOf(st)) });
    } else {
      hooks.draw();
      if (hooks.afterDraw) hooks.afterDraw();
    }
  }

  function optsToastOf(st) {
    return st === amState;
  }

  function resetPickerState(st) {
    st.provId = '';
    st.anyKey = true;
    st.pickedKeys = [];
    st.pickedModels = new Set();
    st.manualOpen = false;
    st.probingFor = '';
    if ('probeError' in st) st.probeError = '';
  }

  // ============ 模型列表（v2 §7.12.1：一行 = 名称 + 首选来源 + 状态 + 来源数） ============

  let modelLastRequests = null;
  let modelActivityPending = false;

  function renderModelActivity() {
    $('modelsList')?.querySelectorAll('[data-model-activity]').forEach((note) => {
      const timestamp = Object.hasOwn(modelLastRequests || {}, note.dataset.modelActivity)
        ? Number(modelLastRequests[note.dataset.modelActivity]) : 0;
      note.textContent = timestamp > 0 ? `最近请求 ${fmtTime(timestamp)}`
        : modelLastRequests ? '最近请求暂无记录' : '';
      note.title = timestamp > 0 ? new Date(timestamp * 1000).toLocaleString() : '';
    });
  }

  async function refreshModelActivity() {
    if (modelActivityPending || !window.HOST.getToken()) return;
    modelActivityPending = true;
    try {
      const res = await window.HOST.getModelActivity();
      if (res?.ok && res.last_requested_at) {
        modelLastRequests = res.last_requested_at;
        renderModelActivity();
      }
    } catch (_) {
      // Keep the available snapshot when the activity request fails.
    } finally {
      modelActivityPending = false;
    }
  }

  function renderModelsList() {
    const container = $('modelsList');
    if (!container) return;
    // 列表即将重建：挂在旧 DOM 上的「⋯」浮层会变成死元素，先关掉。
    closeAllMenus();
    container.innerHTML = '';

    const models = state.config?.agent_models || {};
    const countEl = $('modelsCount');
    const routeCount = Object.values(models).filter((model) => model?.candidates?.length > 1).length;
    if (countEl) countEl.textContent = `${Object.keys(models).length - routeCount} 个普通模型 · ${routeCount} 条路由`;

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
      const names = orderedKeys.filter((name) => ((models[name]?.candidates?.length || 0) > 1) === multi);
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
        const first = cands[0];
        const sub = cands.length > 1
          ? eh(strategyLabel(routeStrategy(m)))
          : first ? `${eh(providerNameOf(first.provider))} · ${eh(String(first.target_model || '').trim() || mName)}`
            : '还没有来源：点开添加';
        const st = routeStatusOf(m);
        const row = listRow({
          title: `<span>${eh(mName)}</span>`,
          sub,
          note: isHubMode() ? '' : `<div class="fields protocol-pills">${modelProtocolStatus(modelProtocols(m))}<span class="text-xs text-muted" data-model-activity="${eh(mName)}"></span></div>`,
          status: { dot: st.dot, label: st.word },
          count: `${cands.length} 个来源`,
          onOpen: () => openModelEditDialog(mName),
        });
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
    const target = [...container.querySelectorAll('.row .name')]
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
    anyKey: true,        // true = 任一可用；点具体 Key 后变 false
    pickedKeys: [],      // 点选顺序的 Key 标签
    strategy: '',
    pickedModels: new Set(),
    names: {},           // 上游模型 → 对外模型名草稿（'' = 跟随上游）
    dirty: false,
    manualOpen: false,
    probingFor: '',
    probeError: '',
  };

  function amPickerHooks() {
    return {
      draw: drawAddModels,
      probe: () => probePicker(amState, 'am_probe_note', drawAddModels, { toast: true }),
      onDirty: () => { amState.dirty = true; },
      onPicked: () => {
        drawAddNames();
        drawAddSummary();
      },
    };
  }

  function amProvChanged() {
    amState.anyKey = true;
    amState.pickedKeys = [];
    amState.pickedModels = new Set();
    amState.names = {};
    amState.manualOpen = false;
    amState.probeError = '';
    amState.strategy = '';
    amState.dirty = true;
    drawAddKeySection();
    drawAddModels();
    drawAddNames();

  }

  function onAddProvChange(nextId) {
    return changePickerProv(amState, nextId, {
      provSlotId: 'am_prov_slot',
      draw: drawAddModels,
      afterChange: () => amProvChanged(),
      afterDraw: () => amProvChanged(),
    }, 'am_probe_note');
  }

  function drawAddKeySection() {
    const explicit = !amState.anyKey;
    toggle('am_key_chips', explicit);
    if (explicit) {
      drawKeyChips($('am_key_chips'), amState, () => {
        amState.dirty = true;
        drawAddKeySection();
      }, true);
    }
    $('am_key_mode')?._syncPicker(explicit ? 'specific' : 'any');
    const multiple = explicit && amState.pickedKeys.length >= 2;
    toggle('am_strat_row', multiple);
    const strategy = routeStrategy({ routing_strategy: amState.strategy });
    $('am_strat')?._syncPicker(routePurpose(strategy));
    toggle('am_strat_reset', multiple && Boolean(amState.strategy));
    toggle('am_kf_label', explicit);
    toggle('am_kf_row', explicit);
    $('am_key_help').textContent = multiple
      ? amState.strategy ? MODEL_ROUTE_PURPOSES.find((p) => p.value === routePurpose(strategy))?.detail
        : `跟随全局 · ${strategyLabel(strategy)}`
      : '';
    drawAddSummary();
  }

  function drawAddModels() {
    drawPickerModels('am', amState, amPickerHooks(), existingTargets(amState.provId));
  }

  function addNameOf(model) {
    return String(amState.names[model] || '').trim() || String(model || '').trim();
  }

  function updateAddNameHint() {
    const names = [...amState.pickedModels].map(addNameOf);
    const hints = $('am_name_box')?.querySelectorAll('[data-am-hint]') || [];
    hints.forEach((hint, i) => {
      const name = names[i];
      const route = state.config?.agent_models?.[name];
      toggle(hint, Boolean(route));
      if (!route) return;
      const count = (route.candidates || []).length;
      const strategy = routeStrategy(route);
      const note = strategy === 'sticky_failover' ? `新来源排在现有 ${count} 个来源之后`
          : '新来源沿用现有分流策略';
      hint.title = hint.textContent = `并入「${name}」 · ${count} 个来源 · ${strategyLabel(strategy)}。${note}。`;
    });
    const button = $('btnSaveAddModel');
    if (button) button.textContent = names.length && names.every((name) => state.config?.agent_models?.[name])
      ? '并入路由' : '添加模型';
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
        amState.dirty = true;
        updateAddNameHint();
      });
    } else {
      // 多个模型：每模型一行，默认与上游一致。
      box.innerHTML = models.map((m) => `<div class="input-row mt-1">${lineText(m)}<input class="input input--code" data-amname="${eh(m)}" value="${eh(amState.names[m] || '')}" placeholder="默认与上游一致" aria-label="${eh(m)} 的对外模型名"></div><div class="route-merge-note clip-text" data-am-hint hidden></div>`).join('');
      box.querySelectorAll('input[data-amname]').forEach((inp) => {
        inp.addEventListener('input', () => {
          amState.names[inp.getAttribute('data-amname')] = inp.value;
          amState.dirty = true;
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
    const incompleteKeys = !amState.anyKey && !amState.pickedKeys.length;
    if (saveBtn) saveBtn.disabled = n === 0 || incompleteKeys || amState.testing || amState.saving;
    const testBtn = $('am_test');
    if (testBtn) testBtn.disabled = n === 0 || incompleteKeys || amState.testing || amState.saving;
    if (incompleteKeys) {
      if (el) el.textContent = '请选择至少一把 Key';
      return;
    }
    if (!el) return;
    if (!n) {
      el.textContent = '还没有选择模型';
      return;
    }
    const per = amState.anyKey ? 1 : Math.max(1, amState.pickedKeys.length);
    el.textContent = `已选 ${n} 个模型 · 将生成 ${n * per} 个来源`;
  }

  function buildAddForm() {
    const box = $('am_form');
    if (!box) return;
    box.innerHTML = `
      <label>供应商</label><div id="am_prov_slot"></div>
      <label>Key</label>
      <div>
        <div id="am_key_mode_slot"></div>
        <div class="kchips mt-2" id="am_key_chips" hidden></div>
        <div class="fields mt-2" id="am_strat_row" hidden><span class="text-xs text-muted">多把时</span><div id="am_strat_slot"></div><button class="text-link" id="am_strat_reset" type="button" hidden>跟随全局</button></div>
        <div class="text-xs text-muted" id="am_key_help"></div>
      </div>
      ${pickerTpl('am')}
      <label>对外模型名</label><div id="am_name_box"></div>
      <details class="adv-details">
        <summary>高级</summary>
        <div class="form-2col adv-body">
          <label id="am_kf_label" hidden>Key 回退</label><div class="fields" id="am_kf_row" hidden><input type="hidden" id="am_keyfb"><span class="text-xs text-muted">改用同供应商其他启用的 Key</span></div>
          ${modelSwitchRow('am_noreas', '剥离思考', '移除请求里的思考参数')}
          ${modelSwitchRow('am_nonstream', '强制非流式', '以非流式模式请求上游')}
          <label>并发上限</label><div id="am_maxc_slot"></div>
        </div>
      </details>
    `;

    mountUsableProviderPill($('am_prov_slot'), 'am_prov', amState.provId, (val) => onAddProvChange(String(val || '')));
    $('am_key_mode_slot').appendChild(makeSegPicker({
      id: 'am_key_mode', value: 'any', custom: false,
      presets: [{ value: 'any', label: '任一可用' }, { value: 'specific', label: '指定 Key' }],
      onChange: (value) => {
        amState.anyKey = value === 'any';
        if (amState.anyKey) amState.pickedKeys = [];
        amState.dirty = true;
        drawAddKeySection();
      },
    }).el);
    $('am_strat_slot').appendChild(makeSegPicker({
      id: 'am_strat', value: amState.strategy, custom: false,
      presets: MODEL_ROUTE_PURPOSES,
      onChange: (value) => {
        amState.strategy = value;
        amState.dirty = true;
        if (value === 'batch') amState.reasoningSwitch.setValue(true);
        drawAddKeySection();
      },
    }).el);
    clk($('am_strat_reset'), () => {
      amState.strategy = '';
      amState.dirty = true;
      drawAddKeySection();
    });
    $('am_maxc_slot').appendChild(makeSegPicker({
      id: 'am_maxc', value: '0', min: 0,
      presets: [0, 2, 4, 8].map((n) => ({ value: n, label: n ? String(n) : '不限' })),
      onChange: () => { amState.dirty = true; },
    }).el);
    for (const [id, label] of [
      ['am_keyfb', 'Key 回退'], ['am_noreas', '剥离思考'], ['am_nonstream', '强制非流式'],
    ]) {
      const control = mountFormSwitch(id, id === 'am_noreas' && routePurpose(routeStrategy({})) === 'batch',
        label, false, () => { amState.dirty = true; });
      if (id === 'am_noreas') amState.reasoningSwitch = control;
    }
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
    amState.strategy = '';
    amState.names = {};
    amState.dirty = false;
    resetTestOut('am_test_out');
    buildAddForm();
    openDialog('addModelDialog', { focus: amState.provId ? 'am_filter' : 'am_prov' });
    if (amState.provId && !Object.hasOwn(state.probedModelsByProvider, amState.provId)) {
      probePicker(amState, 'am_probe_note', drawAddModels);
    }
  }

  async function requestCloseAddDialog() {
    if (amState.testing || amState.saving) return;
    if (amState.dirty) {
      const ok = await confirmDialog({
        title: '放弃添加模型？',
        message: '已选的供应商、Key 与上游模型不会被保存。',
        danger: true,
        confirmText: '放弃修改',
      });
      if (!ok) return;
    }
    closeDialog('addModelDialog');
  }

  // 尾部「测试」：用第一个来源（第一个所选模型 × 第一把所选 Key）真实发「你好」。
  async function testAddModel() {
    const btn = $('am_test');
    if (!btn || btn.disabled) return;
    const model = [...amState.pickedModels][0];
    if (!amState.provId || !model) {
      const out = $('am_test_out');
      if (out) {
        out.hidden = false;
        out.className = 'm-test-out m-test-out--err';
        out.textContent = '先选好供应商并勾选一个上游模型，再测试。';
      }
      return;
    }
    const keyLabel = amState.anyKey ? '' : String(amState.pickedKeys[0] || '');
    amState.testing = true;
    try {
      await testWithUi({ btn, saveBtnId: 'btnSaveAddModel', outId: 'am_test_out', provider: amState.provId, keyLabel, model });
    } finally {
      amState.testing = false;
      drawAddSummary();
    }
  }

  // 保存：每个所选模型生成一条路由（多 Key 时按点选顺序一 Key 一来源）；
  // 同名并入既有路由，整批一起保存。
  async function saveAddModel() {
    if (amState.testing || amState.saving) return;
    const models = [...amState.pickedModels];
    if (!amState.provId) return toast('请选择供应商', 'warn');
    if (!state.config?.providers?.[amState.provId]) return toast('供应商不存在，请先在供应商页创建', 'warn');
    if (models.length === 0) return toast('请勾选或手动填写至少一个上游模型', 'warn');

    const keyLabels = amState.anyKey ? [''] : [...amState.pickedKeys];
    if (!keyLabels.length) return toast('请选择至少一把 Key', 'warn');
    const routeFlags = {
      enabled: true,
      ...(keyLabels.length >= 2 && amState.strategy ? { routing_strategy: amState.strategy } : {}),
      ...(keyLabels.length >= 2 && amState.strategy === 'batch'
        ? { routing_options: { minimum_vision_effort: true } } : {}),
      active_key: '',
      no_reasoning: Boolean($('am_noreas')?.value),
      force_non_stream: Boolean($('am_nonstream')?.value),
      allow_key_fallback: !amState.anyKey && Boolean($('am_keyfb')?.value),
    };
    const maxConcurrency = Math.max(0, Math.floor(Number($('am_maxc')?.value) || 0));

    state.config = state.config || { providers: {}, agent_models: {} };
    state.config.agent_models = state.config.agent_models || {};

    const savedNames = [];
    for (const model of models) {
      const routeName = addNameOf(model);
      if (!routeName) return toast('对外模型名不能为空', 'warn');
      const mk = (keyLabel) => {
        const c = {
          provider: amState.provId,
          target_model: model,
          key_label: keyLabel || '',
          enabled: true,
          weight: 1,
          max_concurrency: maxConcurrency,
        };
        return c;
      };
      const fresh = keyLabels.map(mk);

      const existingRoute = state.config.agent_models[routeName];
      if (existingRoute) {
        // 同名合并保留现有分流策略与路由级设置。
        existingRoute.candidates = existingRoute.candidates || [];
        for (const c of fresh) {
          if (!existingRoute.candidates.some((g) => candKeyOf(g, routeName) === candKeyOf(c, routeName))) {
            existingRoute.candidates.push(c);
          }
        }
        savedNames.push(routeName);
        continue;
      }

      state.config.agent_models[routeName] = {
        origin: isHubMode() ? 'vault' : 'local',
        ...routeFlags,
        candidates: fresh,
      };
      // 同名旧 KB 通道一起删（不存在时是空操作）。
      if (state.config.kb_models) delete state.config.kb_models[routeName];
      savedNames.push(routeName);
    }

    if (savedNames.length === 0) return;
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
    amState.dirty = false;
    closeDialog('addModelDialog');
    flashModelRow(savedNames[0]);
  }

  // ============ 编辑模型弹框 ============

  let edDlg = { orig: '', draft: null, snapshot: '' };
  let edDragIdx = -1;

  // 「添加来源」内嵌面板的会话状态（复用添加模型的来源与模型控件）。
  const edAdd = {
    provId: '',
    anyKey: true,
    pickedKeys: [],
    pickedModels: new Set(),
    manualOpen: false,
    probingFor: '',
  };

  function edPickerHooks() {
    return {
      draw: drawEdAddModels,
      probe: () => probePicker(edAdd, 'me_ac_probe_note', drawEdAddModels),
      onDirty: () => {},
      onPicked: () => {},
    };
  }

  function edUpstreamOf(c) {
    return String(c.target_model || '').trim() || String(edDlg.orig || '');
  }

  function isEdDirty() {
    if (!edDlg.draft) return false;
    const nameVal = String($('ed_m_name')?.value ?? '').trim();
    return JSON.stringify({ name: nameVal, draft: edDlg.draft }) !== edDlg.snapshot;
  }

  async function requestCloseEditDialog() {
    if (edDlg.testing || edDlg.saving) return;
    if (isEdDirty()) {
      const ok = await confirmDialog({
        title: '放弃修改？',
        message: edDlg.creating ? '这条新路由尚未保存。' : `${edDlg.orig} 的修改还没有保存，放弃后这些改动会丢失。`,
        danger: true,
        confirmText: '放弃修改',
      });
      if (!ok) return;
    }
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
    const multi = draft.candidates.length >= 2;
    const origin = isHubMode() ? '中枢配置' : '本地配置';
    $('me_route_meta').textContent = multi ? `路由 · ${draft.candidates.length} 个来源 · ${origin}` : '';
    $('btnDelModel').textContent = multi ? '删除路由' : '删除模型';
    toggle('btnDelModel', !edDlg.creating);
    $('btnSaveEditModel').textContent = edDlg.creating ? '创建路由' : '保存';
    syncRouteSave();
    const canChoose = hasDispatchChoice(draft);
    toggle('ed_route_label', canChoose);
    toggle('ed_route_strategies', canChoose);
    toggle('ed_route_options', canChoose && Boolean(routePurpose(routeStrategy(draft))));
  }

  function syncRouteSave() {
    const enoughSources = edDlg.draft.candidates.filter((source) => source.enabled !== false).length >= 2;
    $('btnSaveEditModel').disabled = Boolean(edDlg.testing || edDlg.saving ||
      (edDlg.creating && (!enoughSources || !$('ed_m_name').value.trim())));
  }

  function syncRouteConcurrency() {
    const note = $('me_route_hint');
    if (!note) return;
    const draft = edDlg.draft;
    const enabled = draft.candidates.filter((candidate) => candidate.enabled !== false);
    if (edDlg.creating && enabled.length < 2) {
      note.textContent = '至少添加两个启用的来源';
      return;
    }
    const strategy = routeStrategy(draft);
    if (!hasDispatchChoice(draft) || !routePurpose(strategy)) {
      note.textContent = '';
      return;
    }
    if (routePurpose(strategy) === 'ordered') {
      note.textContent = strategy === 'fast' ? '优先近期响应较快的来源，未测来源先采样'
        : draft.candidates.length === 1 ? '顺序以供应商的 Key 池为准' : '拖动调整顺序';
      return;
    }
    const total = enabled.reduce((sum, candidate) => sum + (Number(candidate.max_concurrency) || 0), 0);
    const hasUnlimited = enabled.some((candidate) => !(Number(candidate.max_concurrency) > 0));
    const capacity = hasUnlimited ? total ? `${total} + 不限` : '不限' : total;
    const ocrLimit = !isHubMode() && $('ed_m_name')?.value.trim() === 'ocr'
      ? ` · OCR 预读上限 ${state.config?.settings?.ocr_max_inflight || DEFAULT_OCR_INFLIGHT}` : '';
    note.textContent = `来源并发上限合计 ${capacity}${ocrLimit} · 按供应商总 RPM 与 Key 限额调度`;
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
    };
    box.innerHTML = `<div class="form-2col route-options">
      ${purpose === 'ordered' ? '<label>分配顺序</label><div id="ed_route_distribution"></div>' : ''}
      <label>智能粘性</label>
      <div class="fields"><input type="hidden" id="ed_route_sticky"><div id="ed_route_affinity"></div></div>
      ${modelSwitchRow('ed_route_failover', '故障切换', '来源失败后尝试下一个可用来源')}
      ${purpose === 'batch' ? modelSwitchRow('ed_route_vision', '最低识图思考', '使用目录已确认支持的最低档位') : ''}
      <details class="adv-details">
        <summary>等待与限流</summary>
        <div class="form-2col adv-body">
          <label>被限流时</label><div id="ed_route_rate"></div>
          <label for="ed_route_timeout">首字等待</label><div class="fields">
            <input class="input input--short" id="ed_route_timeout" type="number" min="1" max="300" step="1"
              value="${eh(options.first_byte_timeout_sec || '')}" placeholder="默认"> <span class="text-xs text-muted">秒</span>
          </div>
        </div>
      </details>
    </div>`;
    if (purpose === 'ordered') {
      $('ed_route_distribution').appendChild(makeSegPicker({
        presets: [{ value: 'ordered', label: '顺序' }, { value: 'round_robin', label: '轮流' }, { value: 'fast', label: '速度优先' }],
        value: strategy === 'sticky_failover' ? 'ordered' : strategy, custom: false,
        onChange: (value) => setEditRouteStrategy(value),
      }).el);
    }
    const affinity = $('ed_route_affinity');
    const affinityPicker = makePillSelect({
      ariaLabel: '会话保持',
      options: [{ value: 'auto', label: '自动' }, { value: 'session', label: '整个会话' }, { value: 'turn', label: '一轮之内' }],
      value: mode === 'off' ? 'auto' : mode,
      onChange: (value) => setOption('affinity', value),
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
    if (purpose === 'batch') {
      mountFormSwitch('ed_route_vision', Boolean(options.minimum_vision_effort), '最低识图思考', false,
        (enabled) => setOption('minimum_vision_effort', enabled));
    }
    $('ed_route_rate').appendChild(makePillSelect({
      ariaLabel: '被限流时',
      options: [{ value: '', label: '默认' }, { value: 'keep', label: '保持原位' }, { value: 'last', label: '排到最后' }],
      value: options.rate_limit_policy || '',
      onChange: (value) => setOption('rate_limit_policy', value || undefined),
    }).el);
    const timeout = $('ed_route_timeout');
    timeout.addEventListener('input', () => {
      if (timeout.validity.valid) setOption('first_byte_timeout_sec', timeout.valueAsNumber || undefined);
    });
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

  function drawEdCands() {
    const body = $('me_cand_body');
    if (!body) return;
    const draft = edDlg.draft;
    const cands = draft.candidates;
    const strategy = routeStrategy(draft);
    const ordered = cands.length > 1 && Boolean(routePurpose(strategy));
    const concurrent = cands.length > 1 && routePurpose(strategy) === 'batch';
    const showConcurrency = concurrent || cands.length < 2;
    const full = !isHubMode();
    toggle('ed_concurrent_label', concurrent);
    toggle('ed_concurrent_slot', concurrent);
    $(concurrent ? 'ed_concurrent_slot' : 'ed_m_noreas_slot').appendChild(edDlg.reasoningControl);
    toggle('ed_m_noreas_label', !concurrent);
    toggle('ed_m_noreas_slot', !concurrent);
    const leading = ordered ? '<th>顺序</th>' : '';
    $('me_cand_head').innerHTML = `<tr>${leading}<th class="cell-action">启用</th><th class="cell-flex">供应商</th><th class="cell-flex">上游模型</th><th class="cell-key">Key</th>${showConcurrency ? '<th>并发上限</th>' : ''}${full ? '<th>状态</th>' : ''}<th class="cell-action"></th></tr>`;
    syncRouteConcurrency();
    if (cands.length === 0) {
      body.innerHTML = `<tr><td colspan="${6 + (full ? 1 : 0)}" class="text-muted">还没有来源</td></tr>`;
      return;
    }
    body.innerHTML = cands.map((candidate, i) => {
      const sortCell = ordered ? `<td class="route-order"><span aria-hidden="true">⋮⋮</span> ${strategy === 'ordered' || strategy === 'sticky_failover' ? i ? `备用 ${i}` : '首选' : i + 1}</td>` : '';
      const provider = state.config?.providers?.[candidate.provider];
      const key = provider?.api_keys?.find((entry) => entry?.label === candidate.key_label);
      const keyOrigin = full && provider && (key ? key.origin === 'vault' ? '中枢 Key' : '本地 Key'
        : provider.origin === 'vault' ? '中枢托管' : '本地供应商');
      const source = [providerNameOf(candidate.provider), ...(full ? providerProtocols(provider).map((p) => PROTOCOL_LABELS[p]) : []), keyOrigin].filter(Boolean).join(' · ');
      return `<tr data-i="${i}"${ordered ? ' draggable="true"' : ''}>
        ${sortCell}
        <td id="me_cand_enabled_${i}"></td>
        <td>${lineText(source)}</td>
        <td>${lineText(edUpstreamOf(candidate))}</td>
        <td id="me_cand_key_${i}"></td>
        ${showConcurrency ? `<td id="me_cand_conc_${i}"></td>` : ''}
        ${full ? `<td id="me_cand_st_${i}">${candStatusHtml(candidate)}</td>` : ''}
        <td id="me_cand_menu_${i}"></td>
      </tr>`;
    }).join('');
    cands.forEach((candidate, i) => {
      const enabled = makeSwitch({
        on: candidate.enabled !== false, label: `启用来源 ${i + 1}`,
        onChange: (next) => {
          candidate.enabled = next;
          drawEdHeader();
          drawEdCands();
          $(`me_cand_enabled_${i}`)?.querySelector('button')?.focus();
        },
      });
      $(`me_cand_enabled_${i}`).appendChild(enabled);
      $(`me_cand_key_${i}`).appendChild(makePillSelect({
        sm: true, options: keyOptsList(candidate), value: candidate.key_label || '', ariaLabel: '这个来源用哪把 Key',
        onChange: (value) => {
          candidate.key_label = value;
          drawEdHeader();
          drawEdCands();
          $(`me_cand_key_${i}`)?.querySelector('button')?.focus();
        },
      }).el);
      if (showConcurrency) {
        const current = Number(candidate.max_concurrency) || 0;
        const limits = [...new Set([0, 2, 4, 8, 16, current])];
        $(`me_cand_conc_${i}`).appendChild(makePillSelect({
          sm: true, value: current, ariaLabel: '来源并发上限',
          options: limits.map((value) => ({ value, label: value ? String(value) : '不限' })).concat({ value: 'custom', label: '自定义…' }),
          onChange: (value, option, changed) => {
            if (!changed) return;
            if (value !== 'custom') {
              candidate.max_concurrency = Number(value);
              syncRouteConcurrency();
              return;
            }
            const ctrl = $(`me_cand_conc_${i}`);
            const input = ce('input');
            input.type = 'number';
            input.min = '0';
            input.value = String(candidate.max_concurrency || 0);
            input.className = 'input input--compact tabular';
            input.setAttribute('aria-label', '自定义并发上限');
            ctrl.replaceChildren(input);
            input.addEventListener('input', () => {
              candidate.max_concurrency = Math.max(0, Math.floor(Number(input.value) || 0));
              syncRouteConcurrency();
            });
            input.addEventListener('blur', () => drawEdCands(), { once: true });
            input.focus();
            input.select();
          },
        }).el);
      }
      $(`me_cand_menu_${i}`).appendChild(buildMenu([
        full ? { label: '测试', onClick: () => testEdCandidate(i) } : null,
        ordered && i > 0 ? { label: '上移', onClick: () => moveEdCand(i, -1) } : null,
        ordered && i < cands.length - 1 ? { label: '下移', onClick: () => moveEdCand(i, 1) } : null,
        { label: '移除来源', danger: true, onClick: () => removeEdCand(i) },
      ], { label: `来源 ${i + 1} 的更多操作` }));
    });
  }

  function moveEdCand(i, dir) {
    const cands = edDlg.draft.candidates;
    const j = i + dir;
    if (j < 0 || j >= cands.length) return;
    const [moved] = cands.splice(i, 1);
    cands.splice(j, 0, moved);
    drawEdCands();
  }

  function removeEdCand(i) {
    edDlg.draft.candidates.splice(i, 1);
    drawEdHeader();
    drawEdCands();
  }

  function wireEdCandBody(body) {
    body.addEventListener('dragstart', (event) => {
      const row = event.target.closest('tr[draggable]');
      edDragIdx = row ? Number(row.dataset.i) : -1;
      if (row && event.dataTransfer) event.dataTransfer.setData('text/plain', String(edDragIdx));
    });
    body.addEventListener('dragover', (event) => {
      if (edDragIdx >= 0) event.preventDefault();
    });
    body.addEventListener('drop', (event) => {
      if (edDragIdx < 0) return;
      event.preventDefault();
      const row = event.target.closest('tr[draggable]');
      if (row) moveEdCand(edDragIdx, Number(row.dataset.i) - edDragIdx);
      edDragIdx = -1;
    });
    body.addEventListener('dragend', () => { edDragIdx = -1; });

  }

  // 单个来源测试（来源行上的「测试」）：用候选自己的 Key 绑定真实发「你好」。
  async function testEdCandidate(i) {
    const c = edDlg.draft.candidates[i];
    if (!c || !c.provider) return;
    if (edDlg.testing || edDlg.saving) return;
    edDlg.testing = true;
    try {
      const res = await testWithUi({
        saveBtnId: 'btnSaveEditModel',
        outId: 'me_test_out',
        provider: c.provider,
        keyLabel: String(c.key_label || ''),
        model: edUpstreamOf(c),
        candidate: c,
      });
      if (res) {
        const cell = $(`me_cand_st_${i}`);
        if (cell && edDlg.draft.candidates[i] === c) cell.innerHTML = candStatusHtml(c);
        drawEdHeader();
      }
    } finally {
      edDlg.testing = false;
      syncRouteSave();
    }
  }

  // 逐个测试来源，实时刷新每行结果并汇总通过数。
  async function testAllEdCandidates() {
    const btn = $('me_test_all');
    const out = $('me_test_out');
    const saveBtn = $('btnSaveEditModel');
    if (!btn || btn.disabled || edDlg.testing || edDlg.saving) return;
    const cands = edDlg.draft.candidates.filter((c) => c && c.provider);
    if (cands.length === 0) {
      if (out) {
        out.hidden = false;
        out.className = 'm-test-out m-test-out--err';
        out.textContent = '先在来源列表里加一个来源，再测试。';
      }
      return;
    }
    const label = btn.textContent;
    edDlg.testing = true;
    btn.disabled = true;
    if (saveBtn) saveBtn.disabled = true;
    let okCount = 0;
    try {
      for (let i = 0; i < edDlg.draft.candidates.length; i++) {
        const c = edDlg.draft.candidates[i];
        if (!c || !c.provider) continue;
        btn.textContent = `测试中 ${i + 1}/${cands.length}`;
        busyTest(out, `[${i + 1}/${cands.length}] 正在测试 ${providerNameOf(c.provider)} / ${edUpstreamOf(c)} …`);
        try {
          const { res } = await testOnce({ provider: c.provider, keyLabel: String(c.key_label || ''), model: edUpstreamOf(c), candidate: c });
          if (res && res.valid === true) okCount++;
        } catch (err) {
          toast(`来源 ${c.provider} 测试异常: ${scrubUiText(err?.message || String(err))}`, 'err');
        }
        const cell = $(`me_cand_st_${i}`);
        if (cell && edDlg.draft.candidates[i] === c) cell.innerHTML = candStatusHtml(c);
      }
      if (out && out.isConnected) {
        out.hidden = false;
        out.className = `m-test-out${okCount === cands.length ? ' m-test-out--ok' : ' m-test-out--err'}`;
        out.innerHTML = `<div class="gw-test-meta">全部来源测试完成：${okCount}/${cands.length} 可用</div>`;
      }
      drawEdHeader();
    } finally {
      edDlg.testing = false;
      btn.disabled = false;
      btn.textContent = label;
      syncRouteSave();
    }
  }

  function buildEditForm() {
    const box = $('me_form');
    if (!box) return;
    const draft = edDlg.draft;
    box.innerHTML = `
      <label for="ed_m_name">对外模型名</label>
      <div><input class="input input--code" id="ed_m_name" value="${eh(edDlg.orig)}" placeholder="${edDlg.creating ? '填写对外模型名' : '留空则用第一个来源的上游模型 ID'}"></div>
      <label id="ed_route_label" hidden>路由策略</label>
      <div id="ed_route_strategies" hidden>
        <div class="route-strategies" role="group" aria-labelledby="ed_route_label">
          ${MODEL_ROUTE_PURPOSES.map(({ value, label, detail }) => `<button class="route-strategy" type="button" data-strategy="${value}" aria-pressed="false"><strong>${label}</strong><span>${detail}</span></button>`).join('')}
        </div>
        <div id="ed_route_legacy" class="text-xs text-muted mt-2" hidden><span id="ed_route_legacy_text"></span><p>选择上面的用途可迁移配置。</p></div>
        <div class="fields mt-2"><span class="text-xs text-muted" id="ed_route_global"></span><button id="ed_route_reset" class="text-link" type="button">恢复跟随全局</button></div>
      </div>
      <div class="col-full" id="ed_route_options" hidden></div>
      <label id="ed_concurrent_label" hidden>关闭思考</label><div id="ed_concurrent_slot" hidden></div>
      <div class="dlg-secline"><span>来源</span>${isHubMode() ? '' : '<button class="btn btn--sm" id="me_test_all" type="button">测试全部</button>'}</div>
      <div class="col-full">
        <div class="table-wrap"><table class="data-table data-table--compact sources-table">
          <thead id="me_cand_head"></thead>
          <tbody id="me_cand_body"></tbody>
        </table></div>
        <div class="fields mt-2">
          <button class="btn btn--sm" id="me_add_src" type="button">＋ 添加来源</button>
          <span id="me_route_hint" class="text-xs text-muted"></span>
        </div>
        <div class="mt-2" id="me_add_box" hidden></div>
      </div>
      <details class="adv-details"${draft.active_key || draft.allow_key_fallback || draft.no_reasoning || draft.force_non_stream ? ' open' : ''}>
        <summary>高级</summary>
        <div class="form-2col adv-body">
          ${modelSwitchRow('ed_m_keyfb', 'Key 回退', '改用同供应商其他启用的 Key')}
          <label id="ed_m_noreas_label">剥离思考${fieldHint('移除请求里的思考参数', '剥离思考')}</label>
          <div id="ed_m_noreas_slot">
            <div class="fields" id="ed_m_noreas_control"><input type="hidden" id="ed_m_noreas"></div>
          </div>
          ${modelSwitchRow('ed_m_nonstream', '强制非流式', '以非流式模式请求上游')}
        </div>
      </details>
    `;
    $('ed_route_strategies').querySelectorAll('button[data-strategy]').forEach((button) => {
      clk(button, () => {
        if (routeStrategy(draft) !== button.dataset.strategy &&
            !(['round_robin', 'fast'].includes(routeStrategy(draft)) && button.dataset.strategy === 'ordered')) {
          setEditRouteStrategy(button.dataset.strategy);
        }
      });
    });
    clk($('ed_route_reset'), () => setEditRouteStrategy(''));
    for (const [id, key, label] of [
      ['ed_m_keyfb', 'allow_key_fallback', 'Key 回退'],
      ['ed_m_noreas', 'no_reasoning', '剥离思考'],
      ['ed_m_nonstream', 'force_non_stream', '强制非流式'],
    ]) {
      const control = mountFormSwitch(id, Boolean(draft[key]), label, false, (next) => { draft[key] = next; });
      if (key === 'no_reasoning') edDlg.reasoningSwitch = control;
    }
    edDlg.reasoningControl = $('ed_m_noreas_control');
    renderEditRouteStrategy();
    wireEdCandBody($('me_cand_body'));
    $('ed_m_name').addEventListener('input', () => {
      syncRouteConcurrency();
      syncRouteSave();
    });
    clk($('me_add_src'), () => openEdAddSourcePanel());
    clk($('me_test_all'), () => testAllEdCandidates());
  }

  function openModelEditDialog(mName, creating = false) {
    const m = creating ? { enabled: true, origin: 'local', candidates: [] } : state.config?.agent_models?.[mName];
    if (!m) return;
    // 草稿是深拷贝：取消 / 放弃不碰 state.config，保存时才整体落回去。
    const clone = JSON.parse(JSON.stringify(m));
    clone.candidates = Array.isArray(clone.candidates) ? clone.candidates : [];
    edDlg = { orig: mName, draft: clone, snapshot: '', creating };
    resetTestOut('me_test_out');
    buildEditForm();
    edDlg.snapshot = JSON.stringify({ name: mName, draft: edDlg.draft });
    drawEdHeader();
    openDialog('modelEditDialog', { focus: 'ed_m_name' });
  }

  // ----「添加来源」内嵌面板（复用添加模型的来源与模型控件）----

  function drawEdAddKeys() {
    drawKeyChips($('me_ac_keys'), edAdd, () => drawEdAddKeys());
    const help = $('me_ac_key_help');
    if (help) {
      help.textContent = edAdd.anyKey
        ? '每个勾选的模型生成 1 个来源（任一可用 Key）；顺序之后可用拖动把手调整'
        : `每个勾选的模型 × ${edAdd.pickedKeys.length} 把 Key 各生成一个来源；分流方式用上方的「分流」`;
    }
  }

  function drawEdAddModels() {
    drawPickerModels('me_ac', edAdd, edPickerHooks(), existingTargets(edAdd.provId));
  }

  function onEdAddProvChange(nextId) {
    return changePickerProv(edAdd, nextId, {
      provSlotId: 'me_ac_prov_slot',
      draw: drawEdAddModels,
      afterChange: drawEdAddKeys,
    }, 'me_ac_probe_note');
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
          <label>Key</label>
          <div>
            <div class="kchips" id="me_ac_keys"></div>
            <div class="text-xs text-muted mt-1" id="me_ac_key_help"></div>
          </div>
          ${pickerTpl('me_ac')}
        </div>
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
    drawEdAddKeys();
    drawEdAddModels();
    if (edAdd.provId && !(state.probedModelsByProvider[edAdd.provId] || []).length) {
      probePicker(edAdd, 'me_ac_note', drawEdAddModels);
    }
  }

  function openEdAddSourcePanel() {
    resetPickerState(edAdd);
    const boxEl = $('me_add_box');
    if (boxEl) {
      boxEl.hidden = false;
      boxEl.classList.remove('hidden');
    }
    buildEdAddSourcePanel();
  }

  function closeEdAddSourcePanel() {
    const boxEl = $('me_add_box');
    if (boxEl) {
      boxEl.hidden = true;
      boxEl.classList.add('hidden');
      boxEl.innerHTML = '';
    }
  }

  function confirmEdAddSource() {
    if (!edAdd.provId) return toast('请选择供应商', 'warn');
    if (!state.config?.providers?.[edAdd.provId]) return toast('供应商不存在，请先在供应商页创建', 'warn');
    const models = [...edAdd.pickedModels];
    if (models.length === 0) return toast('请勾选或手动填写上游模型', 'warn');
    const mk = (m, kl) => ({
      provider: edAdd.provId,
      target_model: m,
      key_label: kl || '',
      enabled: true,
      weight: 1,
      max_concurrency: 0,
    });
    const fresh = [];
    for (const m of models) {
      const list = edAdd.anyKey ? [mk(m, '')] : edAdd.pickedKeys.map((kl) => mk(m, kl));
      for (const c of list) {
        if (!edDlg.draft.candidates.some((g) => candKeyOf(g, edDlg.orig) === candKeyOf(c, edDlg.orig))) {
          fresh.push(c);
        }
      }
    }
    if (fresh.length === 0) return toast('这些来源已经存在', 'warn');
    edDlg.draft.candidates.push(...fresh);
    closeEdAddSourcePanel();
    drawEdHeader();
    drawEdCands();
  }

  // ---- 编辑弹框的保存 / 删除 ----

  async function saveEditModel() {
    const draft = edDlg.draft;
    const orig = edDlg.orig;
    if (!draft || edDlg.testing || edDlg.saving) return;
    const typedName = String($('ed_m_name')?.value ?? '').trim();
    const fallbackName = String(draft.candidates[0]?.target_model || '').trim();
    const finalName = typedName || fallbackName;
    if (!finalName) return toast('请填写对外模型名，或先添加一个来源', 'warn');
    if (draft.candidates.length === 0) return toast('请至少添加一个来源', 'warn');
    const timeout = $('ed_route_timeout');
    if (timeout && !timeout.checkValidity()) {
      timeout.reportValidity();
      return;
    }
    if (edDlg.creating) {
      syncRouteSave();
      if ($('btnSaveEditModel').disabled) return;
      if (typedName === '__proto__') return toast('请换一个对外模型名', 'warn');
      if (routeNameTaken(typedName)) return toast('已存在同名模型或路由，请换个名称', 'warn');
      normCands(draft.candidates);
      const current = state.config;
      const next = { ...current, agent_models: { ...current?.agent_models, [typedName]: draft } };
      state.config = next;
      edDlg.saving = true;
      syncRouteSave();
      const ok = await persistConfig('已创建路由');
      edDlg.saving = false;
      syncRouteSave();
      if (ok) {
        closeDialog('modelEditDialog');
        flashModelRow(typedName);
      } else if (state.config === next) state.config = current;
      return;
    }

    state.config = state.config || { providers: {}, agent_models: {} };
    state.config.agent_models = state.config.agent_models || {};

    draft.enabled = draft.enabled !== false;
    normCands(draft.candidates);

    const renameToExisting = finalName !== orig && Boolean(state.config.agent_models[finalName]);
    if (renameToExisting) {
      // 同名合并：把这一条的来源并进已有那条（去重），老键删除。
      const group = state.config.agent_models[finalName];
      group.candidates = group.candidates || [];
      const added = draft.candidates.filter((c) => !group.candidates.some((g) => candKeyOf(g, finalName) === candKeyOf(c, finalName)));
      if (added.length === 0) {
        return toast(`${finalName} 已包含这些来源，没有新增`, 'warn');
      }
      for (const c of added) group.candidates.push(c);
      if (orig !== finalName) {
        delete state.config.agent_models[orig];
        if (state.config.kb_models) delete state.config.kb_models[orig];
      }
      const ok = await persistConfig(`已并入 ${finalName}（现有 ${group.candidates.length} 个来源）`, {
        scope: 'agent_models',
        key: finalName,
        value: group,
        removeKey: orig !== finalName ? orig : null,
      });
      if (ok) {
        closeDialog('modelEditDialog');
        flashModelRow(finalName);
      }
      return;
    }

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
    });
    edDlg.saving = false;
    if (ok) {
      closeDialog('modelEditDialog');
      flashModelRow(finalName);
    } else {
      // 没存上（冲突等）：回读服务端配置，弹框留着让操作者重试。
      await loadData();
    }
  }

  async function deleteEditModel() {
    if (edDlg.testing || edDlg.saving) return;
    const orig = edDlg.orig;
    if (!orig) return;
    const ok = await confirmDialog({
      title: '删除模型',
      message: `确定删除模型 ${orig} 吗？它的所有来源都会一起删除。`,
      confirmText: '删除',
    });
    if (!ok) return;
    delete state.config.agent_models[orig];
    // 同名旧 KB 通道必须一起走：留着它会在下一次配置往返时复活幽灵路由。
    if (state.config.kb_models) delete state.config.kb_models[orig];
    const saved = await persistConfig('模型已删除');
    if (saved) {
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
    $('hubRouteMessage').textContent = message || (conflict ? '本地已有同名配置，请换个名称。' : '');
    $('btnSaveHubRoute').disabled = Boolean(hubRouteBusy || !pickedHubRoute || !name || conflict);
  }

  async function openHubRouteDialog() {
    const request = ++hubRouteLoad;
    pickedHubRoute = '';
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
    if (!templates.length) return syncHubRouteSave('当前节点范围内暂无可用路由模板。');
    const eligible = templates.filter(([, route]) => route?.candidates?.length &&
      route.candidates.every((source) => manifest.providers[source?.provider]?.enabled === true));
    if (!eligible.length) return syncHubRouteSave('Hub 暂未提供可用的供应商状态，请检查 Hub 版本。');
    const routes = new Map(eligible);
    const picker = makePillSelect({
      ariaLabel: 'Hub 模板', placeholder: '选择路由模板', searchable: true, searchPlaceholder: '搜索路由模板',
      options: [...routes.keys()].sort().map((value) => ({ value, label: value })),
      onChange(name) {
        pickedHubRoute = name;
        $('hubRouteName').value = name;
        const route = routes.get(name);
        const preview = $('hubRoutePreview');
        const sources = ce('div');
        sources.className = 'gcard';
        for (const source of route.candidates) {
          sources.append(listRow({ title: eh(source.target_model || name), sub: eh(
            [manifest.providers[source.provider]?.name || source.provider, source.key_label || '任一可用 Key'].join(' · ')) }));
        }
        const caption = ce('p');
        caption.className = 'text-xs text-muted';
        caption.textContent = `${strategyLabel(route.routing_strategy) || '跟随 Full 默认策略'} · ${route.candidates.length} 个来源`;
        preview.replaceChildren(caption, sources);
        syncHubRouteSave();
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
        toast('已从 Hub 导入路由', 'ok');
        flashModelRow(result.name);
      } else {
        message = ({
          route_exists: '本地已有同名配置，请换个名称。',
          version_conflict: '本地配置刚刚更新，请重试。',
          template_unavailable: '模板已不可用，请关闭后重新读取。',
          source_unavailable: `来源不可用：${[result.provider, result.key_label].filter(Boolean).join(' / ')}`,
        })[result?.error] || '导入失败，请检查 Hub 连接后重试。';
        if (result?.error === 'route_exists' || result?.error === 'version_conflict') await loadData();
      }
    } catch (_) {
      message = '导入失败，请检查 Hub 连接后重试。';
    } finally {
      hubRouteBusy = false;
      syncHubRouteSave(message);
    }
  }

  function setupModelsPage() {
    if (!isHubMode()) {
      toggle('btnNewRoute', true);
      toggle('btnImportHubRoute', true);
      clk($('btnNewRoute'), () => openModelEditDialog('', true));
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

    // 旧的拆包遗留：providers.js 的 setupCreationForms() 还给 #btnAddModel
    // 挂着列表内联 create 编辑器的接线。添加模型已经迁进弹框，用捕获阶段
    // 监听把点击接过来，旧的 target 阶段监听不再触发。
    document.addEventListener('click', (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('#btnAddModel') : null;
      if (!btn) return;
      ev.stopPropagation();
      state.creatingModel = false;
      state.activeEditorKey = null;
      openAddModelDialog();
    }, true);

    // Esc 关弹框（有改动先确认）。统一确认框开着时不动，让 overview 的
    // 全局 Esc 处理它。np-panel 等内层浮层自带 stopPropagation。
    // 本监听先于 overview 的全局 Esc 注册执行：确认框必须在同一个事件
    // 处理完之后再开（setTimeout 0），否则它刚打开就被全局处理器按「取消」
    // settle 掉，Esc 永远关不掉有改动的弹框。
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const confirmDlg = $('confirmDialog');
      if (confirmDlg && !confirmDlg.hidden) return;
      const edDlgEl = $('modelEditDialog');
      const addDlgEl = $('addModelDialog');
      if (edDlgEl && !edDlgEl.hidden) {
        setTimeout(() => requestCloseEditDialog(), 0);
        return;
      }
      if (addDlgEl && !addDlgEl.hidden) setTimeout(() => requestCloseAddDialog(), 0);
    });
  }

  window.addEventListener('DOMContentLoaded', setupModelsPage);

  function templateRouteMissingKeyLabels(mName, tpl, localProviders) {
    const cands = Array.isArray(tpl?.candidates) ? tpl.candidates : [];
    const missing = new Set();
    for (const c of cands) {
      const lbl = String(c?.key_label || '').trim();
      if (!lbl) continue; // 空 = 展开该供应商全部启用 Key
      const keys = localProviders[c?.provider]?.api_keys || [];
      const hasKey = keys.some((k) => k && (k.label === lbl || k.id === lbl));
      if (!hasKey) missing.add(`${c.provider}:${lbl}`);
    }
    return [...missing];
  }
