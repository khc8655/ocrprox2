// providers.js — 供应商页（v2）：列表分组 + 筛选芯片 + Key 健康条，编辑与新增
// 都走弹框（详情 = 宽弹框，新增 = 预设网格弹框）；另含页签切换、启动数据加载、
// 中枢概览、最近请求汇总等跨页接驳（按原文件行序落位）。
  function setupCreationForms() {
    // 页头「添加供应商」：开新增弹框；弹框开着时按钮变「收起」= 再次点击关闭
    // （有改动先确认）。详情弹框开着时先关它，同一时刻只有一个弹框。
    clk($('btnAddProvider'), async () => {
      if (state.creatingProvider) {
        await requestCloseAddProviderDialog();
        return;
      }
      const pd = $('providerDialog');
      if (pd && !pd.hidden) {
        const closed = await requestCloseProviderDialog();
        if (!closed) return;
      }
      closeOtherCreateEditors('providers');
      state.creatingProvider = true;
      state.activeEditorKey = null;
      renderProvidersList();
      // Force a reload so hub-side key/template changes since page load are visible.
      await loadVaultManifest({ force: true });
      if (($('newProvSource')?.value || '') === 'vault') renderVaultProviderPicks();
    });

    clk($('btnAddModel'), () => {
      if (state.creatingModel) {
        closeCreateEditor('models');
        return;
      }
      closeOtherCreateEditors('models');
      state.creatingModel = true;
      state.activeEditorKey = null;
      renderModelsList();
    });

    // 两个弹框的右上角 ✕ 与遮罩点击都走注册的关闭动作（closeDialogById 会调它）：
    // 有改动先 confirmDialog 确认，不直接丢。
    clk($('btnCloseProviderDialog'), () => { requestCloseProviderDialog(); });
    registerDialog('providerDialog', () => { requestCloseProviderDialog(); });
    clk($('btnCloseAddProvider'), () => { requestCloseAddProviderDialog(); });
    registerDialog('addProviderDialog', () => { requestCloseAddProviderDialog(); });
  }

  // 页头「添加供应商」按钮与新增弹框互斥：弹框开着时变「收起」且去掉主按钮样式
  // （单区域单主 CTA）。renderProvidersList 与弹框同步路径都调它。
  function syncAddButton() {
    const addBtn = $('btnAddProvider');
    if (!addBtn) return;
    addBtn.classList.toggle('btn--primary', !state.creatingProvider);
    addBtn.textContent = state.creatingProvider ? '收起' : '添加供应商';
  }

  // =====================================================================
  // 供应商详情弹框（组件 6 · 宽弹框 --dialog-w-wide）
  // state.activeEditorKey = 'p_<id>' 仍然表示「详情弹框为谁开着」：Esc / 切页签
  // 的全局接线不用改，renderProvidersList 末尾的 syncProviderDialogs() 负责把
  // state 与弹框 DOM 对齐。
  // =====================================================================

  // 脏检查：弹框打开时抓一份「表单值 + Key 结构」快照，关闭前对比。
  // last_test 等测试结论不算改动（测试不是编辑）；Key 增删 / 开关 / 权重算。
  function providerDialogSnapJson(pId, p) {
    const g = (id) => { const el = $(id); return el ? String(el.value ?? '') : ''; };
    return JSON.stringify([
      g(`ed_p_name_${pId}`),
      g(`ed_p_base_${pId}`),
      g(`ed_p_preset_${pId}`),
      ...providerAdvancedValues(`ed_p_${pId}`),
      String(p.enabled !== false),
      (p.api_keys || []).map((k) => [k.label || '', k.enabled !== false, k.weight || 1].join('~')).join('|'),
    ]);
  }

  let providerDialogSnapVal = '';
  // 打开弹框时的供应商深拷贝：「放弃修改」时还原内存里的对象，否则被否决的
  // 改动（如 Key 开关）还留在 state.config 上，下一次保存会被一起带出去。
  let providerDialogBackup = null;
  let providerCloseConfirming = false;
  let addCloseConfirming = false;

  // 放弃修改：把打开时的快照还原回 state.config（保存失败后重开也用它兜底）。
  function restoreProviderDialogBackup() {
    if (!providerDialogBackup) return;
    const cur = state.config?.providers?.[providerDialogBackup.pId];
    if (cur) Object.assign(cur, JSON.parse(JSON.stringify(providerDialogBackup.data)));
    providerDialogBackup = null;
    providerDialogSnapVal = '';
  }

  function providerDialogDirty() {
    const dlg = $('providerDialog');
    const pId = dlg && !dlg.hidden ? (dlg.dataset.providerId || '') : '';
    if (!pId) return false;
    const p = state.config?.providers?.[pId];
    if (!p) return false;
    return providerDialogSnapJson(pId, p) !== providerDialogSnapVal;
  }

  function storeProviderDialogSnap() {
    const dlg = $('providerDialog');
    const pId = dlg && !dlg.hidden ? (dlg.dataset.providerId || '') : '';
    const p = pId ? state.config?.providers?.[pId] : null;
    providerDialogSnapVal = pId && p ? providerDialogSnapJson(pId, p) : '';
  }

  // 关闭详情弹框（✕ / 遮罩 / 取消 / 页头「收起」共用）：有改动先确认。
  // 返回 Promise<boolean>：true = 已关闭。
  function requestCloseProviderDialog() {
    const dlg = $('providerDialog');
    if (!dlg || dlg.hidden) return Promise.resolve(true);
    const pId = dlg.dataset.providerId || '';
    const finish = (discardChanges) => {
      if (discardChanges) restoreProviderDialogBackup();
      providerDialogBackup = null;
      state.activeEditorKey = null;
      dlg.dataset.providerId = '';
      closeDialog(dlg);
      renderProvidersList();
      return true;
    };
    if (!providerDialogDirty()) return Promise.resolve(finish(false));
    if (providerCloseConfirming) return Promise.resolve(false);
    providerCloseConfirming = true;
    return confirmDialog({
      title: '放弃未保存的修改？',
      message: `供应商 ${pId} 的弹框里有未保存的修改，关闭后将一起丢弃。`,
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    }).then((ok) => {
      providerCloseConfirming = false;
      return ok ? finish(true) : false;
    });
  }

  // 详情弹框与 state 对齐（renderProvidersList 末尾调用）：
  //  - activeEditorKey 指向某供应商 → 没开就构建打开，开着就只刷新 Key 表；
  //  - activeEditorKey 已清但弹框还开着（Esc / 切页签走的全局接线）→ 本页签上
  //    有改动先确认；不在本页签（切走了）按旧行为静默收掉。
  function syncDetailDialog() {
    const dlg = $('providerDialog');
    if (!dlg) return;
    const key = String(state.activeEditorKey || '');
    const wantId = key.startsWith('p_') ? key.slice(2) : '';
    const openId = !dlg.hidden ? (dlg.dataset.providerId || '') : '';
    if (wantId && wantId === openId) { refreshProviderDialogKeys(wantId); return; }
    if (wantId) { buildProviderDialog(wantId); return; }
    if (!openId) return;
    if (providerCloseConfirming) return;
    if (state.activeTab !== 'providers' || !providerDialogDirty()) {
      dlg.dataset.providerId = '';
      closeDialog(dlg);
      return;
    }
    providerCloseConfirming = true;
    state.activeEditorKey = `p_${openId}`;
    confirmDialog({
      title: '放弃未保存的修改？',
      message: `供应商 ${openId} 的弹框里有未保存的修改，关闭后将一起丢弃。`,
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    }).then((ok) => {
      providerCloseConfirming = false;
      if (ok && state.activeEditorKey === `p_${openId}`) {
        restoreProviderDialogBackup();
        providerDialogBackup = null;
        state.activeEditorKey = null;
        dlg.dataset.providerId = '';
        closeDialog(dlg);
        renderProvidersList();
      }
    });
  }

  // 新增弹框与 state.creatingProvider 对齐（同上）。
  function syncAddDialog() {
    const dlg = $('addProviderDialog');
    if (!dlg) return;
    if (state.creatingProvider) {
      if (dlg.hidden) buildAddProviderDialog();
      return;
    }
    if (dlg.hidden) return;
    if (addCloseConfirming) return;
    if (state.activeTab !== 'providers' || !addProviderDialogDirty()) {
      closeDialog(dlg);
      return;
    }
    addCloseConfirming = true;
    state.creatingProvider = true;
    syncAddButton();
    confirmDialog({
      title: '放弃未保存的内容？',
      message: '添加供应商弹框里已经填了内容，关闭后将一起丢弃。',
      confirmText: '放弃',
      cancelText: '继续填写',
      danger: true,
    }).then((ok) => {
      addCloseConfirming = false;
      if (ok) {
        state.creatingProvider = false;
        closeDialog(dlg);
        renderProvidersList();
      }
    });
  }

  function addProviderDialogDirty() {
    const dlg = $('addProviderDialog');
    if (!dlg || dlg.hidden) return false;
    const g = (id) => ($(id)?.value || '').trim();
    return Boolean(g('newProvName') || g('newProvBaseUrl') || g('newProvApiKey') ||
      g('curlPasteInput') || providerAdvancedValues('add_p').some((value) => value && value !== '0'));
  }

  function requestCloseAddProviderDialog() {
    const dlg = $('addProviderDialog');
    if (!dlg || dlg.hidden) return Promise.resolve(true);
    const finish = () => {
      state.creatingProvider = false;
      closeDialog(dlg);
      renderProvidersList();
      return true;
    };
    if (!addProviderDialogDirty()) return Promise.resolve(finish());
    if (addCloseConfirming) return Promise.resolve(false);
    addCloseConfirming = true;
    return confirmDialog({
      title: '放弃未保存的内容？',
      message: '添加供应商弹框里已经填了内容，关闭后将一起丢弃。',
      confirmText: '放弃',
      cancelText: '继续填写',
      danger: true,
    }).then((ok) => {
      addCloseConfirming = false;
      return ok ? finish() : false;
    });
  }

  function syncProviderDialogs() {
    syncDetailDialog();
    syncAddDialog();
  }

  // 构建详情弹框（宽弹框）：头 = logo + 名称 + 地址；体 = 启用 / 预设 / 接口地址
  // → Key 池表格 → 粘贴行 → （中枢补拉 / OAuth）→「高级设置」折叠；
  // 尾 = 左「删除供应商」（中枢托管另有「重新拉取」），右「取消 / 保存」。
  function buildProviderDialog(pId) {
    const p = state.config?.providers?.[pId];
    const dlg = $('providerDialog');
    if (!dlg) return;
    if (!p || typeof p !== 'object') {
      // 供应商已不存在（被别处删除 / 配置回读）：直接收掉，别留空壳。
      state.activeEditorKey = null;
      dlg.dataset.providerId = '';
      providerDialogBackup = null;
      closeDialog(dlg);
      return;
    }
    dlg.dataset.providerId = pId;
    // 深拷贝留作「放弃修改」的还原底片（见 restoreProviderDialogBackup）。
    providerDialogBackup = { pId, data: JSON.parse(JSON.stringify(p)) };
    const isVaultProv = !isHubMode() && p.origin === 'vault';
    const presetId = providerPresetId(p);
    const meta = presetId ? presetMetaForProvider(p, presetId) : null;
    const head = $('providerDialogHead');
    if (head) {
      head.innerHTML = `${window.renderBrandIcon ? window.renderBrandIcon(p.name || pId, { off: p.enabled === false }) : ''}`
        + `<h2 class="dialog-title">${eh(p.name || pId)}</h2>`;
    }
    const body = $('providerDialogBody');
    if (!body) return;

    // Hub 是预设的权威端：详情弹框里可改绑定（含「自定义（不绑定）」）；Full 只读。
    const presetEditable = !isVaultProv;
    const version = effectivePresetVersion(p, meta);
    const update = state.presetUpdateFlags[pId];
    const mainAnthropic = Boolean(p.anthropic_base_url || meta?.anthropic_base_url);
    const scheme = protoLabel(p.api_type || meta?.api_type);
    const versionDate = version && version === meta?.version ? meta.updated_at : '';
    const baseDefault = meta?.base_url || '';
    const antDefault = meta?.anthropic_base_url || '';
    const allowAuth = !p.preset_id || Boolean(p.adapter_rules);
    // 中枢清单里的规则指纹与本地不一致 → 提示重新拉取。
    const manifestProv = isVaultProv ? vaultManifestProviders()[pId] || null : null;
    const ruleHashDrift = Boolean(
      manifestProv && manifestProv.rule_hash && p.rule_hash && manifestProv.rule_hash !== p.rule_hash
    );
    const showOAuth = Boolean(window.HOST.capabilities.oauthLogin && !isVaultProv
      && String(p.preset_id || pId || '').toLowerCase().startsWith('minimax'));
    const lockAttr = isVaultProv ? ' disabled' : '';

    body.innerHTML = `
      ${isVaultProv ? `<div class="notice-strip mb-2"><span>中枢托管供应商：名称、接口地址与适配规则由中枢统一管理（只读）。如需修改请在中枢操作后点「重新拉取」。</span></div>${ruleHashDrift ? '<div class="notice-strip notice-strip--warn mb-2"><span>中枢规则已更新：本地与中枢清单不一致，请点「重新拉取」同步。</span></div>' : ''}` : ''}
      <div class="form-2col dialog-fields">
        <label>启用</label><div id="ed_p_enable_slot"></div>
        <label for="ed_p_name_${pId}">名称</label><div><input class="input" id="ed_p_name_${pId}" value="${eh(p.name || pId)}"${lockAttr}></div>
        <label>适配</label><div>
          <div class="fields">
            <div id="ed_p_preset_slot_${pId}"></div>
            ${!presetEditable ? `<span class="pill">${eh(meta?.label || presetId || '通用')}</span>` : ''}
            ${version ? `<span class="pill">v${eh(version)}</span>` : ''}
            ${update ? `<button class="btn btn--sm" type="button" id="btn_update_preset_${pId}">更新预设${typeof update === 'string' ? `至 v${eh(update)}` : ''}</button>` : ''}
          </div>
          ${presetId ? `<div class="text-xs text-muted mt-1">${eh(presetId)}${versionDate ? ` · ${eh(versionDate)}` : ''}</div>` : '<div class="text-xs text-muted mt-1">使用当前接口配置转发</div>'}
        </div>
        <label for="ed_p_base_${pId}">${eh(scheme)} 地址</label><div class="input-row"><input class="input input--code" id="ed_p_base_${pId}" value="${eh(p.base_url || '')}" placeholder="${eh(baseDefault || 'https://api.example.com/v1')}"${lockAttr}><button class="btn btn--sm" id="btn_base_default_${pId}" type="button" title="重置为预设默认"${baseDefault ? '' : ' disabled'}${lockAttr}>默认</button></div>
        ${mainAnthropic ? providerAnthropicInput(`ed_p_${pId}`, p, antDefault, lockAttr) : ''}
        <div class="dlg-secline"><span id="pKeysSectionHead">Key 池</span><span class="fields">${isHubMode() ? '' : `<button class="btn btn--sm" id="btn_batch_test_keys_${pId}" type="button" title="逐把校验上游凭据">全部校验</button>`}<button class="btn btn--sm" id="btn_oauth_start_${pId}" type="button" ${showOAuth ? '' : 'hidden'}>OAuth 扫码登录</button></span></div>
        <div class="col-full">
          <div class="klist">
            <div id="p_keys_tbody_${pId}"></div>
            <div class="kadd">
              <input class="input kadd-lbl" id="new_key_lbl_${pId}" placeholder="标签（可选）">
              <textarea class="textarea kadd-val input--code privacy-mask" id="new_key_val_${pId}" rows="1" aria-label="API Key" placeholder="一行一把"></textarea>
              <button class="btn" id="btn_add_key_${pId}" type="button">添加</button>
            </div>
          </div>
        </div>
        ${isVaultProv ? `
        <div class="col-full">
          <div class="section-bar"><span class="form-label">从中枢添加 Key（本地缺失的标签）</span><div class="fields"><button class="btn btn--sm" id="btn_vault_add_keys_${pId}" type="button">从中枢添加</button></div></div>
          <div class="probe-pills-wrap hidden" id="vault_keys_pick_${pId}" hidden></div>
          <div class="form-actions hidden" id="vault_keys_actions_${pId}" hidden><button class="btn btn--sm btn--primary" id="btn_vault_fetch_keys_${pId}" type="button">拉取所选 Key</button></div>
        </div>` : ''}
        <div class="col-full snippet-box hidden" id="oauth_box_${pId}" hidden>
          <div class="snippet-header"><span class="form-label">MiniMax OAuth 设备授权码:</span><span class="pill pill--amber" id="oauth_status_${pId}">等待扫码...</span></div>
          <div class="text-sm mt-1">请点击访问：<a id="oauth_link_${pId}" target="_blank" rel="noopener noreferrer" class="tabular"></a> 并在页面中输入验证码：<strong class="tabular" id="oauth_code_${pId}"></strong></div>
        </div>
        ${providerAdaptationContent(p, meta)}
        ${providerAdvanced(`ed_p_${pId}`, p, { disabled: isVaultProv, allowAuth, id: pId, antDefault, mainAnthropic })}
      </div>`;

    const presetSlot = $(`ed_p_preset_slot_${pId}`);
    if (presetSlot && presetEditable) {
      const curPreset = presetId || 'custom';
      const options = [{ value: 'custom', label: '通用 · 套用预设…' }].concat(
        Object.values(PRESETS_META).map((m) => ({ value: m.id, label: m.label, meta: m.preset_id || m.id })));
      if (!options.some((option) => option.value === curPreset)) options.push({ value: curPreset, label: curPreset });
      presetSlot.appendChild(makePillSelect({
        id: `ed_p_preset_${pId}`, options, value: curPreset, ariaLabel: '套用预设', searchable: true,
      }).el);
    }

    mountProviderAdvanced(`ed_p_${pId}`, p, isVaultProv);

    const footLeft = $('providerDialogFootLeft');
    if (footLeft) {
      footLeft.innerHTML = `<button class="btn btn--ghost btn--danger" id="btn_del_prov_${pId}" type="button">删除供应商</button>${isVaultProv ? `<button class="btn" id="btn_refetch_prov_${pId}" type="button">重新拉取</button>` : ''}`;
    }
    const footRight = $('providerDialogFootRight');
    if (footRight) {
      // 中枢托管供应商没有「保存」（中枢是权威），本地 Key 的增删改即时落盘。
      const canAddModel = p.enabled !== false && (p.api_keys || []).some((key) => key?.enabled !== false && key);
      const next = canAddModel ? `<button class="btn" type="button" id="btn_add_model_${pId}"${state.verifyingProvider === pId ? ' disabled' : ''}>添加模型</button>` : '';
      footRight.innerHTML = next + `<button class="btn btn--ghost" id="btn_cancel_prov_${pId}" type="button">取消</button>${isVaultProv ? '' : `<button class="btn btn--primary" id="btn_save_prov_${pId}" type="button">保存</button>`}`;
    }

    // 顶部「启用」开关：关掉 = enabled:false，重新打开删掉字段（与旧配置形状一致）。
    const enableSlot = $('ed_p_enable_slot');
    if (enableSlot) {
      enableSlot.appendChild(makeSwitch({
        on: p.enabled !== false,
        disabled: isVaultProv,
        label: '启用这个供应商',
        onChange: (next) => {
          if (next) delete p.enabled;
          else p.enabled = false;
        },
      }));
    }

    // 先开弹框再填 Key 表 / 抓快照：两处都以「弹框可见」为前置（dataset 对上、
    // hidden 为假），关着的时候调用会被守卫直接跳过。
    openDialog(dlg, { focus: 'btnCloseProviderDialog' });
    buildProviderKeyTable(pId, p);
    wireProviderDialog(pId, p, { isVaultProv, baseDefault, showOAuth, allowAuth });
    storeProviderDialogSnap();
  }

  // Key 池表格：行 + 节标题计数。只重建 tbody 与标题，表单字段与「全部校验」
  // 按钮不动（批量校验的进度不被重绘冲掉）。
  function buildProviderKeyTable(pId, p) {
    const dlg = $('providerDialog');
    if (!dlg || dlg.hidden || dlg.dataset.providerId !== pId) return;
    const keys = p.api_keys || [];
    const okCount = keys.filter((k) => k?.enabled !== false && keyHealthFlag(k) === true).length;
    const headEl = $('pKeysSectionHead');
    if (headEl) {
      headEl.textContent = isHubMode()
        ? `Key 池 · ${keys.length} 把`
        : `Key 池 · ${keys.length} 把${keys.length ? `，${okCount} 把校验通过` : ''}`;
    }
    const tbody = $(`p_keys_tbody_${pId}`);
    if (!tbody) return;
    const isVaultProv = !isHubMode() && p.origin === 'vault';
    tbody.innerHTML = '';
    keys.forEach((k, idx) => tbody.appendChild(buildProviderKeyRow(pId, p, k, idx, isVaultProv)));
  }

  // 刷新打开中的详情弹框（列表因保存 / 测试 / 冷却变化重绘时调用）。
  function refreshProviderDialogKeys(pId) {
    const dlg = $('providerDialog');
    if (!dlg || dlg.hidden || dlg.dataset.providerId !== pId) return;
    const p = state.config?.providers?.[pId];
    if (!p) {
      state.activeEditorKey = null;
      dlg.dataset.providerId = '';
      closeDialog(dlg);
      return;
    }
    buildProviderKeyTable(pId, p);
  }

  // Key 行（.krow）：启用开关 / 标签+掩码+被引用数（无权重框，v2.1 §1.8）/
  // 状态+最近测试时间（冷却中在状态下方给「立即解除」）/ 测试 +「⋯」菜单。
  function buildProviderKeyRow(pId, p, k, idx, isVaultProv) {
    const row = ce('div');
    // Hub 端不做任何 Key 探测：很多供应商从边缘网络连不过去，探活/测试结论没有
    // 参考价值，反而制造「需要处理」。所以 Key 行只留「启用 / 标签 / 动作」。
    const probeFree = isHubMode();
    row.className = probeFree ? 'krow krow--plain' : 'krow';
    const keyLabel = k.label || k.id || `key-${idx}`;
    const cdInfo = findKeyCooldown(pId, k, idx);
    // 归属只看 Key 自身的 origin（缺失时回落到供应商 origin）：中枢托管供应商
    // 允许本地 Key 与中枢 Key 共存（约定 C）。Hub 控制台的 Key 一律是中枢的。
    const keyOrigin = String(k.origin || '').trim().toLowerCase()
      || (isHubMode() || p.origin === 'vault' ? 'vault' : 'local');
    const vaultKey = !isHubMode() && keyOrigin === 'vault';
    const keyIsVault = isHubMode() || keyOrigin === 'vault';
    const refs = routesUsingKey(pId, keyLabel);

    row.innerHTML = `
      <span class="k-enable-cell"></span>
      <div>
        <div class="krow-n">
          <span>${eh(keyLabel)}</span>
          ${k.auth_type === 'oauth_device' ? '<span class="pill pill--accent">OAuth</span>' : ''}
          ${!isHubMode() ? `<span class="text-xs text-muted">${keyIsVault ? '中枢' : '本地'}</span>` : ''}
        </div>
        <div class="krow-s">
          ${renderKeyCell(k, vaultKey, idx)}
          <span>· ${refs.length ? `用于 ${refs.length} 个模型` : '未被引用'}</span>
        </div>
      </div>
      ${probeFree ? '' : `<div class="krow-st k-status-cell">${keyStatusCellHtml(k, cdInfo.sec, cdInfo.target)}</div>`}
      <div class="krow-a">
        ${probeFree ? '' : '<button class="btn btn--sm btn--ghost btn_test_k" type="button" title="校验这把上游凭据">校验</button>'}
        <span class="key-menu-slot"></span>
      </div>
    `;
    row.dataset.keyIdx = String(idx);
    row.dataset.cdSec = String(cdInfo.sec);
    row.dataset.cdTarget = cdInfo.target || '';

    // 启用开关：中枢下发的 Key 只读；禁用被引用的 Key 前先确认（旧约定保留）。
    const sw = makeSwitch({
      on: k.enabled !== false,
      disabled: vaultKey,
      label: `启用 Key ${keyLabel}`,
      onChange: async (next) => {
        if (!next) {
          const refsNow = routesUsingKey(pId, keyLabel);
          if (refsNow.length > 0) {
            const ok = await confirmDialog({
              title: '禁用正在被引用的 Key',
              message: `Key [${keyLabel}] 正被以下路由引用：\n${refsNow.join('\n')}\n\n禁用后这些路由将没有可用 Key，请求可能返回 503。仍要禁用？`,
              confirmText: '仍要禁用',
            });
            if (!ok) {
              sw.setAttribute('aria-checked', 'true');
              return;
            }
          }
        }
        k.enabled = next;
        // 中枢托管供应商没有「保存」按钮：本地 Key 的开关要立即落盘（约定 C）。
        if (isVaultProv) persistConfig(`已${next ? '启用' : '禁用'}本地 Key [${keyLabel}]`).then(() => storeProviderDialogSnap());
        else renderProvidersList();
      },
    });
    row.querySelector('.k-enable-cell')?.appendChild(sw);

    clk(row.querySelector('.btn_test_k'), (e) => checkProviderKey(pId, k, keyLabel, e.currentTarget));

    // 「⋯」菜单：解除冷却 / 删除此 Key。
    const menuSlot = row.querySelector('.key-menu-slot');
    if (menuSlot) {
      const menuItems = [];
      if (!probeFree) {
        menuItems.push({
          label: '解除冷却',
          cls: 'btn_clear_k_cd',
          title: '立即解除此 Key 的冷却',
          danger: true,
          onClick: () => clearSingleCooldown(cdInfo.target),
        });
      }
      menuItems.push({
        label: '删除此 Key',
        cls: 'btn_del_k',
        danger: true,
        onClick: async () => {
          const refsNow = routesUsingKey(pId, keyLabel);
          if (refsNow.length > 0) {
            const ok = await confirmDialog({
              title: '删除正在被引用的 Key',
              message: `Key [${keyLabel}] 正被以下路由引用：\n${refsNow.join('\n')}\n\n删除后这些路由将没有可用 Key，请求可能返回 503。仍要删除？`,
              confirmText: '仍要删除',
            });
            if (!ok) return;
          }
          p.api_keys.splice(idx, 1);
          if (isVaultProv || (!isHubMode() && k.origin === 'vault')) {
            // Vault 供应商没有「保存」：删除必须立即落盘。中枢副本不受影响。
            const saved = await persistConfig(`本地已删除 Key [${keyLabel}]（中枢不受影响，可经「从中枢添加」或「重新拉取」恢复）`);
            if (saved) storeProviderDialogSnap();
          } else {
            renderProvidersList();
          }
        },
      });
      menuSlot.appendChild(buildMenu(menuItems, { label: `Key ${keyLabel} 的更多操作` }));
    }
    return row;
  }

  // 一把 Key 的状态列 HTML。冷却中的 Key 在时间旁给「立即解除」链接；有最近测试结论时给一行相对时间。
  function keyStatusCellHtml(k, cooldownSec, cdTarget) {
    const st = keyStatusView(k, cooldownSec);
    let html = `<span class="fields" title="${eh(st.title)}"><span class="dot ${st.dot}"></span><span class="text-xs">${eh(st.word)}</span></span>`;
    if (cooldownSec > 0) {
      html += `<div class="krow-s"><span>${eh(formatCooldown(cooldownSec))}后恢复 · </span><button class="text-link btn_clear_k_cd_inline" data-cd-target="${eh(cdTarget || '')}" type="button" title="到期前手动恢复调度">立即解除</button></div>`;
    } else {
      const testedAt = k?.last_test?.verdict && k.last_test.at ? fmtTime(k.last_test.at) : '';
      if (testedAt) {
        html += `<div class="krow-s">${eh(testedAt)}校验</div>`;
      }
    }
    return html;
  }

  const REASON_HUMAN = {
    auth_invalid: 'Key 无效或已过期',
    models_unsupported: '上游未提供模型列表接口',
    models_forbidden: '上游拒绝访问模型列表',
    quota_exhausted: '余额或配额耗尽',
    rate_limited: '上游暂时限流',
    network: '网络不通',
    timeout: '超时无响应',
    upstream_error: '上游报错',
    bad_response: '上游未返回模型列表',
  };

  function reasonWord(reason) {
    return REASON_HUMAN[reason] || '校验未完成';
  }

  function keyStatusView(k, cooldownSec) {
    if (cooldownSec > 0) {
      return { dot: 'dot--warn', word: `冷却 ${formatCooldown(cooldownSec)}`, title: `冷却 ${formatCooldown(cooldownSec)}（到期后自动恢复）` };
    }
    const lt = k.last_test;
    if (lt?.verdict === 'valid') {
      return { dot: 'dot--ok', word: `校验通过 · ${lt.latency_ms}ms`, title: '上游模型列表接受此 Key' };
    }
    if (lt?.verdict === 'invalid' || lt?.verdict === 'unknown') {
      return {
        dot: lt.verdict === 'invalid' ? 'dot--err' : 'dot--warn',
        word: lt.verdict === 'invalid' ? reasonWord(lt.reason) : `无法确认 · ${reasonWord(lt.reason)}`,
        title: [lt.error || reasonWord(lt.reason), lt.status ? `HTTP ${lt.status}` : '', lt.at ? fmtTime(lt.at) : ''].filter(Boolean).join(' · '),
      };
    }
    return { dot: 'dot--warn', word: '未校验', title: '尚未校验凭据' };
  }

  // 详情弹框的事件接线（buildProviderDialog 只出结构）。
  function wireProviderDialog(pId, p, ctx) {
    const isVaultProv = ctx.isVaultProv;
    const body = $('providerDialogBody');
    if (!body) return;
    const q = makeScopedQuery(body);

    const syncDraftFields = (target) => {
      const t = target || p;
      if (q(`#ed_p_name_${pId}`)) t.name = q(`#ed_p_name_${pId}`).value.trim();
      // 接口地址非空 = 有 OpenAI 兼容端点；清空 = 不再走这个端点。
      if (q(`#ed_p_base_${pId}`)) {
        const base = q(`#ed_p_base_${pId}`).value.trim();
        if (base) t.base_url = base;
        else delete t.base_url;
      }
    };

    // --- Key 表格的行内委托：掩码显隐 + 冷却「立即解除」 ---
    const tbody = q(`#p_keys_tbody_${pId}`);
    if (tbody) {
      tbody.addEventListener('click', (ev) => {
        const reveal = ev.target instanceof Element ? ev.target.closest('.btn_reveal_key') : null;
        if (reveal) {
          ev.stopPropagation();
          const code = byIdIn(tbody, reveal.dataset.target);
          if (!code) return;
          const masked = code.dataset.masked === '1';
          if (masked) {
            code.textContent = code.dataset.full || code.textContent;
            code.dataset.masked = '0';
            reveal.textContent = '隐藏';
          } else {
            code.textContent = code.dataset.mask || code.textContent;
            code.dataset.masked = '1';
            reveal.textContent = '显示';
          }
          return;
        }
        const cdBtn = ev.target instanceof Element ? ev.target.closest('.btn_clear_k_cd_inline') : null;
        if (cdBtn && cdBtn.dataset.cdTarget) {
          ev.stopPropagation();
          clearSingleCooldown(cdBtn.dataset.cdTarget);
        }
      });
    }

    // 批量校验：进度写进按钮 + 每把结论落盘后重画状态列（详见 checkProviderKeys）。
    clk(q(`#btn_batch_test_keys_${pId}`), (e) => {
      checkProviderKeys(pId, e.currentTarget);
    });

    // OAuth Device Flow (MiniMax only, non-vault provider)
    const oauthBtn = q(`#btn_oauth_start_${pId}`);
    if (oauthBtn) {
      clk(oauthBtn, async () => {
        stopOAuthPolling();
        toast('正在发起 OAuth 设备登录请求...', 'info');
        try {
          const res = await window.HOST.startOAuth({ endpoint: 'https://api.minimax.chat/oauth/device/code' });
          if (res && (res.ok || res.device_code)) {
            const box = q(`#oauth_box_${pId}`);
            box.hidden = false;
            box.classList.remove('hidden');
            const link = q(`#oauth_link_${pId}`);
            const uri = String(res.verification_uri || 'https://api.minimax.chat').trim();
            if (/^https?:\/\//i.test(uri)) {
              link.href = uri;
            } else {
              link.removeAttribute('href');
            }
            link.textContent = uri || '前往授权页面';
            q(`#oauth_code_${pId}`).textContent = res.user_code || res.device_code;

            const intervalSec = (res.interval || 5) * 1000;
            state.oauthPollTimer = setInterval(async () => {
              try {
                const pollRes = await window.HOST.pollOAuth({
                  device_code: res.device_code,
                  endpoint: 'https://api.minimax.chat/oauth/token',
                });
                const tok = pollRes?.token && typeof pollRes.token === 'object' ? pollRes.token : pollRes;
                if (pollRes && pollRes.ok && tok && tok.access_token) {
                  stopOAuthPolling();
                  const stEl = q(`#oauth_status_${pId}`);
                  if (stEl) stEl.textContent = '授权成功！';
                  const cur = state.config?.providers?.[pId] || p;
                  cur.api_keys = cur.api_keys || [];
                  const expIn = Number(tok.expires_in) || 0;
                  cur.api_keys.push({
                    id: `k_oauth_${Date.now().toString(36)}`,
                    label: nextKeyLabel(cur.api_keys, 'oauth'),
                    key: tok.access_token,
                    enabled: true,
                    origin: 'local',
                    auth_type: 'oauth_device',
                    oauth_meta: {
                      provider: 'minimax',
                      refresh_token: tok.refresh_token || '',
                      expires_at: expIn > 0 ? Math.floor(Date.now() / 1000) + expIn : 0,
                    },
                  });
                  const saved = await persistConfig('OAuth 授权成功，密钥已保存');
                  if (saved) storeProviderDialogSnap();
                } else if (pollRes && pollRes.status === 'expired') {
                  stopOAuthPolling();
                  const stEl = q(`#oauth_status_${pId}`);
                  if (stEl) stEl.textContent = '授权已过期，请重试';
                }
              } catch (_) {}
            }, intervalSec);
            state.oauthExpireTimer = setTimeout(() => stopOAuthPolling(), (res.expires_in || 300) * 1000);
          } else {
            toast(res?.error || '发起 OAuth 失败', 'err');
          }
        } catch (e) {
          toast(e.message, 'err');
        }
      });
    }

    // 添加 Key：一行粘贴框，可一次多把（换行分隔）。
    const addKeyBtn = q(`#btn_add_key_${pId}`);
    if (addKeyBtn) {
      clk(addKeyBtn, () => {
        const lbl = q(`#new_key_lbl_${pId}`)?.value.trim() || '';
        const val = q(`#new_key_val_${pId}`)?.value.trim() || '';
        if (!val) return toast('请填写密钥内容', 'warn');
        // 中枢托管供应商上添加的一律是本地 Key（origin=local，可增删改）；
        // Hub 控制台加的 Key 归中枢（origin=vault）。
        const newOrigin = isVaultProv ? 'local' : (isHubMode() ? 'vault' : 'local');
        const parsed = parseMultiApiKeys(val, lbl, p.api_keys || [], newOrigin);
        if (parsed.error) return toast(parsed.error, 'warn');
        p.api_keys = p.api_keys || [];
        p.api_keys.push(...parsed.keys);
        if (isVaultProv) {
          persistConfig(`已在供应商 ${pId} 添加本地 Key（与中枢 Key 共存，互不影响）`).then((saved) => {
            if (saved) storeProviderDialogSnap();
          });
        } else {
          renderProvidersList();
        }
      });
    }

    // Vault provider: pull missing key labels from the hub manifest on demand.
    if (isVaultProv) {
      const pickBtn = q(`#btn_vault_add_keys_${pId}`);
      const pickBox = q(`#vault_keys_pick_${pId}`);
      const actionsBox = q(`#vault_keys_actions_${pId}`);
      const fetchBtn = q(`#btn_vault_fetch_keys_${pId}`);
      const pickedLabels = new Set();
      const hideActions = () => {
        if (actionsBox) {
          actionsBox.hidden = true;
          actionsBox.classList.add('hidden');
        }
      };
      const renderKeyPick = () => {
        if (!pickBox) return;
        pickBox.innerHTML = '';
        pickedLabels.clear();
        hideActions();
        const emptyMsg = (text) => {
          const empty = ce('span');
          empty.className = 'text-xs text-muted';
          empty.textContent = text;
          pickBox.appendChild(empty);
        };
        const manifestProv = vaultManifestProviders()[pId] || null;
        if (!manifestProv) {
          // 中枢清单加载失败最常见的原因是边缘接口偶发 545：重新加载必须就地可点。
          emptyMsg('中枢清单未加载（可能是中枢瞬时不可用）');
          const retry = ce('button');
          retry.type = 'button';
          retry.className = 'btn btn--sm';
          retry.textContent = '重新加载清单';
          clk(retry, async () => {
            retry.disabled = true;
            retry.textContent = '加载中…';
            try {
              await loadVaultManifest({ force: true });
              if (state.vaultManifest) {
                toast('中枢清单已加载', 'ok');
                renderKeyPick();
              } else {
                toast('仍然取不到中枢清单，请检查系统设置里的 Vault 连接', 'err');
                retry.disabled = false;
                retry.textContent = '重新加载清单';
              }
            } catch (e) {
              toast(`加载失败: ${scrubUiText(e.message)}`, 'err');
              retry.disabled = false;
              retry.textContent = '重新加载清单';
            }
          });
          pickBox.appendChild(retry);
          return;
        }
        const localLabels = new Set((p.api_keys || []).map((k) => k.label || k.id).filter(Boolean));
        const missing = (Array.isArray(manifestProv.keys) ? manifestProv.keys : []).filter((lbl) => !localLabels.has(lbl));
        if (missing.length === 0) {
          emptyMsg('中枢清单中没有本地缺失的 Key 标签');
          return;
        }
        for (const lbl of missing) {
          const pill = ce('button');
          pill.type = 'button';
          pill.className = 'probe-pill';
          pill.textContent = lbl;
          clk(pill, () => {
            if (pickedLabels.has(lbl)) pickedLabels.delete(lbl);
            else pickedLabels.add(lbl);
            pill.classList.toggle('probe-pill--managed', pickedLabels.has(lbl));
            if (actionsBox) {
              actionsBox.hidden = pickedLabels.size === 0;
              actionsBox.classList.toggle('hidden', pickedLabels.size === 0);
            }
          });
          pickBox.appendChild(pill);
        }
      };
      if (pickBtn && pickBox) {
        clk(pickBtn, () => {
          renderKeyPick();
          toggle(pickBox);
          if (pickBox.hidden) hideActions();
        });
      }
      if (fetchBtn) {
        clk(fetchBtn, async () => {
          if (pickedLabels.size === 0) return toast('请先勾选要补拉的 Key 标签', 'warn');
          fetchBtn.disabled = true;
          toast(`正在补拉 ${pickedLabels.size} 个 Key 标签...`, 'info');
          try {
            const res = await window.HOST.fetchVaultCredentials(pId, undefined, undefined, undefined, [...pickedLabels]);
            if (res && res.ok) {
              toast(`已补拉 ${pickedLabels.size} 个 Key 标签`, 'ok');
              await loadData();
            } else {
              toast(`补拉失败: ${scrubUiText(res?.error || '请求未成功')}`, 'err');
            }
          } catch (e) {
            toast(`补拉异常: ${e.message}`, 'err');
          } finally {
            fetchBtn.disabled = false;
            if (pickBox) {
              pickBox.hidden = true;
              pickBox.classList.add('hidden');
            }
            hideActions();
          }
        });
      }
    }

    // Vault provider: one-shot refetch (rules + all keys), then reload.
    // （按钮在弹框 foot 区，不在 body 里，用全局 $() 找。）
    const refetchBtn = $(`btn_refetch_prov_${pId}`);
    if (refetchBtn) {
      clk(refetchBtn, async () => {
        refetchBtn.disabled = true;
        toast(`正在重新拉取供应商 ${pId}（规则与全部 Key）...`, 'info');
        try {
          const res = await window.HOST.fetchVaultCredentials(pId);
          if (res && res.ok) {
            await loadData();
            // The refetch replaces the vault key list wholesale: flag routes whose
            // candidates now bind to missing key labels.
            const provs = state.config?.providers || {};
            const dangling = Object.entries(state.config?.agent_models || {})
              .filter(([n2, m2]) => templateRouteMissingKeyLabels(n2, m2, provs).length > 0)
              .map(([n2]) => n2);
            toast(dangling.length
              ? `警告: 路由 ${dangling.join('、')} 有候选绑定的 Key 已缺失，请编辑候选池`
              : `供应商 ${pId} 已按中枢最新内容重新拉取`, dangling.length ? 'warn' : 'ok');
          } else {
            toast(`重新拉取失败: ${scrubUiText(res?.error || '请求未成功')}`, 'err');
          }
        } catch (e) {
          toast(`重新拉取异常: ${e.message}`, 'err');
        } finally {
          refetchBtn.disabled = false;
        }
      });
    }

    clk(q(`#btn_base_default_${pId}`), () => {
      const inp = q(`#ed_p_base_${pId}`);
      if (inp && ctx.baseDefault) inp.value = ctx.baseDefault;
    });
    // 底部按钮在弹框的 foot 区，不在 body 里：用全局 $() 找（弹框同级只有一个）。
    const saveBtn = $(`btn_save_prov_${pId}`);
    if (saveBtn) {
      clk(saveBtn, async () => {
        const cur = structuredClone(p);
        syncDraftFields(cur);
        if (!readProviderAdvanced(`ed_p_${pId}`, cur, ctx.allowAuth)) return;
        delete cur.refresh_every;
        delete cur.auto_include;

        if (isHubMode()) {
          cur.origin = 'vault';
          (cur.api_keys || []).forEach((key) => { if (key) key.origin = 'vault'; });
        }
        const presetSelect = q(`#ed_p_preset_${pId}`);
        if (presetSelect) {
          const value = presetSelect.value;
          const selected = PRESETS_META[value];
          const next = selected?.preset_id || value;
          if (next && next !== cur.preset_id) {
            cur.preset_id = next;
            delete cur.preset_version;
            if (!cur.api_type && selected) cur.api_type = normalizeApiType(selected.api_type);
          }
        }

        const previous = state.config.providers[pId];
        state.config.providers[pId] = cur;
        const saved = await persistConfig('供应商保存成功', { scope: 'providers', key: pId, value: cur });
        if (saved) {
          delete state.probedModelsByProvider[pId];
          state.activeEditorKey = null;
          dlgCloseProviderDialog();
          renderProvidersList();
        } else if (state.config.providers[pId] === cur) {
          state.config.providers[pId] = previous;
        }
      });
    }

    clk($(`btn_add_model_${pId}`), async () => {
      if (!await requestCloseProviderDialog()) return;
      switchTab('models');
      openAddModelDialog(pId);
    });
    clk(q(`#btn_update_preset_${pId}`), async (event) => {
      if (providerDialogDirty()) return toast('请先保存当前修改，再更新预设', 'warn');
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const result = await window.HOST.syncProviders(pId);
        if (result?.updated?.length) {
          delete state.probedModelsByProvider[pId];
          delete state.presetUpdateFlags[pId];
          await loadData();
          if (!$('providerDialog').hidden && $('providerDialog').dataset.providerId === pId) buildProviderDialog(pId);
          toast('已更新这个供应商的预设', 'ok');
        } else {
          const reason = result?.errors?.[0]?.error || result?.skipped?.[0]?.reason || result?.error || '更新未完成';
          toast(scrubUiText(reason), 'warn');
        }
      } catch (err) {
        toast(`预设更新失败：${scrubUiText(err.message)}`, 'err');
      } finally {
        button.disabled = false;
      }
    });

    const cancelBtn = $(`btn_cancel_prov_${pId}`);
    if (cancelBtn) {
      clk(cancelBtn, () => { requestCloseProviderDialog(); });
    }

    const delBtn = $(`btn_del_prov_${pId}`);
    if (delBtn) {
      clk(delBtn, async () => {
        const ok = await confirmDialog({
          title: '删除供应商',
          message: `确定删除供应商 ${pId} 吗？`,
          confirmText: '删除',
        });
        if (!ok) return;
        delete state.config.providers[pId];
        delete state.probedModelsByProvider[pId];
        // 先收弹框再保存：保存失败时由下方重新打开。
        state.activeEditorKey = null;
        dlgCloseProviderDialog();
        const saved = await persistConfig(isVaultProv ? `供应商 ${pId} 已从本地删除（中枢不受影响，可重新按需拉取）` : '供应商已删除');
        if (!saved) {
          // 没存上（中枢「空模板」守卫 / 版本冲突）→ 回读服务端配置并重新打开弹框，
          // 操作者看得见「没删掉」并能继续改。
          await loadData();
          state.activeEditorKey = `p_${pId}`;
          renderProvidersList();
        } else {
          renderProvidersList();
        }
      });
    }
  }

  // 关闭详情弹框的 DOM（不动 state；state 由调用方管）。保存 / 删除后的正常
  // 关闭走这里：打开时的还原底片一并清掉。
  function dlgCloseProviderDialog() {
    const dlg = $('providerDialog');
    if (!dlg) return;
    dlg.dataset.providerId = '';
    providerDialogBackup = null;
    providerDialogSnapVal = '';
    closeDialog(dlg);
  }

  async function verifyOneKey(pId, k, keyLabel, includeModels = false) {
    try {
      const res = await window.HOST.verifyKey({ provider: pId, key_id: k.id || '', key_label: keyLabel, include_models: includeModels });
      if (res?.persisted && res.last_test) k.last_test = res.last_test;
      return res || { verdict: 'unknown' };
    } catch (err) {
      return { verdict: 'unknown', error: scrubUiText(err.message) };
    }
  }

  async function checkProviderKey(pId, k, keyLabel, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = '校验中…';
    }
    const version = state.config?._version;
    const res = await verifyOneKey(pId, k, keyLabel);
    await syncVerificationVersion(version, Number(Boolean(res.persisted)));
    const prefix = `Key [${keyLabel}]`;
    if (res.verdict === 'valid') toast(`${prefix} 校验通过 · ${res.latency_ms}ms`, 'ok');
    else if (res.verdict === 'invalid') toast(`${prefix} 无效或已过期`, 'err');
    else toast(`${prefix} 无法确认 · ${res.reason ? reasonWord(res.reason) : (res.error || '校验未完成')}`, 'warn');
    renderProvidersList();
  }

  // 每把 Key 独立校验。某把 Key 限流或无法确认时，继续校验其余 Key。
  async function checkProviderKeys(pId, btn, includeModels = false) {
    if (isHubMode() || btn?.disabled) return;
    const keys = state.config?.providers?.[pId]?.api_keys || [];
    const total = keys.length;
    if (total === 0) {
      toast('这个供应商还没有 Key，先添加一把', 'warn');
      return;
    }
    const label = btn?.textContent;
    if (btn) {
      btn.disabled = true;
      btn.textContent = `校验中 0/${total}…`;
    }
    const version = state.config?._version;
    const counts = { valid: 0, invalid: 0, unknown: 0 };
    let next = 0;
    let done = 0;
    let writes = 0;
    let models = null;
    const worker = async () => {
      while (next < total) {
        const i = next++;
        const k = keys[i];
        const res = await verifyOneKey(pId, k, k.label || k.id || `key-${i}`, includeModels && k.enabled !== false);
        if (Array.isArray(res.models) && res.verdict === 'valid') {
          models ??= new Set();
          for (const model of res.models) models.add(model);
        }
        if (res.verdict === 'valid') counts.valid++;
        else if (res.verdict === 'invalid') counts.invalid++;
        else counts.unknown++;
        if (res.persisted) writes++;
        done++;
        if (btn) btn.textContent = `校验中 ${done}/${total}…`;
        const cell = $(`p_keys_tbody_${pId}`)?.querySelector(`.krow[data-key-idx="${i}"] .k-status-cell`);
        if (cell) {
          const cd = findKeyCooldown(pId, k, i);
          cell.innerHTML = keyStatusCellHtml(k, cd.sec, cd.target);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(3, total) }, worker));
    } finally {
      await syncVerificationVersion(version, writes);
      if (btn) {
        btn.disabled = false;
        btn.textContent = label;
      }
      renderProvidersList();
    }
    toast(`Key 校验完成 · ${counts.valid} 把通过，${counts.invalid} 把无效，${counts.unknown} 把无法确认`, counts.valid === total ? 'ok' : 'warn');
    return models ? [...models].sort() : null;
  }

  // 某个页签的列表重绘：state 与 DOM 必须同步 —— state 标志清了但 DOM 没清
  // = 僵尸弹框（Esc 判 state 关不掉）。
  function renderTabList(tab) {
    if (tab === 'providers') renderProvidersList();
    else if (tab === 'models') renderModelsList();
    else if (tab === 'nodes') renderNodesList();
  }

  // create 弹框归哪个页签管：state 标志 → 页签。
  const CREATE_EDITOR_FLAGS = { providers: 'creatingProvider', models: 'creatingModel', nodes: 'creatingNode' };

  function anyCreateEditorTab() {
    for (const tab of Object.keys(CREATE_EDITOR_FLAGS)) {
      if (state[CREATE_EDITOR_FLAGS[tab]]) return tab;
    }
    return null;
  }

  // 关掉 create 弹框：state 清零后必须重绘它所属的列表，否则 DOM 上留下僵尸。
  function closeCreateEditor(tab) {
    const t = tab || anyCreateEditorTab();
    if (!t) return false;
    const flag = CREATE_EDITOR_FLAGS[t];
    if (!flag || !state[flag]) return false;
    state[flag] = false;
    renderTabList(t);
    return true;
  }

  // 开新的 create 弹框前，先关掉别处还开着的（同一时刻只有一个）。
  function closeOtherCreateEditors(keepTab) {
    for (const tab of Object.keys(CREATE_EDITOR_FLAGS)) {
      if (tab !== keepTab) closeCreateEditor(tab);
    }
  }

  function switchTab(tab) {
    stopOAuthPolling();
    // 弹框跟着它所属的页签走：切走再切回它还在、草稿也还在。
    // 所以这里**不**清 creatingProvider / creatingModel / creatingNode。
    const leaving = state.activeTab;
    const hadExpanded = Boolean(state.activeEditorKey || state.nodeInstallFor);
    state.activeTab = tab;
    state.activeEditorKey = null;
    state.nodeInstallFor = null;
    if (hadExpanded && leaving) renderTabList(leaving);

    $('navSeg')?.querySelectorAll('.seg-btn').forEach((b) => {
      if (b.getAttribute('data-tab') === tab) {
        b.classList.add('active');
      } else {
        b.classList.remove('active');
      }
    });

    const views = {
      models: $('viewModels'),
      providers: $('viewProviders'),
      nodes: $('viewNodes'),
      activity: $('viewActivity'),
      access: $('viewAccess'),
      settings: $('viewSettings'),
    };

    for (const [k, v] of Object.entries(views)) {
      if (v) v.hidden = k !== tab;
    }

    if (tab === 'activity') {
      if (window.HOST.capabilities.usageAndTraces) {
        loadActivityData();
      }
    }

    if (tab === 'nodes') {
      // 节点页自己就是 Hub 的落地页：进来就拉一次最新节点。
      loadNodesData();
    }

    if (tab === 'access') {
      // Re-read on every visit: routes and keys change on other tabs.
      renderAccessView();
    }

    if (tab === 'settings' && !isHubMode() && window.HOST.getToken()) refreshCooldowns();

    if (tab === 'providers' && window.HOST.getToken()) refreshProviderUsage();
    if (tab === 'providers' && !isHubMode() && window.HOST.capabilities.vaultClient) {
      loadVaultManifest().then((manifest) => {
        const srcSel = $('newProvSource');
        if (manifest && srcSel && srcSel.value === 'vault' && state.creatingProvider) {
          renderVaultProviderPicks();
        }
      });
    }
  }

  // 给缺 preset_id 的供应商按规则 A 绑定一次预设并写回配置。
  async function bindMissingPresets() {
    const providers = state.config && state.config.providers;
    if (!providers || typeof providers !== 'object') return;
    const bound = [];
    for (const [pId, p] of Object.entries(providers)) {
      if (!p || typeof p !== 'object') continue;
      const cur = String(p.preset_id || '').trim();
      if (cur) continue; // 已绑定，或显式 'custom'
      const meta = matchPresetRules({ id: pId, name: p.name, base_url: p.base_url });
      if (!meta) continue;
      const id = String(meta.preset_id || meta.id || '').trim();
      if (!id) continue;
      p.preset_id = id;
      bound.push(`${pId} → ${id}`);
    }
    if (bound.length === 0) return;
    const ok = await persistConfig(`已自动绑定 ${bound.length} 个供应商的预设：${bound.join('，')}`);
    if (!ok) return; // 冲突等失败：下次加载再试，不阻塞界面
    renderProvidersList();
  }

  async function loadData() {
    try {
      const cfgResp = await window.HOST.getConfig();
      if (cfgResp && (cfgResp.ok || cfgResp.providers || cfgResp._version !== undefined)) {
        state.config = cfgResp;
        const verEl = $('configVersionDisplay');
        if (verEl) verEl.textContent = `配置 v${cfgResp._version || 1}`;

        renderProvidersList();
        renderModelsList();
        renderSettingsView();
        // 预设绑定落盘：中枢（2.14.0 及更早）不会在读取时自动绑定，而绑定是中枢
        // 权威的元数据 —— 在这里补上并写回一次。
        await bindMissingPresets();
      }

      if (window.HOST.capabilities.nodeManager) {
        await loadNodesData();
      }

      if (!isHubMode() && !state.extraPresetsLoaded && window.HOST.getPresetsExtra) {
        state.extraPresetsLoaded = true;
        window.HOST.getPresetsExtra().then((res) => {
          if (res && res.ok && Array.isArray(res.presets)) {
            mergeExtraPresets(res.presets);
            // The first paint already used the table literals: re-render so the
            // version text reflects the server-refreshed adapter metadata.
            renderProvidersList();
          }
        }).catch(() => {});
      }

      if (!isHubMode() && window.HOST.capabilities.vaultClient) {
        loadVaultManifest();
      }

      // Full 端：preset-status 一次查询 → 列表行「可更新」标记 + 设置页同步行说明。
      if (!isHubMode() && window.HOST.capabilities.kbModels) {
        refreshPresetUpdateFlags();
      }

      if (window.HOST.capabilities.systemUpdate && !state.systemVersion && window.HOST.getSystemVersion) {
        window.HOST.getSystemVersion().then((v) => {
          setBrandVersion(v);
          if (v && v.ok) {
            state.systemVersion = v;
            renderSystemVersion();
          }
        }).catch(() => {});
      }

      if (window.HOST.kind === 'hub' && state.activeTab === 'stats') {
        renderStatsView();
      } else if (window.HOST.capabilities.usageAndTraces && state.activeTab === 'activity') {
        await loadActivityData();
      }
    } catch (e) {
      toast(`数据加载失败: ${e.message}`, 'err');
    }
  }

  async function loadNodesData() {
    try {
      const res = await window.HOST.getNodes();
      if (res && res.ok) {
        state.nodes = res.nodes || [];
        renderNodesList();
        if (window.HOST.kind === 'hub' && state.activeTab === 'stats') {
          renderStatsView();
        }
      }
    } catch (e) {
      toast(`节点加载失败: ${e.message}`, 'err');
    }
  }

  async function refreshPresetUpdateFlags() {
    if (isHubMode() || typeof window.HOST.getPresetStatus !== 'function') return;
    try {
      const res = await window.HOST.getPresetStatus();
      const flags = {};
      if (res && res.ok && Array.isArray(res.providers)) {
        for (const row of res.providers) {
          if (row && row.id && row.has_update) flags[row.id] = String(row.latest_version || '') || true;
        }
      }
      state.presetUpdateFlags = flags;
      updatePresetSyncStatus(res);
      renderProvidersList();
    } catch (_) {
      updatePresetSyncStatus(null);
    }
  }

  // 这个供应商被多少个模型路由引用（启用中的候选）。
  function providerUsageAvailable() {
    return isHubMode()
      ? (state.nodes || []).some((node) => node?.provider_use && Object.keys(node.provider_use).length)
      : state.providerLastUsed !== null;
  }

  async function refreshProviderUsage() {
    if (isHubMode()) return;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
      const usage = await window.HOST.getUsage('7d', tz);
      if (usage?.providers && typeof usage.providers === 'object') {
        state.providerLastUsed = Object.fromEntries(Object.entries(usage.providers)
          .map(([id, entry]) => [id, entry?.last_success_date || '']));
        if (state.activeTab === 'providers') renderProvidersList();
      }
    } catch (_) {}
  }

  function providerPresetId(provider) {
    return provider.preset_id && provider.preset_id !== 'custom' ? provider.preset_id : '';
  }

  function effectivePresetVersion(provider, meta) {
    if (provider.preset_version) return provider.preset_version;
    const followsBuiltIn = (isHubMode() || provider.origin !== 'vault') &&
      (!provider.adapter_rules || (isHubMode() && !Object.keys(provider.adapter_rules).length));
    return followsBuiltIn ? meta?.version || '' : '';
  }

  function providerView(pId, p, usageAvailable) {
    const keys = (p.api_keys || []).filter(Boolean);
    const enabled = keys.filter((key) => key.enabled !== false);
    const attention = !isHubMode() && (!enabled.length || keys.some((key, index) => key.enabled !== false &&
      (keyHealthFlag(key) === false || findKeyCooldown(pId, key, index).sec !== 0)));
    const lastUsed = isHubMode() ? lastUsedDateForProvider(pId) : state.providerLastUsed?.[pId] || '';
    const group = p.enabled === false ? 'disabled' : attention ? 'attention'
      : !usageAvailable ? 'normal' : usedWithinDays(lastUsed, 7) ? 'recent' : 'idle';
    return { pId, p, keys, group, lastUsed };
  }

  // 使用数据：Hub 存的是 provider_use（供应商 → 最近使用日期），取各节点最大值。
  function lastUsedDateForProvider(pId) {
    let best = '';
    for (const node of state.nodes || []) {
      const use = node && node.provider_use;
      if (!use || typeof use !== 'object') continue;
      const d = String(use[pId] || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d > best) best = d;
    }
    return best;
  }

  function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function daysSince(dateStr) {
    if (!dateStr) return Infinity;
    const then = Date.parse(dateStr + 'T00:00:00Z');
    const now = Date.parse(todayStr() + 'T00:00:00Z');
    if (Number.isNaN(then) || Number.isNaN(now)) return Infinity;
    return Math.round((now - then) / 86400000);
  }

  function usedWithinDays(dateStr, days) {
    const d = daysSince(dateStr);
    return d >= 0 && d < days;
  }

  function lastUsedWord(dateStr) {
    const d = daysSince(dateStr);
    if (!Number.isFinite(d) || d < 0) return '';
    if (d === 0) return '今天用过';
    if (d === 1) return '昨天用过';
    return `${d} 天前用过`;
  }

  function providerFilterDefs(usageAvailable) {
    return [['all', '全部'],
      ...(!isHubMode() ? [['attention', '需要处理']] : []),
      ...(usageAvailable ? [['recent', '近 7 天用过'], ['idle', '7 天内无成功记录']] : []),
      ['disabled', '已停用']];
  }

  function mountProviderFilterChips(counts, filters) {
    const box = $('providerFilterChips');
    if (!box) return;
    const PROVIDER_FILTER_DEFS = filters;
    if (!PROVIDER_FILTER_DEFS.some(([k]) => k === state.providerFilter)) state.providerFilter = 'all';
    const sig = PROVIDER_FILTER_DEFS.map(([k]) => counts[k]).join('|') + '|' + PROVIDER_FILTER_DEFS.length;
    if (box.dataset.sig === sig && box.firstElementChild) {
      box.querySelectorAll('.segp-btn').forEach((btn, i) => {
        btn.classList.toggle('on', state.providerFilter === (PROVIDER_FILTER_DEFS[i] || [])[0]);
      });
      return;
    }
    box.dataset.sig = sig;
    box.innerHTML = '';
    const seg = ce('div');
    seg.className = 'segp';
    for (const [key, label] of PROVIDER_FILTER_DEFS) {
      const b = ce('button');
      b.type = 'button';
      b.className = `segp-btn${state.providerFilter === key ? ' on' : ''}`;
      b.textContent = `${label} ${counts[key]}`;
      b.title = `只看${label}的供应商`;
      clk(b, () => {
        state.providerFilter = key;
        renderProvidersList();
      });
      seg.appendChild(b);
    }
    box.appendChild(seg);
  }

  // 供应商卡片（UI v2.2 §3.1）：只有 Hub 用，整卡可点开详情弹框。
  function buildProviderCard(v) {
    const p = v.p;
    const name = p.name || v.pId;
    const isOff = v.group === 'disabled';
    const el = ce('button');
    el.type = 'button';
    el.className = `pcard${isOff ? ' pcard--off' : ''}`;

    const presetId = providerPresetId(p);
    const meta = presetId ? presetMetaForProvider(p, presetId) : null;
    const version = effectivePresetVersion(p, meta);
    const update = Boolean(state.presetUpdateFlags[v.pId]);
    const avatar = window.renderBrandIcon ? window.renderBrandIcon(name, { off: isOff }) : '';
    const labels = providerProtocolLabels(p, meta);
    const used = lastUsedWord(v.lastUsed);
    el.dataset.provider = v.pId;
    el.innerHTML = `
      <div class="pcard-top">
        ${avatar}
        <div class="pcard-name"><b>${eh(name)}</b></div>
        ${presetId ? `<span class="pill pcard-adapter">${update ? '<span class="dot dot--warn" title="预设可更新"></span> ' : ''}已适配${version ? ` v${eh(version)}` : ''}</span>` : '<span class="pill">通用</span>'}
      </div>
      <div class="fields pcard-protocols">${labels.map((label) => `<span class="pill">${eh(label)}</span>`).join('')}</div>
      <div class="pcard-foot">
        <span class="pcard-use">${v.group === 'attention' ? '<span class="dot dot--warn"></span>需要处理'
          : isOff ? '已停用' : used ? `<span class="dot dot--ok"></span>${eh(used)}`
          : v.group === 'idle' ? '近 7 天无成功记录' : ''}</span>
        <span class="tabular">${v.keys.length} 把 Key</span>
      </div>
    `;
    clk(el, () => {
      state.activeEditorKey = `p_${v.pId}`;
      state.creatingProvider = false;
      renderProvidersList();
    });
    return el;
  }

  function renderProvidersList() {
    const container = $('providersList');
    if (!container) return;
    // 列表即将重建（innerHTML 替换）：挂在旧 DOM 上的菜单浮层会变成死元素，
    // 先关掉，别让它们留在 openMenus 里干扰 Esc。
    closeAllMenus();
    syncAddButton();
    container.innerHTML = '';

    const providers = (state.config && state.config.providers) || {};
    const q = state.providerQuery || '';
    const usageAvailable = providerUsageAvailable();
    const filters = providerFilterDefs(usageAvailable);
    const f = filters.some(([value]) => value === state.providerFilter) ? state.providerFilter : 'all';
    state.providerFilter = f;
    const allViews = Object.keys(providers).sort().map((id) => providerView(id, providers[id] || {}, usageAvailable));
    const counts = { all: allViews.length, attention: 0, disabled: 0, recent: 0, idle: 0, normal: 0 };
    let keyCount = 0;
    let adapted = 0;
    for (const view of allViews) {
      counts[view.group]++;
      keyCount += view.keys.length;
      if (providerPresetId(view.p)) adapted++;
    }
    mountProviderFilterChips(counts, filters);
    $('providersCount').textContent = counts.all ? `${counts.all} 个 · ${adapted} 个已适配 · ${keyCount} 把 Key` : '';
    const views = allViews.filter((view) => {
      if (f !== 'all' && view.group !== f) return false;
      if (!q) return true;
      const { pId, p, keys } = view;
      return [pId, p.name, p.base_url, p.anthropic_base_url, p.preset_id, ...keys.map((key) => key.label || key.id)]
        .some((value) => String(value || '').toLowerCase().includes(q));
    });

    if (views.length === 0) {
      const filtered = Boolean(q) || f !== 'all';
      const card = ce('div');
      card.className = 'gcard card-pad';
      const msg = ce('p');
      msg.className = 'text-muted';
      msg.textContent = filtered
        ? '没有符合筛选条件的供应商'
        : '还没有供应商：选一个预设、填上游地址与密钥，网关就能转发';
      card.appendChild(msg);
      if (!filtered) {
        const btn = ce('button');
        btn.type = 'button';
        btn.className = 'btn mt-3';
        btn.textContent = '添加供应商';
        clk(btn, () => {
          state.creatingProvider = true;
          state.activeEditorKey = null;
          renderProvidersList();
        });
        card.appendChild(btn);
      }
      container.appendChild(card);
      syncProviderDialogs();
      return;
    }

    const groups = [['attention', '需要处理'], ['recent', '近 7 天用过'], ['idle', '近 7 天无成功记录'],
      ['normal', '启用'], ['disabled', '已停用']];
    for (const [key, label] of groups) {
      const items = views.filter((view) => view.group === key);
      if (!items.length) continue;
      items.sort((a, b) => b.lastUsed.localeCompare(a.lastUsed) || (a.p.name || a.pId).localeCompare(b.p.name || b.pId));
      if (f === 'all') {
        const heading = ce('div');
        heading.className = 'glabel';
        heading.textContent = `${label} · ${items.length}`;
        container.appendChild(heading);
      }
      const grid = ce('div');
      grid.className = 'pgrid';
      for (const view of items) grid.appendChild(buildProviderCard(view));
      container.appendChild(grid);
    }
    syncProviderDialogs();
  }

  // 供应商 ID 由名称自动生成（保存后不可再改）。
  function providerIdFromName(name) {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
  }

  // ID 只是内部标识，不需要可读。纯中文名或生成的 ID 已被占用时，退到一个
  // 不与现有供应商冲突的随机短 ID，而不是拦住保存。
  function autoProviderId(name) {
    const providers = (state.config && state.config.providers) || {};
    const fromName = providerIdFromName(name);
    if (fromName && !providers[fromName]) return fromName;
    for (let i = 0; i < 50; i++) {
      const id = `p-${generateRandomAlphaNum(6).toLowerCase()}`;
      if (!providers[id]) return id;
    }
    return `p-${generateRandomAlphaNum(12).toLowerCase()}`;
  }

  // =====================================================================
  // 添加供应商弹框：预设、手动录入和 cURL 共用同一份表单草稿。
  // =====================================================================

  function protoLabel(apiType) {
    const t = normalizeApiType(apiType);
    if (t === 'anthropic-messages') return 'Anthropic';
    if (t === 'gemini') return 'Gemini';
    if (t === 'ocr') return 'OCR';
    return 'OpenAI 兼容';
  }

  function providerProtocolLabels(provider, meta) {
    const type = normalizeApiType(provider.api_type || meta?.api_type);
    const labels = new Set([protoLabel(type)]);
    if (provider.anthropic_base_url || (provider.protocols || []).some((value) => normalizeApiType(value) === 'anthropic-messages')) {
      labels.add('Anthropic');
    }
    return [...labels];
  }

  function providerAdaptationContent(provider, meta) {
    if (!providerPresetId(provider) && !provider.adapter_rules && !provider.hide_client_name) return '';
    const builtin = !provider.adapter_rules && (isHubMode() || provider.origin !== 'vault');
    const rules = provider.adapter_rules || (builtin ? meta?.adapter_rules : null);
    const notes = meta?.version && effectivePresetVersion(provider, meta) === meta.version
      ? meta.update_notes : '';
    const entries = [
      ['思考', [rules?.thinking_policy, rules?.gemini_compat ? 'Gemini 思考参数适配' : '',
        rules?.strip_reasoning_enabled ? '剥离思考参数' : '',
        rules?.anthropic_strict_signature ? '校验 Anthropic 思考签名' : '',
        rules?.anthropic_passback_required ? '转发 Anthropic 思考签名' : ''].filter(Boolean).join(' · ')],
      ['工具调用', rules?.normalize_choice_to_string ? '规范工具选择参数' : ''],
      ['客户端标识', provider.hide_client_name ? '隐藏客户端名称' : ''],
      ['参数剥离', Array.isArray(rules?.strip_params) ? rules.strip_params.join('、') : ''],
      ['错误识别', rules?.rescue_from_text ? '识别响应文本中的上游错误' : ''],
      ['说明', notes],
    ].filter(([, value]) => value);
    if (!entries.length) return '';
    return `<details class="adv-details" id="providerAdaptationContent"><summary>适配内容</summary>
      <dl class="provider-adaptation">${entries.map(([label, value]) => `<dt>${label}</dt><dd>${eh(value)}</dd>`).join('')}</dl></details>`;
  }

  function refreshAddProviderFormat() {
    const meta = PRESETS_META[state.addProvPresetId];
    const slot = $('newProvFormatSlot');
    const format = meta ? normalizeApiType(meta.api_type) : 'openai-completions';
    slot.replaceChildren(makeSegPicker({
      id: 'newProvFormat',
      presets: [
        { value: 'openai-completions', label: 'OpenAI 兼容' },
        { value: 'anthropic-messages', label: 'Anthropic' },
        { value: 'gemini', label: 'Gemini（兼容接口）' },
        ...(format === 'ocr' ? [{ value: 'ocr', label: 'OCR' }] : []),
      ],
      value: format,
      custom: false,
      disabled: Boolean(meta),
    }).el);
    toggle('newProvFormatHint', Boolean(meta));
    $('add_p_ant').value = meta?.anthropic_base_url || '';
    for (const element of $('addProviderDialogBody').querySelectorAll('[data-provider-auth]')) {
      toggle(element, !meta);
    }
  }

  function providerAdvancedValues(prefix) {
    return ['ant', 'rpm', 'reset', 'ua', 'auth_header', 'auth_prefix', 'headers'].map((field) => $(`${prefix}_${field}`)?.value || '');
  }

  function providerAdvanced(prefix, provider, opts = {}) {
    const { disabled = false, allowAuth = true, id = '', antDefault = '', mainAnthropic = false } = opts;
    const lock = disabled ? ' disabled' : '';
    const rules = provider.adapter_rules || {};
    const headers = Object.entries(rules.extra_headers || {}).map(([key, value]) => `${key}: ${value}`).join('\n');
    const expanded = provider.rpm_per_key || provider.quota_reset_at || provider.hide_client_name ||
      provider.anthropic_base_url || rules.auth_header || rules.auth_prefix || headers;
    return `<details class="adv-details"${id && expanded ? ' open' : ''}>
      <summary>高级</summary>
      <div class="adv-body form-2col">
        ${allowAuth ? `<label data-provider-auth>鉴权头</label><div class="fields" data-provider-auth>
          <div id="${prefix}_auth_header_slot"></div><div id="${prefix}_auth_prefix_slot"></div>
          </div>
          <label for="${prefix}_headers" data-provider-auth>额外请求头</label><div data-provider-auth>
          <textarea class="textarea input--code" id="${prefix}_headers" rows="2" placeholder="每行一个请求头，例如 X-Region: local"${lock}>${eh(headers)}</textarea>
          </div>` : ''}
        <label>供应商总 RPM</label><div id="${prefix}_rpm_slot"></div>
        <label for="${prefix}_reset">每日配额重置</label><div><input class="input input--short" id="${prefix}_reset" value="${eh(provider.quota_reset_at || '')}" placeholder="00:00+08:00"${lock}></div>
        <label>客户端 UA</label><div class="fields"><input type="hidden" id="${prefix}_ua"><span class="text-xs text-muted">隐藏客户端名称</span></div>
        ${mainAnthropic ? '' : providerAnthropicInput(prefix, provider, antDefault, lock)}
        ${id ? `<label>供应商 ID</label><div class="tabular text-sm">${eh(id)}</div>` : ''}
      </div>
    </details>`;
  }

  function providerAnthropicInput(prefix, provider, antDefault, lock) {
    return `<label for="${prefix}_ant">Anthropic 独立地址</label><div><input class="input input--code" id="${prefix}_ant"
      value="${eh(provider.anthropic_base_url || '')}" placeholder="${eh(antDefault || '可选')}"${lock}></div>`;
  }

  function mountProviderAdvanced(prefix, provider, disabled = false) {
    $(`${prefix}_rpm_slot`).appendChild(makeSegPicker({
      id: `${prefix}_rpm`,
      presets: [0, 60, 300, 1000].map((n) => ({ value: String(n), label: n ? String(n) : '不限' })),
      value: String(provider.rpm_per_key || 0),
      min: 1,
      disabled,
    }).el);
    mountFormSwitch(`${prefix}_ua`, provider.hide_client_name, '隐藏客户端名称', disabled);
    const headerSlot = $(`${prefix}_auth_header_slot`);
    if (!headerSlot) return;
    const rules = provider.adapter_rules || {};
    headerSlot.appendChild(makeSegPicker({
      id: `${prefix}_auth_header`,
      presets: [
        { value: '', label: '默认' },
        { value: 'Authorization', label: 'Authorization' },
        { value: 'x-api-key', label: 'x-api-key' },
      ],
      value: rules.auth_header || '', customType: 'text', customPlaceholder: '请求头名称', disabled,
    }).el);
    $(`${prefix}_auth_prefix_slot`).appendChild(makeSegPicker({
      id: `${prefix}_auth_prefix`,
      presets: [
        { value: '', label: '默认' },
        { value: 'Bearer ', label: 'Bearer' },
        { value: 'none', label: '无前缀' },
        ...(rules.auth_prefix && !['Bearer ', 'none'].includes(rules.auth_prefix)
          ? [{ value: rules.auth_prefix, label: rules.auth_prefix.trim() }] : []),
      ],
      value: rules.auth_prefix || '', custom: false, disabled,
    }).el);
  }

  function readProviderAdvanced(prefix, provider, editAuth) {
    const val = (suffix) => $(`${prefix}_${suffix}`)?.value || '';
    const rpm = Number(val('rpm'));
    if (!Number.isSafeInteger(rpm) || rpm < 0) {
      toast('供应商总 RPM 必须是非负整数', 'warn');
      return false;
    }
    if (editAuth) {
      const rules = { ...provider.adapter_rules };
      const header = val('auth_header');
      const headers = {};
      const validHeader = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
      if (header && !validHeader.test(header)) {
        toast('鉴权头名称格式有误', 'warn');
        return false;
      }
      for (const line of val('headers').split('\n')) {
        if (!line.trim()) continue;
        const colon = line.indexOf(':');
        const key = line.slice(0, colon).trim();
        if (colon < 1 || !validHeader.test(key)) {
          toast('额外请求头请按「名称: 值」填写，每行一项', 'warn');
          return false;
        }
        Object.defineProperty(headers, key, { value: line.slice(colon + 1).trim(), enumerable: true, configurable: true });
      }
      delete rules.auth_header;
      delete rules.auth_prefix;
      delete rules.extra_headers;
      if (header) rules.auth_header = header;
      if (val('auth_prefix')) rules.auth_prefix = val('auth_prefix');
      if (Object.keys(headers).length) rules.extra_headers = headers;
      if (Object.keys(rules).length) provider.adapter_rules = rules;
      else delete provider.adapter_rules;
    }
    for (const [key, value] of [
      ['rpm_per_key', rpm],
      ['quota_reset_at', val('reset').trim()],
      ['hide_client_name', Boolean(val('ua'))],
      ['anthropic_base_url', val('ant').trim()],
    ]) {
      if (value) provider[key] = value;
      else delete provider[key];
    }
    return true;
  }

  function buildAddProviderDialog() {
    const dlg = $('addProviderDialog');
    const body = $('addProviderDialogBody');
    if (!dlg || !body) return;
    body.innerHTML = `
      <div id="newProvVaultGroup" hidden>
        <div class="section-bar"><span class="form-label">选择中枢托管供应商</span></div>
        <div class="probe-pills-wrap" id="newProvVaultPick"></div>
        <span class="text-xs text-muted" id="newProvVaultHint"></span>
      </div>
      <div class="form-2col dialog-fields" id="newProvForm">
        <label>预设</label><div id="newProvPresetSlot"></div>
        <label for="newProvName">名称</label><div><input class="input" id="newProvName" placeholder="例如 火山方舟 · 工作"></div>
        <label>接口格式</label><div><div id="newProvFormatSlot"></div><div class="text-xs text-muted mt-1" id="newProvFormatHint" hidden>由预设决定</div></div>
        <label for="newProvBaseUrl">接口地址</label><div><input class="input input--code" id="newProvBaseUrl" placeholder="https://api.example.com/v1"><div class="text-xs text-muted mt-1">填写供应商的基础地址，例如 /v1 或 /v1beta/openai</div></div>
        <label for="newProvApiKey">API Key</label><div><textarea class="textarea input--code privacy-mask" id="newProvApiKey" rows="3" placeholder="一行一把"></textarea></div>
        ${isHubMode() ? '' : '<label>模型列表</label><div class="fields"><input type="hidden" id="addProvProbeModels"><span class="text-xs text-muted">添加后从上游拉取</span></div>'}
        ${providerAdvanced('add_p', {})}
      </div>
      <div class="form-group hidden" id="curlPasteWrap" hidden>
        <label class="form-label" for="curlPasteInput">cURL 命令</label>
        <textarea class="textarea input--code privacy-mask" id="curlPasteInput" placeholder="粘贴完整命令，自动识别接口地址和密钥"></textarea>
      </div>
      <input type="hidden" id="newProvSource" value="custom">
    `;
    const head = $('addProviderModes');
    const modes = makeSegPicker({
      presets: [{ value: 'form', label: '表单' }, { value: 'curl', label: 'cURL' }],
      value: 'form',
      custom: false,
      onChange: (mode) => {
        toggle('newProvForm', mode === 'form');
        toggle('curlPasteWrap', mode === 'curl');
        $('btnConfirmAddProvider').disabled = mode === 'curl';
        if (mode === 'curl') $('curlPasteInput')?.focus();
      },
    });
    head.replaceChildren(modes.el);
    $('addProviderFootLeft').innerHTML = '<button type="button" class="btn btn--ghost" id="btnProvSourceToggle" hidden>从中枢拉取</button>';
    const footRight = $('addProviderFootRight');
    if (footRight) {
      footRight.innerHTML = `<button class="btn btn--ghost" id="btnCancelAddProvider" type="button">取消</button>`
        + `<button class="btn btn--primary" id="btnConfirmAddProvider" type="button">${isHubMode() ? '添加' : '添加并校验'}</button>`;
    }
    state.addProvPresetId = 'custom';
    const preset = makePillSelect({
      options: Object.values(PRESETS_META).map((m) => ({
        value: m.id, label: m.label, meta: `${m.id} · ${protoLabel(m.api_type)}`,
      })).concat({ value: 'custom', label: '自定义' }),
      value: 'custom', ariaLabel: '预设', searchable: true,
      onChange: (id) => {
        state.addProvPresetId = id;
        const meta = PRESETS_META[id];
        if (meta) {
          $('newProvName').value = meta.label;
          $('newProvBaseUrl').value = meta.base_url || '';
        }
        refreshAddProviderFormat();
      },
    });
    $('newProvPresetSlot').appendChild(preset.el);
    mountProviderAdvanced('add_p', {});
    if (!isHubMode()) mountFormSwitch('addProvProbeModels', true, '添加后从上游拉取模型列表');
    refreshAddProviderFormat();
    wireAddProviderDialog(modes, preset);
    applyNewProvSourceMode();
    openDialog(dlg, { focus: 'newProvName' });
  }

  function wireAddProviderDialog(modes, preset) {
    $('newProvName')?.addEventListener('input', () => applyPresetAutoMatch());
    $('curlPasteInput')?.addEventListener('input', (event) => {
      const parsed = parseCurl(event.target.value);
      if (!parsed?.base || !parsed.key) return;
      const protocol = normalizeApiType(parsed.protocol);
      const meta = PRESETS_META[state.addProvPresetId];
      if (meta && normalizeApiType(meta.api_type) !== protocol) preset.setValue('custom', true);
      $('newProvBaseUrl').value = parsed.base;
      $('newProvApiKey').value = parsed.key;
      if (!$('newProvName').value.trim()) {
        try { $('newProvName').value = new URL(parsed.base).hostname; } catch (_) {}
      }
      $('newProvFormat')._syncPicker(protocol);
      event.target.value = '';
      modes.setValue('form', true);
      $('newProvName').focus();
    });

    // 供应商来源：自定义 ↔ 中枢托管（Hub 端没有中枢托管这一路）。
    const srcToggle = $('btnProvSourceToggle');
    if (srcToggle) {
      clk(srcToggle, () => {
        const srcEl = $('newProvSource');
        if (!srcEl) return;
        srcEl.value = (srcEl.value || 'custom') === 'vault' ? 'custom' : 'vault';
        modes.setValue('form', true);
        applyNewProvSourceMode();
      });
    }

    clk($('btnCancelAddProvider'), () => { requestCloseAddProviderDialog(); });
    clk($('btnConfirmAddProvider'), () => { submitAddProvider(); });
  }

  // 「添加并校验」：中枢托管走一次性拉取；自定义 / 预设走创建 → 落盘 →
  // 打开详情弹框 → 逐把校验 →（可选）拉取上游模型列表。
  async function submitAddProvider() {
    const sourceVal = $('newProvSource')?.value || 'custom';

    if (sourceVal === 'vault') {
      const pickId = state.addProvVaultPick;
      if (!pickId) return toast('请在上方列表里点「添加」拉取中枢托管供应商', 'warn');
      if (state.config?.providers?.[pickId]) {
        return toast(`供应商 ${pickId} 已存在：中枢托管供应商可在其详情弹框中「重新拉取」，本地创建的供应商请先删除或改名`, 'warn');
      }
      const btn = $('btnConfirmAddProvider');
      if (btn) btn.disabled = true;
      toast(`正在从中枢拉取供应商 ${pickId}（规则与全部 Key）...`, 'info');
      try {
        const res = await window.HOST.fetchVaultCredentials(pickId);
        if (res && res.ok) {
          state.activeEditorKey = `p_${pickId}`;
          state.creatingProvider = false;
          // 先收添加弹框再 loadData：走 sync 会把它当「有改动未保存」拦下来确认。
          closeDialog($('addProviderDialog'));
          await loadData();
          toast(`已拉取中枢供应商 ${pickId}`, 'ok');
        } else {
          toast(`从中枢拉取失败: ${scrubUiText(res?.error || '请求未成功')}`, 'err');
        }
      } catch (e) {
        toast(`从中枢拉取异常: ${e.message}`, 'err');
      } finally {
        if (btn) btn.disabled = false;
      }
      return;
    }

    const name = ($('newProvName')?.value || '').trim();
    const baseUrl = ($('newProvBaseUrl')?.value || '').trim();
    const apiKey = ($('newProvApiKey')?.value || '').trim();
    if (!name) return toast('请输入供应商名称', 'warn');
    if (!baseUrl) return toast('请输入接口地址', 'warn');
    if (!apiKey) return toast('请输入 API Key', 'warn');

    // 明确选择预设时使用它的协议与适配规则。
    let resolvedPresetId = '';
    let matchedMeta = null;
    if (state.addProvPresetId && state.addProvPresetId !== 'custom' && PRESETS_META[state.addProvPresetId]) {
      resolvedPresetId = PRESETS_META[state.addProvPresetId].preset_id || state.addProvPresetId;
      matchedMeta = PRESETS_META[state.addProvPresetId];
    }

    const id = resolvedPresetId || autoProviderId(name);
    const existing = (state.config && state.config.providers) || {};
    if (existing[id]) return toast(`供应商 ID「${id}」已存在，请换一个名称或预设`, 'warn');

    const apiType = $('newProvFormat').value;
    const listModels = Boolean($('addProvProbeModels')?.value);

    state.config = state.config || { providers: {}, agent_models: {} };
    state.config.providers = state.config.providers || {};

    const defOrigin = isHubMode() ? 'vault' : 'local';
    const parsed = parseMultiApiKeys(apiKey, 'k1', [], defOrigin);
    if (parsed.error) return toast(parsed.error, 'warn');
    const newProv = {
      id,
      name,
      base_url: baseUrl,
      api_type: apiType,
      preset_id: resolvedPresetId || 'custom',
      enabled: true,
      origin: defOrigin,
      api_keys: parsed.keys,
    };
    if (!readProviderAdvanced('add_p', newProv, !matchedMeta)) return;
    state.config.providers[id] = newProv;

    const saved = await persistConfig('供应商创建成功');
    if (!saved) {
      if (state.config?.providers?.[id] === newProv) delete state.config.providers[id];
      return;
    }
    state.creatingProvider = false;
    closeDialog($('addProviderDialog'));
    state.verifyingProvider = isHubMode() ? null : id;
    state.activeEditorKey = `p_${id}`;
    renderProvidersList();
    if (!isHubMode()) {
      try {
        const models = await checkProviderKeys(id, null, listModels);
        if (listModels) {
          state.probedModelsByProvider[id] = models || [];
          if (models) probeTimes[id] = Date.now();
        }
      } finally {
        state.verifyingProvider = null;
        const next = $(`btn_add_model_${id}`);
        if (next) next.disabled = false;
      }
    }

  }
