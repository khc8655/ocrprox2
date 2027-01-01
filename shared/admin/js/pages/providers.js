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
    const g = (id) => ($(id)?.value || '').trim();
    return JSON.stringify([
      g(`ed_p_name_${pId}`),
      g(`ed_p_${pId}_base`),
      g(`ed_p_${pId}_ant`),
      g(`ed_p_${pId}_auto`), endpointValues(`ed_p_${pId}`),
      ...providerAdvancedValues(`ed_p_${pId}`),
      String(p.enabled !== false),
      (p.api_keys || []).map((k) => [k.label || '', k.enabled !== false, k.weight || 1, k.max_rpm || 0, k.project_id || '', k.location || '']),
    ]);
  }

  let providerDialogSnapVal = '';
  // 打开弹框时的供应商深拷贝：「放弃修改」时还原内存里的对象，否则被否决的
  // 改动（如 Key 开关）还留在 state.config 上，下一次保存会被一起带出去。
  let providerDialogBackup = null;
  let providerCloseConfirming = false;
  let addCloseConfirming = false;
  let pullingVaultProvider = '';
  let savingProviderKey = false;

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
    const oldKeys = providerDialogBackup?.data.api_keys || [];
    return Boolean(enteredProviderKeyDraft($(`new_key_lbl_${pId}`)) || enteredProviderKeyDraft($(`new_key_val_${pId}`))
      || localKeyEditDirty($(`edit_key_${pId}`)))
      || providerDialogSnapJson(pId, p) !== providerDialogSnapVal
      || (p.api_keys || []).some((key, index) => key.key !== oldKeys[index]?.key);
  }

  function storeProviderDialogSnap() {
    const dlg = $('providerDialog');
    const pId = dlg && !dlg.hidden ? (dlg.dataset.providerId || '') : '';
    const p = pId ? state.config?.providers?.[pId] : null;
    providerDialogSnapVal = pId && p ? providerDialogSnapJson(pId, p) : '';
    if (p) providerDialogBackup = { pId, data: structuredClone(p) };
  }

  // 关闭详情弹框（✕ / 遮罩 / 取消 / 页头「收起」共用）：有改动先确认。
  // 返回 Promise<boolean>：true = 已关闭。
  function requestCloseProviderDialog() {
    const dlg = $('providerDialog');
    if (!dlg || dlg.hidden) return Promise.resolve(true);
    if (savingProviderKey) return Promise.resolve(false);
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
    return Boolean(g('newProvName') || g('add_p_base') || g('add_p_ant') ||
      enteredProviderKeyDraft($('newProvApiKey')) || enteredProviderKeyDraft($('newProvKeyName')) ||
      Object.keys(endpointValues('add_p')).length || ($('add_p_auto') && !g('add_p_auto')) || g('curlPasteInput') || providerAdvancedValues('add_p').some((value) => value && value !== '0') ||
      ($('addProvProbeModels') && !g('addProvProbeModels')));
  }

  function requestCloseAddProviderDialog() {
    const dlg = $('addProviderDialog');
    if (!dlg || dlg.hidden) return Promise.resolve(true);
    if (pullingVaultProvider) return Promise.resolve(false);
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
        + `<h2 class="dialog-title" title="${eh(p.name || pId)}">${eh(p.name || pId)}</h2>${providerOriginPill(p)}`;
    }
    const body = $('providerDialogBody');
    if (!body) return;

    const version = effectivePresetVersion(p, meta);
    const [primaryProtocol] = providerProtocols({ api_type: p.api_type });
    const baseLabel = parseVertexAddress(p.base_url) ? '接口地址'
      : primaryProtocol === 'unknown' ? '基础地址' : `${PROTOCOL_LABELS[primaryProtocol]} 地址`;
    const versionDate = version && version === meta?.version ? meta.updated_at : '';
    const baseDefault = meta?.base_url || '';
    const antDefault = meta?.anthropic_base_url || '';
    const generic = !presetId && !providerProtocols(p).includes('ocr')
      && !(primaryProtocol === 'anthropic' && p.anthropic_base_url && p.base_url !== p.anthropic_base_url);
    const allowAuth = !presetId || Boolean(p.adapter_rules);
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
        <div class="dlg-secline"><span>供应商连接</span><span class="fields protocol-pills">${protocolPills(providerProtocols(p))}</span></div>
        <label>启用</label><div id="ed_p_enable_slot"></div>
        <label for="ed_p_name_${pId}">名称</label><div><input class="input" id="ed_p_name_${pId}" value="${eh(p.name || pId)}"${lockAttr}></div>
        ${presetId ? `<label>专用适配</label><div>
          <div class="fields fields--start">
            <span class="pill">${eh(meta?.label || presetId)}</span>
            ${version ? `<span class="pill">${eh(presetVersionLabel(version))}</span>` : ''}
            ${isHubMode() ? '' : `<button class="btn btn--sm" type="button" id="btn_update_preset_${pId}" hidden></button>`}
          </div>
          ${versionDate ? `<div class="text-xs text-muted mt-1">${eh(versionDate)}</div>` : ''}
        </div>` : ''}
        ${generic ? providerEndpointFields(`ed_p_${pId}`, p, lockAttr) : `
          ${providerAddressField(`ed_p_${pId}_base`, baseLabel, p.base_url, baseDefault, lockAttr)}
          ${(p.anthropic_base_url || antDefault) ? providerAddressField(`ed_p_${pId}_ant`, 'Anthropic 独立地址', p.anthropic_base_url, antDefault, lockAttr) : ''}`}
        ${endpointOptions(`ed_p_${pId}`, p, lockAttr)}
        <div class="dlg-secline"><span id="pKeysSectionHead">Key 池</span><span class="fields"><button class="btn btn--sm" id="btn_batch_test_keys_${pId}" type="button" title="逐把校验上游凭据">全部校验</button><button class="btn btn--sm" id="btn_oauth_start_${pId}" type="button" ${showOAuth ? '' : 'hidden'}>OAuth 扫码登录</button></span></div>
        <div class="col-full">
          <div class="klist">
            <div id="p_keys_tbody_${pId}"></div>
            <form class="form-2col kedit" id="edit_key_${pId}" hidden>
              <label for="edit_key_name_${pId}">Key 名称</label>
              <div><input class="input" id="edit_key_name_${pId}" name="key_name" required autocomplete="off"></div>
              <label for="edit_key_secret_${pId}">API Key</label>
                <div><input class="input privacy-mask" id="edit_key_secret_${pId}" name="secret" type="password" placeholder="留空保留原 Key" autocomplete="new-password"></div>
              <label for="edit_key_rpm_${pId}">每分钟请求上限</label>
              <div><input class="input input--short" id="edit_key_rpm_${pId}" name="rpm" type="number" min="0" step="1" placeholder="不限"></div>
              ${parseVertexAddress(p.base_url) ? `<label for="edit_key_prj_${pId}">项目 ID</label>
              <div><input class="input input--code" id="edit_key_prj_${pId}" name="project" placeholder="这把 Key 所属的项目，可不填" autocomplete="off"></div>
              <label for="edit_key_loc_${pId}">位置</label>
              <div><input class="input input--code" id="edit_key_loc_${pId}" name="location" placeholder="global" list="edit_key_locs_${pId}" autocomplete="off">${vertexLocations(`edit_key_locs_${pId}`)}</div>` : ''}
              <div class="col-full form-actions">
                <button class="btn btn--ghost" data-cancel-key-edit type="button">取消</button>
                <button class="btn btn--primary" type="submit">确定</button>
              </div>
            </form>
            <details class="kadd-details">
              <summary>添加 Key</summary>
              <form class="kadd${parseVertexAddress(p.base_url) ? ' kadd--vertex' : ''}">
                <input class="input kadd-lbl" id="new_key_lbl_${pId}" aria-label="Key 名称" placeholder="Key 名称" autocomplete="off" required>
                <input class="input kadd-val input--code privacy-mask" id="new_key_val_${pId}" type="password" aria-label="API Key" placeholder="API Key" autocomplete="new-password" required>
                ${parseVertexAddress(p.base_url) ? `<input class="input input--code kadd-prj" id="new_key_prj_${pId}" aria-label="项目 ID" placeholder="项目 ID（可不填）" autocomplete="off">
                <input class="input input--code kadd-loc" id="new_key_loc_${pId}" aria-label="位置" placeholder="位置（global）" list="new_key_locs_${pId}" autocomplete="off">${vertexLocations(`new_key_locs_${pId}`)}` : ''}
                <button class="btn" id="btn_add_key_${pId}" type="submit">添加</button>
              </form>
            </details>
          </div>
        </div>
        <p class="col-full text-xs text-muted" id="providerKeySaveStatus" role="status"${isVaultProv ? '' : ' hidden'}>${isVaultProv ? '删除 Key 后即时保存到本机。' : ''}</p>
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
        ${providerAdvanced(`ed_p_${pId}`, p, { disabled: isVaultProv, allowAuth, id: pId })}
      </div>`;

    mountEndpoints(`ed_p_${pId}`, p, isVaultProv, meta);
    mountProviderAdvanced(`ed_p_${pId}`, p, isVaultProv);

    const footLeft = $('providerDialogFootLeft');
    if (footLeft) {
      footLeft.innerHTML = `<button class="btn btn--ghost btn--danger" id="btn_del_prov_${pId}" type="button">删除供应商</button>${isVaultProv ? `<button class="btn" id="btn_refetch_prov_${pId}" type="button">重新拉取</button>` : ''}`;
    }
    const footRight = $('providerDialogFootRight');
    if (footRight) {
      // 中枢托管供应商没有「保存」（中枢是权威），本地 Key 的增删改即时落盘。
      footRight.innerHTML = `<button class="btn${isVaultProv ? ' btn--primary' : ''}" type="button" id="btn_add_model_${pId}" hidden>添加模型</button>`
        + `<button class="btn btn--ghost" id="btn_cancel_prov_${pId}" type="button">${isVaultProv ? '完成' : '取消'}</button>`
        + (isVaultProv ? '' : `<button class="btn btn--primary" id="btn_save_prov_${pId}" type="button">保存</button>`);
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
    wireProviderDialog(pId, p, { isVaultProv, generic, allowAuth });
    storeProviderDialogSnap();
  }

  // Key 池表格：行 + 节标题计数。只重建 tbody 与标题，表单字段与「全部校验」
  // 按钮不动（批量校验的进度不被重绘冲掉）。
  function buildProviderKeyTable(pId, p) {
    const dlg = $('providerDialog');
    if (!dlg || dlg.hidden || dlg.dataset.providerId !== pId) return;
    const keys = p.api_keys || [];
    const addModel = $(`btn_add_model_${pId}`);
    if (addModel) {
      addModel.hidden = p.enabled === false || !keys.some((key) => key && key.enabled !== false && key.key);
      addModel.disabled = state.verifyingProvider === pId;
    }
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
    tbody.innerHTML = keys.length ? '' : '<p class="card-pad text-xs text-muted">还没有 Key</p>';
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

  function showProviderKeySaveStatus(pId, message) {
    const dlg = $('providerDialog');
    if (dlg?.hidden || dlg?.dataset.providerId !== pId) return;
    const status = $('providerKeySaveStatus');
    status.textContent = message;
    status.hidden = false;
  }

  async function removeProviderKey(pId, key, keyLabel, saveImmediately) {
    if (savingProviderKey) return;
    const current = state.config;
    const provider = current?.providers?.[pId];
    const keys = provider?.api_keys || [];
    const keyRef = key.id || keyLabel;
    const idx = keys.findIndex((entry) => entry && (entry.id || entry.label) === keyRef);
    if (idx < 0) return toast('这把 Key 已不存在', 'warn');
    const remaining = keys.filter((_, i) => i !== idx);
    if (!saveImmediately) {
      provider.api_keys = remaining;
      renderProvidersList();
      showProviderKeySaveStatus(pId, `已移除 Key「${keyLabel}」，点「保存」生效。`);
      return;
    }

    const next = structuredClone(current);
    next.providers[pId].api_keys = structuredClone(remaining);
    const dialog = $('providerDialog');
    savingProviderKey = true;
    dialog.inert = true;
    showProviderKeySaveStatus(pId, `正在保存 Key「${keyLabel}」的删除…`);
    state.config = next;
    try {
      const message = `已从本机删除 Key「${keyLabel}」并保存`;
      if (await persistConfig(message)) {
        storeProviderDialogSnap();
        showProviderKeySaveStatus(pId, message);
      } else {
        if (state.config === next) state.config = current;
        storeProviderDialogSnap();
        renderProvidersList();
        showProviderKeySaveStatus(pId, `Key「${keyLabel}」删除未保存，请重试。`);
      }
    } finally {
      dialog.inert = false;
      savingProviderKey = false;
    }
  }

  // Key 行（.krow）：启用开关 / 标签+掩码+被引用数（无权重框，v2.1 §1.8）/
  // 状态+最近测试时间（冷却中在状态旁给「立即解除」）/ 校验 +「⋯」菜单。
  function buildProviderKeyRow(pId, p, k, idx, isVaultProv) {
    const row = ce('div');
    row.className = 'krow';
    const keyLabel = k.label || k.id || `key-${idx}`;
    const cdInfo = findKeyCooldown(pId, k, idx);
    // 归属只看 Key 自身的 origin（缺失时回落到供应商 origin）：中枢托管供应商
    // 允许本地 Key 与中枢 Key 共存（约定 C）。Hub 控制台的 Key 一律是中枢的。
    const keyOrigin = String(k.origin || '').trim().toLowerCase()
      || (isHubMode() || p.origin === 'vault' ? 'vault' : 'local');
    const vaultKey = !isHubMode() && keyOrigin === 'vault';
    const keyIsVault = isHubMode() || keyOrigin === 'vault';
    const refs = routesUsingKey(pId, keyLabel);
    const lastUsed = isHubMode() && hubUsageWord(pId, lastUsedDateForProvider(pId, keyLabel), keyLabel);

    const failureNotes = (isHubMode() ? hubKeyFailures() : [])
      .filter((failure) => failure.provider === pId && failure.label === keyLabel)
      .map((failure) => dotWord(failure.fault ? 'err' : 'warn', `${failure.node}：${keyFailureText(failure)} · ${keyFailureTime(failure)}`)).join('');
    row.innerHTML = `
      <span class="k-enable-cell"></span>
      <div class="krow-info">
        <div class="krow-n">
          ${lineText(keyLabel)}
          ${k.auth_type === 'oauth_device' ? '<span class="pill pill--accent">OAuth</span>' : ''}
          ${!isHubMode() ? `<span class="pill${keyIsVault ? ' pill--accent' : ''}">${keyIsVault ? 'Hub 同步' : '本地添加'}</span>` : ''}
        </div>
        <div class="krow-s">
          ${renderKeyCell(k, vaultKey, idx)}
          ${k.project_id ? lineText(`· 项目 ${k.project_id}${k.location ? `（${k.location}）` : ''}`) : ''}
          ${refs.length ? lineText('· 用于 ' + refs.length + ' 个模型') : ''}
          ${lastUsed ? lineText(lastUsed) : ''}
        </div>
      </div>
      <div class="krow-st k-status-cell">${keyStatusCellHtml(k, cdInfo.sec, cdInfo.target)}</div>
      <div class="krow-a">
        <button class="btn btn--sm btn--ghost btn_test_k" type="button" title="校验这把上游凭据">校验</button>
        <span class="key-menu-slot"></span>
      </div>
      ${failureNotes ? `<div class="krow-fault">${failureNotes}</div>` : ''}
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
      if (!vaultKey) {
        menuItems.push({ label: isHubMode() ? '编辑 Key' : '编辑本地 Key', onClick: () => openProviderKeyEdit(pId, k) });
      }
      for (const model of modelNamesUsingKey(pId, keyLabel)) {
        menuItems.push({
          label: `查看绑定：${model}`,
          onClick: async () => {
            if (!await requestCloseProviderDialog()) return;
            switchTab('models');
            openModelEditDialog(model);
          },
        });
      }
      if (!isHubMode()) {
        menuItems.push({
          label: '解除冷却',
          cls: 'btn_clear_k_cd',
          title: '立即解除此 Key 的冷却',
          danger: true,
          onClick: () => clearSingleCooldown(cdInfo.target),
        });
      }
      menuItems.push({
        label: isVaultProv ? '从本机删除' : '删除此 Key',
        cls: 'btn_del_k',
        danger: true,
        onClick: async () => {
          const refsNow = routesUsingKey(pId, keyLabel);
          if (refsNow.length > 0) {
            const ok = await confirmDialog({
              title: '删除正在被引用的 Key',
              message: `以下模型或通道正在使用 Key [${keyLabel}]：\n${refsNow.join('\n')}\n\n删除后请求可能失败。可先取消，从 Key 菜单查看并更换绑定。`,
              confirmText: '仍要删除',
            });
            if (!ok) return;
          }
          await removeProviderKey(pId, k, keyLabel, isVaultProv);
        },
      });
      menuSlot.appendChild(buildMenu(menuItems, { label: `Key ${keyLabel} 的更多操作` }));
    }
    return row;
  }

  function providerOriginPill(provider) {
    if (isHubMode()) return '';
    return provider.origin === 'vault' ? '<span class="pill pill--accent">Hub 同步</span>' : '<span class="pill">本地添加</span>';
  }

  // Some password managers fill credential controls before the operator edits
  // them. Only a draft entered in the focused field counts when closing.
  function watchProviderKeyDraft(input) {
    input.addEventListener('input', () => {
      if (document.activeElement === input) input.dataset.edited = '1';
    });
  }

  function enteredProviderKeyDraft(input) {
    return Boolean(input?.dataset.edited && input.value.trim());
  }

  function localKeyEditDirty(form) {
    if (!form || form.hidden || !form.dataset.keyRef) return false;
    const { key_name: name, rpm, secret, project, location } = form.elements;
    if ([project, location].some((field) => field?.dataset.edited && field.value.trim() !== field.defaultValue)) return true;
    return Boolean((name.dataset.edited && name.value.trim() !== name.defaultValue) ||
      (rpm.dataset.edited && Number(rpm.value) !== Number(rpm.defaultValue)) || enteredProviderKeyDraft(secret));
  }

  function focusPendingLocalKeyEdit(form) {
    if (!localKeyEditDirty(form)) return false;
    form.elements.key_name.focus();
    toast('请在 Key 编辑框中确定或取消修改', 'warn');
    return true;
  }

  function keyEditFields(form) {
    const { key_name: name, rpm, secret, project, location } = form.elements;
    return [name, rpm, secret, project, location].filter(Boolean);
  }

  function closeLocalKeyEdit(form) {
    form.reset();
    delete form.dataset.keyRef;
    for (const field of keyEditFields(form)) delete field.dataset.edited;
    form.hidden = true;
  }

  function openProviderKeyEdit(pId, key) {
    const form = $(`edit_key_${pId}`);
    if (focusPendingLocalKeyEdit(form)) return;
    form.reset();
    form.dataset.keyRef = key.id || key.label;
    for (const field of keyEditFields(form)) delete field.dataset.edited;
    const { project, location } = form.elements;
    if (project) {
      project.value = project.defaultValue = key.project_id || '';
      location.value = location.defaultValue = key.location || '';
    }
    form.elements.key_name.value = form.elements.key_name.defaultValue = key.label || key.id;
    form.elements.rpm.value = form.elements.rpm.defaultValue = key.max_rpm || '';
    form.elements.secret.disabled = key.auth_type === 'oauth_device';
    form.elements.secret.placeholder = form.elements.secret.disabled ? '通过 OAuth 重新授权更新' : '留空保留原 Key';
    form.hidden = false;
    form.elements.key_name.focus();
  }

  // Labels are routing references. Applying a rename together with the key
  // preserves explicit bindings and avoids a partial update on save conflicts.
  function updateKeyBindings(cfg, pId, before, after) {
    const names = new Map(before.filter(Boolean).map((key) => [key.id || key.label, key.label || key.id]));
    const renames = new Map();
    for (const key of after.filter(Boolean)) {
      const previous = names.get(key.id || key.label);
      if (previous && previous !== key.label) renames.set(previous, key.label);
    }
    if (!renames.size) return false;
    const relabel = (candidates) => {
      for (const candidate of candidates || []) {
        if (candidate?.provider === pId && renames.has(candidate.key_label)) candidate.key_label = renames.get(candidate.key_label);
      }
    };
    for (const route of Object.values(cfg.agent_models || {})) {
      relabel(route?.candidates);
      if (route?.active_key?.startsWith(pId + ':')) {
        const label = route.active_key.slice(pId.length + 1);
        if (renames.has(label)) route.active_key = pId + ':' + renames.get(label);
      }
    }
    for (const candidates of Object.values(cfg.kb_models || {})) relabel(candidates);
    return true;
  }

  function wireProviderKeyEdit(pId, isVaultProv) {
    const form = $(`edit_key_${pId}`);
    if (!form) return;
    const button = form.querySelector('[type="submit"]');
    clk(form.querySelector('[data-cancel-key-edit]'), () => {
      if (!button.disabled) closeLocalKeyEdit(form);
    });
    rejectMultilineKeyPaste(form.elements.secret);
    for (const field of keyEditFields(form)) watchProviderKeyDraft(field);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled || form.hidden || !form.dataset.keyRef) return;
      const current = state.config;
      const provider = current?.providers?.[pId];
      const keys = provider?.api_keys || [];
      const idx = keys.findIndex((entry) => entry && (entry.id || entry.label) === form.dataset.keyRef);
      const key = keys[idx];
      if (!key) return toast('这把 Key 已不存在', 'warn');
      if (!isHubMode() && (key.origin || provider.origin) === 'vault') return toast('只能编辑本地 Key', 'warn');
      const label = form.elements.key_name.value.trim();
      const secret = form.elements.secret.disabled ? '' : form.elements.secret.value.trim();
      const rpm = Number(form.elements.rpm.value);
      if (!label) return toast('请输入 Key 名称', 'warn');
      if (keys.some((entry, i) => i !== idx && (entry?.label || entry?.id) === label)) return toast('Key 名称已存在', 'warn');
      if (/\s/.test(secret)) return toast('请填写一把完整的 API Key', 'warn');
      if (!Number.isSafeInteger(rpm) || rpm < 0) return toast('Key RPM 必须是非负整数', 'warn');
      const edited = { ...key, id: key.id || key.label, label };
      if (rpm) edited.max_rpm = rpm;
      else delete edited.max_rpm;
      if (secret && secret !== key.key) {
        edited.key = secret;
        delete edited.last_test;
      }
      if (form.elements.project) {
        if (!setKeyProject(edited, form.elements.project.value, form.elements.location.value)) return;
        // 换了项目，之前的校验结论不再算数。
        if (edited.project_id !== key.project_id || edited.location !== key.location) delete edited.last_test;
      }
      if (isVaultProv) {
        const next = structuredClone(current);
        const updated = next.providers[pId].api_keys;
        updated[idx] = edited;
        updateKeyBindings(next, pId, keys, updated);
        button.disabled = true;
        state.config = next;
        const saved = await persistConfig('本地 Key 已保存');
        button.disabled = false;
        if (!saved) {
          if (state.config === next) state.config = current;
          refreshProviderDialogKeys(pId);
          return;
        }
        closeLocalKeyEdit(form);
        storeProviderDialogSnap();
      } else {
        keys[idx] = edited;
        closeLocalKeyEdit(form);
        renderProvidersList();
        toast('已修改 Key，保存供应商后生效', 'info');
      }
    });
  }

  // 状态、校验时间和冷却解除都同行；截断时悬停可读详情。
  function keyStatusCellHtml(k, cooldownSec, cdTarget) {
    const st = keyStatusView(k, cooldownSec);
    const lt = k && keyTest(k);
    const testedAt = lt?.verdict && lt.at ? fmtTime(lt.at) : '';
    const extra = cooldownSec > 0 ? formatCooldown(cooldownSec) + '后恢复' : testedAt ? testedAt + '校验' : '';
    const detail = [st.title, extra].filter(Boolean).join(' · ');
    return `<span class="dot ${st.dot}" aria-hidden="true"></span>
      <span class="clip-text" title="${eh(detail)}">${eh(st.word)}${extra ? `<span class="text-muted"> · ${eh(extra)}</span>` : ''}</span>
      ${cooldownSec > 0 ? `<button class="text-link btn_clear_k_cd_inline" data-cd-target="${eh(cdTarget || '')}" type="button" title="到期前手动恢复调度">立即解除</button>` : ''}`;
  }

  // Hub verdicts live for the page session only: saving them would bump the
  // config version and make every node sync again.
  const hubKeyTests = new WeakMap();
  const keyTest = (k) => (isHubMode() ? hubKeyTests.get(k) : k.last_test);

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
    hub_unreachable: '请到节点测',
    not_checkable: '请到节点测',
  };

  const REASON_DETAIL = {
    hub_unreachable: 'Hub 连不上这个上游（网络或地区限制）',
    not_checkable: '这个上游的模型列表不验 Key，需要在节点做模型测试',
  };

  function reasonWord(reason) {
    return REASON_HUMAN[reason] || '校验未完成';
  }

  function keyStatusView(k, cooldownSec) {
    if (cooldownSec > 0) {
      return { dot: 'dot--warn', word: `冷却 ${formatCooldown(cooldownSec)}`, title: `冷却 ${formatCooldown(cooldownSec)}（到期后自动恢复）` };
    }
    const lt = keyTest(k);
    if (lt?.verdict === 'valid') {
      return { dot: 'dot--ok', word: `校验通过 · ${lt.latency_ms}ms`, title: '上游模型列表接受此 Key' };
    }
    if (lt?.verdict === 'invalid' || lt?.verdict === 'unknown') {
      return {
        dot: lt.verdict === 'invalid' ? 'dot--err' : 'dot--warn',
        word: lt.verdict === 'invalid' ? reasonWord(lt.reason) : `无法确认 · ${reasonWord(lt.reason)}`,
        title: [REASON_DETAIL[lt.reason], lt.error || reasonWord(lt.reason), lt.status ? `HTTP ${lt.status}` : '', lt.at ? fmtTime(lt.at) : ''].filter(Boolean).join(' · '),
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
    wireProviderKeyEdit(pId, isVaultProv);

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
          reveal.setAttribute('aria-pressed', String(masked));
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

    // 本地 Key 逐把录入，标签供模型路由绑定。
    const addKeyBtn = q(`#btn_add_key_${pId}`);
    if (addKeyBtn) {
      const label = q(`#new_key_lbl_${pId}`);
      const value = q(`#new_key_val_${pId}`);
      rejectMultilineKeyPaste(value);
      watchProviderKeyDraft(label);
      watchProviderKeyDraft(value);
      addKeyBtn.form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (addKeyBtn.disabled) return;
        const p = state.config?.providers?.[pId];
        if (!p) return;
        const lbl = label.value.trim();
        const val = value.value.trim();
        if (!val) return toast('请填写密钥内容', 'warn');
        // 中枢托管供应商上添加的一律是本地 Key（origin=local，可增删改）；
        // Hub 控制台加的 Key 归中枢（origin=vault）。
        const newOrigin = isVaultProv ? 'local' : (isHubMode() ? 'vault' : 'local');
        const parsed = namedApiKey(val, lbl, p.api_keys || [], newOrigin);
        if (parsed.error) return toast(parsed.error, 'warn');
        const project = q(`#new_key_prj_${pId}`);
        const location = q(`#new_key_loc_${pId}`);
        if (project && !setKeyProject(parsed.key, project.value, location.value)) return;
        const previousKeys = p.api_keys;
        p.api_keys = [...(previousKeys || []), parsed.key];
        if (isVaultProv) {
          addKeyBtn.disabled = true;
          const saved = await persistConfig(`已添加本地 Key「${parsed.key.label}」`);
          addKeyBtn.disabled = false;
          if (!saved) {
            p.api_keys = previousKeys;
            refreshProviderDialogKeys(pId);
            return;
          }
          storeProviderDialogSnap();
        } else {
          renderProvidersList();
        }
        label.value = '';
        value.value = '';
        if (project) project.value = location.value = '';
        delete label.dataset.edited;
        delete value.dataset.edited;
        label.focus();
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
        const localKeys = state.config?.providers?.[pId]?.api_keys || [];
        const localLabels = new Set(localKeys.map((k) => k.label || k.id).filter(Boolean));
        const missing = (Array.isArray(manifestProv.keys) ? manifestProv.keys : []).filter((lbl) => !localLabels.has(lbl));
        if (missing.length === 0) {
          emptyMsg('中枢清单中没有本地缺失的 Key 标签');
          return;
        }
        for (const lbl of missing) {
          const pill = ce('button');
          pill.type = 'button';
          pill.className = 'probe-pill';
          pill.innerHTML = lineText(lbl);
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
              storeProviderDialogSnap();
              showProviderKeySaveStatus(pId, '所选 Key 已保存到本机。');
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
            if ($('providerDialog').dataset.providerId === pId) {
              buildProviderDialog(pId);
              showProviderKeySaveStatus(pId, '供应商与 Key 已重新拉取并保存到本机。');
            }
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

    // 底部按钮在弹框的 foot 区，不在 body 里：用全局 $() 找（弹框同级只有一个）。
    const saveBtn = $(`btn_save_prov_${pId}`);
    if (saveBtn) {
      clk(saveBtn, async () => {
        if (focusPendingLocalKeyEdit($(`edit_key_${pId}`))) return;
        const current = state.config;
        const cur = structuredClone(current.providers[pId]);
        cur.name = q(`#ed_p_name_${pId}`).value.trim();
        if (!cur.name) return toast('请输入供应商名称', 'warn');
        if (!readProviderEndpoints(`ed_p_${pId}`, cur, ctx.generic)) return;
        if (!readProviderAdvanced(`ed_p_${pId}`, cur, ctx.allowAuth)) return;
        delete cur.refresh_every;
        delete cur.auto_include;

        if (isHubMode()) {
          cur.origin = 'vault';
          (cur.api_keys || []).forEach((key) => { if (key) key.origin = 'vault'; });
        }
        const next = structuredClone(current);
        next.providers[pId] = cur;
        const renamed = updateKeyBindings(next, pId, providerDialogBackup?.data.api_keys || [], cur.api_keys || []);
        state.config = next;
        const saved = await persistConfig('供应商保存成功', renamed ? undefined : { scope: 'providers', key: pId, value: cur });
        if (saved) {
          delete state.probedModelsByProvider[pId];
          state.activeEditorKey = null;
          dlgCloseProviderDialog();
          renderProvidersList();
        } else if (state.config === next) {
          state.config = current;
        }
      });
    }

    clk($(`btn_add_model_${pId}`), async () => {
      if (!await requestCloseProviderDialog()) return;
      switchTab('models');
      openAddModelDialog(pId);
    });
    renderProviderPresetUpdate(pId);
    clk($(`btn_update_preset_${pId}`), async (event) => {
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
      const request = { provider: pId, key_id: k.id || '', key_label: keyLabel, include_models: includeModels };
      // Send the Key on screen, so one added but not yet saved is the one checked.
      const prov = state.config?.providers?.[pId];
      if (isHubMode() && prov?.base_url && k.key && !k.key.includes('*')) {
        Object.assign(request, { api_key: k.key, base_url: keyAddress(prov, k), api_type: prov.api_type });
      }
      const res = await window.HOST.verifyKey(request);
      if (res?.persisted && res.last_test) k.last_test = res.last_test;
      else if (isHubMode() && res?.last_test) hubKeyTests.set(k, res.last_test);
      return res || { verdict: 'unknown' };
    } catch (err) {
      return { verdict: 'unknown', error: scrubUiText(err.message) };
    }
  }

  async function checkProviderKey(pId, k, keyLabel, btn) {
    if ($(`ed_p_${pId}_auto`)?.addressesChanged?.()) return toast('请先保存地址，再校验 Key', 'warn');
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
    if (btn?.disabled) return;
    if ($(`ed_p_${pId}_auto`)?.addressesChanged?.()) return toast('请先保存地址，再校验 Key', 'warn');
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
    if (leaving === 'nodes' && tab !== 'nodes' && nodeDialogState.open) closeNodeEditDialog();

    $('navSeg')?.querySelectorAll('.seg-btn').forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle('active', active);
      if (active) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });

    const views = {
      models: $('viewModels'),
      providers: $('viewProviders'),
      nodes: $('viewNodes'),
      activity: $('viewActivity'),
      settings: $('viewSettings'),
    };

    for (const [k, v] of Object.entries(views)) {
      if (v) v.hidden = k !== tab;
    }

    renderConfigTab();
    if (tab === 'activity') {
      if (window.HOST.capabilities.usageAndTraces) loadActivityData();
      if (isHubMode() && window.HOST.getToken() && leaving !== tab) { renderStatsView(); loadNodesData(); }
    }

    if (tab === 'nodes') {
      renderNodesList();
      loadNodesData();
    }

    if (tab === 'models') {
      renderAccessCard();
      if (window.HOST.capabilities.usageAndTraces) refreshModelActivity();
      refreshModelsConfig();
    }

    if (tab === 'settings' && !isHubMode() && window.HOST.getToken()) { loadProviderMetadata(); refreshCooldowns(); }

    if (tab === 'providers' && window.HOST.getToken()) {
      if (isHubMode()) loadNodesData();
      else {
        loadProviderMetadata();
        refreshProviderUsage();
        refreshCooldowns();
      }
    }
    if (tab === 'providers' && !isHubMode() && window.HOST.capabilities.vaultClient) {
      loadVaultManifest().then((manifest) => {
        const srcSel = $('newProvSource');
        if (manifest && srcSel && srcSel.value === 'vault' && state.creatingProvider) {
          renderVaultProviderPicks();
        }
      });
    }
  }

  function renderConfigTab({ saved = false } = {}) {
    if (!state.config) return;
    const tab = state.activeTab;
    if (tab === 'providers' || tab === 'models') renderTabList(tab);
    else if (tab === 'settings' && (saved || !settingsDirtyCount())) renderSettingsView();
  }

  function displayConfig(cfg, options) {
    state.config = cfg;
    $('configVersionDisplay').textContent = `配置 v${cfg._version || 1}`;
    renderConfigTab(options);
    // The user can reach Models before the initial config request completes.
    if (state.activeTab === 'models') renderAccessCard();
    if (!isHubMode() && state.activeTab === 'activity') refreshOverviewProviderNames();
  }

  let refreshingModelsConfig = false;

  function canRefreshModelsConfig() {
    return state.activeTab === 'models' && !document.hidden && window.HOST.getToken() &&
      !document.querySelector('.dialog:not([hidden])') && !settingsDirtyCount();
  }

  async function refreshModelsConfig() {
    const current = state.config;
    if (!current || refreshingModelsConfig || !canRefreshModelsConfig()) return;
    refreshingModelsConfig = true;
    try {
      // Full exposes the local config version through a small, in-memory health response.
      if (!isHubMode()) {
        const health = await fetch('/healthz', { cache: 'no-store' });
        if (!health.ok || (await health.json()).config_version === current._version) return;
      }
      if (state.config !== current || !canRefreshModelsConfig()) return;
      const cfg = await window.HOST.getConfig();
      if (cfg?._version !== undefined && cfg._version !== current._version &&
          state.config === current && canRefreshModelsConfig()) displayConfig(cfg);
    } catch (_) {
      // Keep the current view if a background fetch fails.
    } finally {
      refreshingModelsConfig = false;
    }
  }

  let configLoadID = 0;
  let configRevision;

  // A successful empty response is data; a failure (including a JSON error
  // envelope) is not. Only snapshots from the current login may be reused.
  function setHubLoad(key, status) {
    const revision = window.HOST.sessionRevision;
    const old = state[key];
    state[key] = { revision, status, hasData: status === 'ready' || Boolean(old?.revision === revision && old.hasData) };
  }

  let hubConfigRequest;
  function hubOverviewConfig(revision) {
    if (hubConfigRequest?.revision === revision) return hubConfigRequest.promise;
    const request = { revision };
    hubConfigRequest = request;
    request.promise = window.HOST.getConfig().finally(() => {
      if (hubConfigRequest === request) hubConfigRequest = null;
    });
    return request.promise;
  }

  function refreshHubOverview() {
    return loadData(undefined, { forceNodes: true });
  }

  async function loadData(prefetchedConfig, { forceNodes = false } = {}) {
    if (!window.HOST.getToken()) return;
    const revision = window.HOST.sessionRevision;
    const loadID = ++configLoadID;
    const tab = state.activeTab;
    const overview = tab === 'activity';
    const hub = isHubMode();
    if (hub) {
      setHubLoad('hubConfigLoad', 'loading');
      if (overview) renderStatsView();
    }
    const configTask = prefetchedConfig || (hub && overview ? hubOverviewConfig(revision) : window.HOST.getConfig());
    const otherTask = hub
      ? (['activity', 'nodes', 'providers'].includes(tab) ? loadNodesData({ force: forceNodes }) : null)
      : overview ? loadActivityData() : null;
    try {
      const cfg = await configTask;
      if (loadID !== configLoadID || revision !== window.HOST.sessionRevision) return;
      if (hub) {
        if (cfg?.ok === false || !Number.isSafeInteger(cfg?._version) || cfg._version < 1) throw new Error('配置读取失败');
        setHubLoad('hubConfigLoad', 'ready');
      }
      if (cfg?._version !== undefined && (configRevision !== revision || Number(cfg._version) >= Number(state.config?._version || 0))) {
        configRevision = revision;
        displayConfig(cfg);
      }

      if (!isHubMode() && (state.activeTab === 'providers' || state.activeTab === 'settings')) loadProviderMetadata();
      if (window.HOST.capabilities.systemUpdate && !state.systemVersion && window.HOST.getSystemVersion) {
        window.HOST.getSystemVersion().then((v) => {
          if (revision !== window.HOST.sessionRevision) return;
          setBrandVersion(v);
          if (v?.ok) {
            state.systemVersion = v;
            renderSystemVersion();
          }
        }).catch(() => {});
      }
    } catch (e) {
      if (loadID !== configLoadID || revision !== window.HOST.sessionRevision) return;
      if (hub) {
        setHubLoad('hubConfigLoad', 'error');
        if (state.activeTab !== 'activity') toast('配置加载失败，可在概览重试', 'err');
      } else toast(`数据加载失败: ${e.message}`, 'err');
    }
    if (hub && state.activeTab === 'activity') renderStatsView();
    await otherTask;
  }

  function loadProviderMetadata() {
    if (!state.extraPresetsLoaded && window.HOST.getPresetsExtra) {
      state.extraPresetsLoaded = true;
      window.HOST.getPresetsExtra().then((res) => {
        if (res?.ok && Array.isArray(res.presets)) {
          mergeExtraPresets(res.presets);
          if (state.activeTab === 'providers') renderProvidersList();
        }
      }).catch(() => {});
    }
    refreshPresetUpdateFlags();
  }

  const nodesUsageTTL = 15000;
  let cachedNodesUsage;
  let nodesRequest;

  window.addEventListener('llmproxy:session-change', () => {
    if (!isHubMode()) return;
    state.nodes = [];
    state.config = null;
    cachedNodesUsage = nodesRequest = hubConfigRequest = null;
    if (state.activeTab === 'activity') renderStatsView();
  });

  function paintHubNodeLoad() {
    if (state.activeTab === 'nodes' && !nodeDialogState.open) renderNodesList();
    if (state.activeTab === 'activity') renderStatsView();
  }

  function loadNodesData({ usage = true, force = false, afterMutation = false } = {}) {
    const revision = window.HOST.sessionRevision;
    if (!window.HOST.getToken()) return;
    if (!afterMutation && nodesRequest?.revision === revision && (nodesRequest.usage || !usage)) return nodesRequest.promise;
    if (!force && usage && cachedNodesUsage?.revision === revision && Date.now() < cachedNodesUsage.until &&
        state.hubNodesLoad?.status === 'ready' && state.hubReportsLoad?.status === 'ready') return;
    const request = { revision, usage };
    nodesRequest = request;
    setHubLoad('hubNodesLoad', 'loading');
    if (usage) setHubLoad('hubReportsLoad', 'loading');
    // Don't rebuild a populated list while its background refresh is pending.
    if (!state.hubNodesLoad.hasData || state.activeTab === 'activity') paintHubNodeLoad();
    request.promise = (async () => {
      try {
        const res = await window.HOST.getNodes(usage);
        if (request !== nodesRequest || revision !== window.HOST.sessionRevision) return;
        if (!res?.ok || !Array.isArray(res.nodes)) throw new Error('节点读取失败');
        const previous = new Map(state.nodes.map((node) => [node.id, node]));
        state.nodes = res.nodes.map((node) => {
          const prior = previous.get(node.id);
          if (usage || cachedNodesUsage?.revision !== revision || !prior?.usage?.date) return node;
          return { ...node, usage: prior.usage, provider_use: prior.provider_use, key_use: prior.key_use, key_failures: prior.key_failures,
            last_binary_version: !node.last_seen || prior.usage.updated_at >= node.last_seen ? prior.last_binary_version : node.last_binary_version };
        });
        setHubLoad('hubNodesLoad', 'ready');
        if (usage) {
          setHubLoad('hubReportsLoad', 'ready');
          cachedNodesUsage = { revision, until: Date.now() + nodesUsageTTL };
        }
        if (state.activeTab === 'providers') repaintProviderStatuses();
      } catch (_) {
        if (request !== nodesRequest || revision !== window.HOST.sessionRevision) return;
        setHubLoad('hubNodesLoad', 'error');
        if (usage) setHubLoad('hubReportsLoad', 'error');
      } finally {
        if (nodesRequest === request) {
          nodesRequest = null;
          if (revision === window.HOST.sessionRevision) paintHubNodeLoad();
        }
      }
    })();
    return request.promise;
  }

  async function refreshPresetUpdateFlags() {
    if (isHubMode() || typeof window.HOST.getPresetStatus !== 'function') return;
    const config = state.config;
    const res = await window.HOST.getPresetStatus().catch(() => null);
    if (config !== state.config) return;
    const rows = res?.ok && Array.isArray(res.providers) ? res.providers : [];
    state.presetUpdateFlags = Object.fromEntries(rows.filter((row) => row?.has_update && row.latest_version)
      .map((row) => [row.id, row.latest_version]));
    updatePresetSyncStatus(res);
    if (state.activeTab === 'providers') renderProvidersList();
    renderProviderPresetUpdate($('providerDialog').dataset.providerId);
  }

  function renderProviderPresetUpdate(pId) {
    const button = $(`btn_update_preset_${pId}`);
    if (!button) return;
    const update = state.presetUpdateFlags[pId];
    button.hidden = !update;
    button.textContent = update ? `更新适配至 ${presetVersionLabel(update)}` : '';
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

  function presetVersionLabel(version) {
    return `v${String(version).trim().replace(/^v/, '')}`;
  }

  function providerView(pId, p, reportDay) {
    const keys = (p.api_keys || []).filter(Boolean);
    const hub = isHubMode();
    const off = p.enabled === false;
    const lastUsed = hub ? lastUsedDateForProvider(pId) : state.providerLastUsed?.[pId] || '';
    const view = { pId, p, keys, off, lastUsed, rank: 3, status: { dot: 'off', label: '已停用' },
      keySegs: keys.map((key) => (off || key.enabled === false ? 'off' : 'ok')) };
    if (off) return view;
    if (hub) {
      const failures = hubKeyFailures().filter((failure) => failure.provider === pId);
      const failing = new Set(failures.map((failure) => failure.label));
      keys.forEach((key, index) => {
        const own = failures.filter((failure) => failure.label === (key.label || key.id));
        if (own.length) view.keySegs[index] = own.some((failure) => failure.fault) ? 'err' : 'warn';
      });
      view.status = lastUsed
        ? { dot: 'ok', label: lastUsedWord(lastUsed) }
        : { dot: 'off', label: reportDay ? '无成功记录' : '暂无日报' };
      view.statusTitle = [reportDay && `最新日报 ${reportDay}`, lastUsed && `最近成功 ${lastUsed}`,
        hubUsageWord(pId, lastUsed)].filter(Boolean).join(' · ');
      if (failing.size) {
        view.rank = 1;
        view.status = { dot: failures.some((failure) => failure.fault) ? 'err' : 'warn', label: `${failing.size} 把异常` };
        view.statusTitle = failures.map((failure) => `${failure.label}：${keyFailureText(failure)} · ${failure.node}`).join('\n');
      }
      return view;
    }

    let enabled = 0;
    let invalid = 0;
    let cooling = 0;
    keys.forEach((key, index) => {
      if (key.enabled === false) return;
      enabled++;
      if (keyHealthFlag(key) === false) {
        invalid++;
        view.keySegs[index] = 'err';
      } else if (findKeyCooldown(pId, key, index).sec > 0) {
        cooling++;
        view.keySegs[index] = 'warn';
      }
    });
    view.statusTitle = lastUsed ? `最近成功 ${lastUsed}`
      : state.providerLastUsed === null ? '暂无用量数据' : '近 7 天无成功记录';
    if (!enabled) {
      view.rank = 0;
      view.status = { dot: 'warn', label: keys.length ? '无启用 Key' : '无 Key' };
    } else if (invalid) {
      view.rank = 1;
      view.status = { dot: 'err', label: `${invalid} 把失效` };
    } else if (cooling) {
      view.rank = 2;
      view.status = { dot: 'warn', label: `${cooling} 把冷却中` };
    } else {
      view.status = { dot: 'ok', label: '正常' };
    }
    return view;
  }

  // 使用数据：Hub 存的是 provider_use（供应商 → 最近使用日期），取各节点最大值。
  function lastUsedDateForProvider(pId, keyLabel) {
    let best = '';
    for (const node of state.nodes || []) {
      const d = keyLabel ? node.key_use?.[pId]?.[keyLabel] : node.provider_use?.[pId];
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d > best) best = d;
    }
    return best;
  }

  function hubUsageWord(provider, date, label) {
    const word = lastUsedWord(date);
    const reportDay = hubReportDay();
    let success = 0;
    let failed = 0;
    let limited = 0;
    for (const { usage, enabled } of state.nodes) {
      if (!reportDay || enabled === false || usage?.date !== reportDay) continue;
      const stats = label ? usage.keys?.find((key) => key.provider === provider && key.label === label) : usage.providers?.[provider];
      success += Number(stats?.successes ?? stats) || 0;
      failed += Number(stats?.failed) || 0;
      limited += Number(stats?.rate_limited) || 0;
    }
    if (!success && !failed) return word;
    const counts = `${reportDay.slice(5)} 成功 ${success} · 失败 ${failed}${limited ? ` · 429 ${limited}` : ''}`;
    return word ? `${word} · ${counts}` : counts;
  }

  function todayStr() {
    if (isHubMode()) return new Date(Date.now() + 28800000).toISOString().slice(0, 10);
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

  function lastUsedWord(dateStr) {
    const d = daysSince(dateStr);
    if (!Number.isFinite(d) || d < 0) return '';
    if (d === 0) return '今天用过';
    if (d === 1) return '昨天用过';
    return `${d} 天前用过`;
  }

  function openProviderFromStats(pId) {
    if (!state.config?.providers?.[pId]) return;
    switchTab('providers');
    state.activeEditorKey = `p_${pId}`;
    state.creatingProvider = false;
    syncProviderDialogs();
  }

  function buildProviderList(views) {
    const list = ce('div');
    list.className = 'gcard provider-list';
    for (const view of views) {
      const { pId, p, keys, off, status } = view;
      const name = p.name || pId;
      const origin = isHubMode() ? '' : p.origin === 'vault' ? 'Hub 同步' : '本地添加';
      const update = state.presetUpdateFlags[pId];
      const row = listRow({
        tag: 'button',
        cls: 'provider-row',
        logo: name,
        off,
        title: lineText(name),
        sub: eh([origin, providerProtocols(p).map(protocol => PROTOCOL_LABELS[protocol]).join(' / '),
          update ? `可更新到 ${presetVersionLabel(update)}` : ''].filter(Boolean).join(' · ')),
        status,
        extra: ' ',
        onOpen: () => {
          state.activeEditorKey = `p_${pId}`;
          state.creatingProvider = false;
          syncProviderDialogs();
        },
      });
      row.dataset.provider = pId;
      paintProviderStatus(row, view);
      list.appendChild(row);
    }
    return list;
  }

  // Key 健康条：每把 Key 一段，颜色同状态色，后跟「N/M 可用」。
  function keyHealthHtml(segs) {
    const ok = segs.filter((seg) => seg === 'ok').length;
    const text = segs.length ? `${ok}/${segs.length} 可用` : '0 把';
    const bars = (segs.length ? segs : ['off']).slice(0, 8)
      .map((seg) => `<i class="key-seg key-seg--${seg}"></i>`).join('');
    return `<span class="key-health"><span class="key-health-bars" aria-hidden="true">${bars}</span><span class="clip-text">${text}</span></span>`;
  }

  function paintProviderStatus(row, { status, statusTitle, rank, lastUsed, keySegs }) {
    const health = row.querySelector('.row-extra');
    health.innerHTML = keyHealthHtml(keySegs);
    health.title = health.textContent;
    const cell = row.querySelector('.row-status');
    cell.firstElementChild.className = `dot dot--${status.dot}`;
    cell.lastElementChild.textContent = status.label;
    cell.title = statusTitle ? `${status.label} · ${statusTitle}` : status.label;
    row.dataset.rank = String(rank);
    row.dataset.lastUsed = lastUsed;
  }

  function repaintProviderStatuses(affected) {
    const rows = [...$('providersList').querySelectorAll('.provider-row:not(.row--off)')];
    // Disabled rows sit after the enabled ones in the same list; reordering stays above them.
    const tail = rows.length ? rows[rows.length - 1].nextElementSibling : null;
    const reportDay = isHubMode() ? hubReportDay() : '';
    let reorder = false;
    for (const row of rows) {
      const id = row.dataset.provider;
      if (affected && !affected.has(id)) continue;
      const provider = state.config?.providers?.[id];
      if (!provider) continue;
      const view = providerView(id, provider, reportDay);
      reorder ||= row.dataset.rank !== String(view.rank);
      paintProviderStatus(row, view);
    }
    if (reorder && rows.length) {
      const sorted = rows.slice().sort((a, b) => Number(a.dataset.rank) - Number(b.dataset.rank) ||
        b.dataset.lastUsed.localeCompare(a.dataset.lastUsed) ||
        a.querySelector('.name').firstElementChild.textContent.localeCompare(b.querySelector('.name').firstElementChild.textContent));
      const group = rows[0].parentNode;
      const focused = document.activeElement;
      let next = tail;
      for (const row of sorted.reverse()) {
        if (row.nextElementSibling !== next) group.insertBefore(row, next);
        next = row;
      }
      if (rows.includes(focused)) focused.focus({ preventScroll: true });
    }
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
    const hub = isHubMode();
    const reportDay = hub ? hubReportDay() : '';
    const allViews = Object.entries(providers).map(([id, p]) => providerView(id, p || {}, reportDay));
    const keyCount = allViews.reduce((count, view) => count + view.keys.length, 0);
    $('providersCount').textContent = allViews.length ? `${allViews.length} 个 · ${keyCount} 把 Key` : '';
    const views = allViews.filter((view) => {
      if (!q) return true;
      const { pId, p, keys } = view;
      return [pId, p.name, p.base_url, p.anthropic_base_url, p.preset_id, ...keys.map((key) => key.label || key.id)]
        .some((value) => String(value || '').toLowerCase().includes(q));
    });

    if (views.length === 0) {
      const filtered = Boolean(q);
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

    const byName = (a, b) => (a.p.name || a.pId).localeCompare(b.p.name || b.pId);
    // 一个列表：启用的按问题和最近使用排在前面，停用的灰显排在末尾，不分组。
    const enabled = views.filter((view) => !view.off);
    enabled.sort(hub ? byName : (a, b) => a.rank - b.rank || b.lastUsed.localeCompare(a.lastUsed) || byName(a, b));
    const disabled = views.filter((view) => view.off).sort(byName);
    container.appendChild(buildProviderList([...enabled, ...disabled]));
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
  // 添加供应商弹框：手动录入和 cURL 共用同一份表单草稿。
  // =====================================================================

  function providerAdaptationContent(provider, meta) {
    if (!providerPresetId(provider) && !provider.adapter_rules && !provider.hide_client_name && !provider.pass_errors) return '';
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
      ['上游错误', provider.pass_errors ? '原样返回客户端' : ''],
      ['参数剥离', Array.isArray(rules?.strip_params) ? rules.strip_params.join('、') : ''],
      ['错误识别', rules?.rescue_from_text ? '识别响应文本中的上游错误' : ''],
      ['说明', notes],
    ].filter(([, value]) => value);
    if (!entries.length) return '';
    return `<details class="adv-details" id="providerAdaptationContent"><summary>适配内容</summary>
      <dl class="provider-adaptation">${entries.map(([label, value]) => `<dt>${label}</dt><dd>${lineText(value)}</dd>`).join('')}</dl></details>`;
  }

  const endpointNames = {
    chat: 'Chat', messages: 'Messages', responses: 'Responses', embeddings: 'Embedding',
    rerank: 'Rerank', ocr: 'OCR', models: '模型列表',
  };

  function endpointOptions(prefix, p, lock = '') {
    const entries = Object.entries(endpointNames);
    return `<label>自动补齐</label>
      <div class="fields"><input type="hidden" id="${prefix}_auto"><span class="text-xs text-muted" id="${prefix}_hint"></span></div>
      <label>请求地址</label>
      <div class="endpoint-preview">
        <div id="${prefix}_preview_slot"></div>
        <output class="text-xs" id="${prefix}_resolved"></output>
        <button class="btn btn--ghost btn--sm" type="button" id="${prefix}_copy">复制</button>
      </div>
      <div class="col-full notice-strip notice-strip--warn" id="${prefix}_warning" hidden></div>
      <details class="adv-details">
        <summary>独立接口地址<span class="text-xs text-muted" id="${prefix}_count"></span></summary>
        <div class="adv-body form-2col">
          <div class="col-full text-xs text-muted">填写完整 URL 或以 / 开头的路径，清空后恢复默认。地址只改变请求位置，不转换协议。视觉 OCR 未指定地址时使用 Chat。</div>
          ${entries.map(([key, label]) => `<label for="${prefix}_url_${key}">${label}</label>
            <div class="endpoint-row">
              <input class="input input--code" data-address-text id="${prefix}_url_${key}" value="${eh(p.endpoint_urls?.[key] || '')}"${lock}>
              <button type="button" class="btn btn--ghost btn--sm" id="${prefix}_reset_${key}"></button>
            </div>`).join('')}
        </div>
      </details>`;
  }

  function endpointValues(prefix) {
    return Object.fromEntries(Object.keys(endpointNames).map(key =>
      [key, $(`${prefix}_url_${key}`)?.value.trim() || '']).filter(([, value]) => value));
  }

  function mountEndpoints(prefix, p, locked = false, meta = null) {
    const field = name => $(`${prefix}_${name}`);
    const select = makePillSelect({
      id: `${prefix}_preview`, sm: true, ariaLabel: '预览接口', value: 'chat',
      options: [...Object.entries(endpointNames).map(([value, label]) =>
        ({ value, label: value === 'ocr' ? '原生 OCR' : label })), { value: 'vision', label: '视觉 OCR' }],
      onChange: () => update(),
    });
    field('preview_slot').replaceWith(select.el);
    const pick = (key) => select.setValue(key);
    const rules = Object.keys(p.adapter_rules || {}).length ? p.adapter_rules : (locked ? null : meta?.adapter_rules);
    if ((!field('base').value && field('ant')?.value) || providerProtocols(p)[0] === 'anthropic') pick('messages');
    let resolved = '';
    const snapshot = () => JSON.stringify([field('base').value, field('ant')?.value, field('auto').value, endpointValues(prefix)]);
    let original;
    const update = () => {
      const base = field('base').value.trim();
      const ant = field('ant')?.value.trim() || '';
      const urls = endpointValues(prefix);
      const cfg = {
        id: p.id, base_url: base || ant, anthropic_base_url: ant,
        endpoint_urls: urls, auto_complete: !!field('auto').value,
        adapter_rules: rules,
      };
      const hosts = new Set();
      for (const key of Object.keys(endpointNames)) {
        const input = field('url_' + key);
        const reset = field('reset_' + key);
        const value = resolveEndpoint(cfg, key);
        input.placeholder = scrubUiText(value || '默认');
        reset.disabled = locked || !urls[key];
        reset.textContent = urls[key] ? (locked ? '自定义' : '恢复默认') : cfg.adapter_rules?.endpoint_urls?.[key] ? '适配' : '默认';
        if (value && cfg.base_url) {
          try {
            const target = new URL(value);
            if (target.origin !== new URL(cfg.base_url).origin) hosts.add(target.origin);
          } catch { /* the save action validates incomplete inputs */ }
        }
      }
      for (const option of select.el.querySelectorAll('[data-opt-val]')) {
        const off = vertexNative(cfg.base_url) && !['chat', 'vision'].includes(option.dataset.optVal);
        option.hidden = off;
        option.classList.toggle('hidden', off);
      }
      const view = select.getValue();
      const vision = view === 'vision';
      const ocrOverride = urls.ocr || cfg.adapter_rules?.endpoint_urls?.ocr;
      resolved = resolveEndpoint(cfg, vision ? (ocrOverride ? 'ocr' : 'chat') : view);
      const native = vertexNative(cfg.base_url);
      if (native) resolved = cfg.base_url.replace(/\/+$/, '') + '/publishers/google/models/{model}:generateContent';
      const box = field('auto').closest('div');
      for (const node of [box, box?.previousElementSibling, field('count').closest('details')]) {
        if (node) { node.hidden = native; node.classList.toggle('hidden', native); }
      }
      const ownProject = native && (p.api_keys || []).some((key) => key?.project_id);
      field('resolved').textContent = resolved ? scrubUiText(resolved) + (ownProject ? '（填了项目 ID 的 Key 改用它的项目地址）' : '')
        : cfg.base_url ? '请检查接口地址' : '请先填写接口地址';
      field('copy').disabled = !resolved;
      field('hint').textContent = cfg.auto_complete ? '自动识别标准接口后缀' : '未单独配置的接口直接使用所填地址';
      field('warning').hidden = !hosts.size;
      field('warning').textContent = hosts.size ? '跨域请求会将此供应商的 Key 发送至 ' + [...hosts].join('、') : '';
      if (original && snapshot() !== original && prefix !== 'add_p') field('hint').textContent = '请先保存地址，再校验 Key';
      const count = Object.keys(urls).length;
      field('count').textContent = count ? `${count} 项自定义` : '';
    };
    const presetAuto = rules?.auto_complete;
    field('auto').dataset.presetOff = presetAuto === false ? '1' : '';
    mountFormSwitch(prefix + '_auto', p.auto_complete ?? presetAuto ?? true, '自动补齐', locked, update);
    for (const key of Object.keys(endpointNames)) {
      const input = field('url_' + key);
      const show = () => { pick(key); update(); };
      input.addEventListener('focus', show);
      input.addEventListener('input', show);
      field('reset_' + key).onclick = () => {
        input.value = '';
        pick(key);
        update();
        input.focus();
      };
    }
    field('base').addEventListener('input', () => { pick('chat'); update(); });
    field('ant')?.addEventListener('input', () => { pick('messages'); update(); });
    original = snapshot();
    field('auto').addressesChanged = () => original !== snapshot();
    field('copy').onclick = () => copyToClipboard(resolved, '请求地址已复制');
    update();
  }

  // Vertex AI 只要项目 ID 和位置，接口地址由这两项拼出；地址框仍是唯一的保存值。
  const VERTEX_EXPRESS_URL = 'https://aiplatform.googleapis.com/v1';
  const VERTEX_PROJECT = /^(\{project_id\}|[a-z0-9][a-z0-9.:-]*)$/;
  const VERTEX_LOCATION = /^[a-z]+(-[a-z0-9]+)*$/;

  function parseVertexAddress(address) {
    let url;
    try { url = new URL(String(address || '').trim()); } catch (_) { return null; }
    if (!/^aiplatform(\.(us|eu)\.rep)?\.googleapis\.com$|-aiplatform\.googleapis\.com$/.test(url.hostname)) return null;
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, '');
    if (path === '/v1') return { project: '', location: '', openai: '' };
    const found = /^\/v1(?:beta1)?\/projects\/([^/]+)\/locations\/([^/]+)(\/endpoints\/openapi)?$/.exec(path);
    return found ? { project: found[1], location: found[2], openai: found[3] || '' } : null;
  }

  function vertexAddress(project, location, openai = '') {
    if (!project) return VERTEX_EXPRESS_URL;
    const at = location || 'global';
    if (!VERTEX_PROJECT.test(project) || !VERTEX_LOCATION.test(at)) return '';
    const host = at === 'global' ? 'aiplatform.googleapis.com'
      : at === 'us' || at === 'eu' ? `aiplatform.${at}.rep.googleapis.com` : `${at}-aiplatform.googleapis.com`;
    return `https://${host}/v1/projects/${project}/locations/${at}${openai}`;
  }

  // 原生 Vertex 地址（非 OpenAI 兼容端点）。
  function vertexNative(address) {
    const found = parseVertexAddress(address);
    return Boolean(found && !found.openai);
  }

  // 添加供应商时第一把 Key 的项目和位置。
  function vertexFields(prefix) {
    return `<label for="${prefix}_vx_project" id="${prefix}_vx_project_label" class="hidden" hidden>项目 ID</label>
      <div id="${prefix}_vx_project_row" class="hidden" hidden><input class="input input--code" id="${prefix}_vx_project" placeholder="可不填；填这把 Key 所属的项目" autocomplete="off"></div>
      <label for="${prefix}_vx_location" id="${prefix}_vx_location_label" class="hidden" hidden>位置</label>
      <div id="${prefix}_vx_location_row" class="hidden" hidden><input class="input input--code" id="${prefix}_vx_location" placeholder="global（也可填 us、eu、us-central1）" list="${prefix}_vx_locations" autocomplete="off">${vertexLocations(`${prefix}_vx_locations`)}</div>`;
  }

  function vertexLocations(id) {
    return `<datalist id="${id}"><option value="global"></option><option value="us"></option><option value="eu"></option><option value="us-central1"></option></datalist>`;
  }

  // 把项目和位置写到 Key 上；不合法时提示并返回 false。
  function setKeyProject(key, project, location) {
    const prj = project.trim();
    const loc = location.trim();
    if (prj && !VERTEX_PROJECT.test(prj)) { toast('项目 ID 只能用小写字母、数字和 - . :', 'warn'); return false; }
    if (loc && !VERTEX_LOCATION.test(loc)) { toast('位置请填 global、us、eu 或 us-central1 这样的区域', 'warn'); return false; }
    if (loc && !prj) { toast('填了位置时请同时填项目 ID', 'warn'); return false; }
    if (prj) key.project_id = prj; else delete key.project_id;
    if (loc) key.location = loc; else delete key.location;
    return true;
  }

  // 这把 Key 实际请求的接口地址。
  function keyAddress(provider, key) {
    const found = parseVertexAddress(provider.base_url);
    if (!found || !key?.project_id) return provider.base_url;
    return vertexAddress(key.project_id, key.location, found.openai) || provider.base_url;
  }

  function providerAddressField(id, label, value, placeholder, lock = '') {
    return `<label for="${id}">${eh(label)}</label><div><input class="input input--code" id="${id}"
      data-address-text title="${eh(scrubUiText(value || ''))}" value="${eh(value || '')}" placeholder="${eh(placeholder || '')}"${lock}></div>`;
  }

  function providerEndpointValues(provider) {
    const [primary] = providerProtocols({
      api_type: provider.api_type,
      protocols: !provider.api_type && !provider.anthropic_base_url ? provider.protocols : [],
    });
    return {
      openai: primary === 'anthropic' ? '' : (provider.base_url || ''),
      anthropic: provider.anthropic_base_url || (primary === 'anthropic' ? provider.base_url || '' : ''),
    };
  }

  function providerEndpointFields(prefix, provider, lock) {
    const { openai, anthropic } = providerEndpointValues(provider);
    const baseLabel = parseVertexAddress(openai) ? '接口地址'
      : provider.base_url && providerProtocols(provider).includes('unknown') ? '基础地址' : 'OpenAI 兼容地址';
    return providerAddressField(`${prefix}_base`, baseLabel, openai, 'https://api.example.com/v1', lock)
         + providerAddressField(`${prefix}_ant`, 'Anthropic Messages 地址', anthropic, 'https://api.example.com', lock);
  }

  function readProviderEndpoints(prefix, provider, generic = true) {
    const base = $(`${prefix}_base`).value.trim();
    const ant = $(`${prefix}_ant`)?.value.trim() || '';
    const previous = generic ? providerEndpointValues(provider)
      : { openai: provider.base_url || '', anthropic: provider.anthropic_base_url || '' };
    const urls = endpointValues(prefix);
    for (const [key, value] of Object.entries(urls)) {
      if (/[\s#\\]/.test(value) || !resolveEndpoint({ base_url: base || ant, anthropic_base_url: ant, endpoint_urls: urls }, key)) {
        toast(`${endpointNames[key]} 请填写完整 HTTP(S) 地址或以 / 开头的路径`, 'warn');
        return false;
      }
    }
    if (Object.keys(urls).length) provider.endpoint_urls = urls;
    else delete provider.endpoint_urls;
    const auto = $(`${prefix}_auto`);
    if (Boolean(auto.value) === !auto.dataset.presetOff) delete provider.auto_complete;
    else provider.auto_complete = Boolean(auto.value);
    if ((base || ant) && base === previous.openai && ant === previous.anthropic) return true;
    if (!base && (!generic || !ant)) {
      toast(generic ? '请至少填写一个接口地址' : '请填写供应商基础地址', 'warn');
      return false;
    }
    for (const value of [base, ant]) {
      if (!value) continue;
      try {
        if (!/^https?:\/\//i.test(value) || /[\s#\\]/.test(value) || !resolveEndpoint({ base_url: value }, 'chat')) throw new Error();
      } catch (_) {
        toast('接口地址必须是完整的 HTTP 或 HTTPS URL', 'warn');
        return false;
      }
    }
    provider.base_url = base || ant;
    if (base && ant) provider.anthropic_base_url = ant;
    else delete provider.anthropic_base_url;
    if (generic) {
      const [primary] = providerProtocols({ api_type: provider.api_type });
      if (!base) provider.api_type = 'anthropic-messages';
      else if (primary !== 'openai') provider.api_type = 'openai-completions';
      delete provider.protocols;
    }
    return true;
  }

  function providerAdvancedValues(prefix) {
    return ['rpm', 'ua', 'errors', 'auth_header', 'auth_prefix', 'headers'].map((field) => $(`${prefix}_${field}`)?.value || '');
  }

  function providerAdvanced(prefix, provider, opts = {}) {
    const { disabled = false, allowAuth = true, id = '' } = opts;
    const lock = disabled ? ' disabled' : '';
    const rules = provider.adapter_rules || {};
    const headers = Object.entries(rules.extra_headers || {}).map(([key, value]) => `${key}: ${value}`).join('\n');
    const expanded = provider.rpm_per_key || provider.hide_client_name || provider.pass_errors || rules.auth_header || rules.auth_prefix || headers;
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
        <label>客户端 UA</label><div class="fields"><input type="hidden" id="${prefix}_ua"><span class="text-xs text-muted">隐藏客户端名称</span></div>
        <label>上游错误</label><div class="fields"><input type="hidden" id="${prefix}_errors"><span class="text-xs text-muted">只请求一次，不换 Key、不冷却</span></div>
        ${id ? `<label>供应商 ID</label><div class="tabular text-sm">${eh(id)}</div>` : ''}
      </div>
    </details>`;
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
    mountFormSwitch(`${prefix}_errors`, provider.pass_errors, '原样返回客户端', disabled);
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
      ['hide_client_name', Boolean(val('ua'))],
      ['pass_errors', Boolean(val('errors'))],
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
        <div class="section-bar">
          <span class="form-label">选择中枢托管供应商</span>
          <div class="search-box" id="newProvVaultSearchBox" hidden>
            <span class="search-ico" aria-hidden="true">${window.uiIcon ? window.uiIcon('search') : ''}</span>
            <input class="input search-input" id="newProvVaultSearch" type="search" placeholder="搜索名称、ID 或预设" aria-label="筛选中枢托管供应商">
          </div>
          <span class="text-xs text-muted" id="newProvVaultHint" role="status"></span>
        </div>
        <div class="probe-pills-wrap" id="newProvVaultPick"></div>
      </div>
      <div class="form-2col dialog-fields" id="newProvForm">
        <label for="newProvName">名称</label><div><input class="input" id="newProvName" autocomplete="off" required></div>
        ${providerEndpointFields('add_p', {})}
        ${endpointOptions('add_p', {})}
        <label for="newProvKeyName">Key 名称</label><div><input class="input" id="newProvKeyName" autocomplete="off" required></div>
        <label for="newProvApiKey">API Key</label><div><input class="input input--code privacy-mask" id="newProvApiKey" type="password" autocomplete="new-password" required></div>
        ${vertexFields('add_p')}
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
      presets: [{ value: 'form', label: '表单' }, { value: 'studio', label: 'AI Studio' }, { value: 'vertex', label: 'Vertex AI' }, { value: 'curl', label: 'cURL' }],
      value: 'form',
      custom: false,
      onChange: (mode) => {
        toggle('newProvForm', mode !== 'curl');
        if (mode !== 'curl') applyGoogleMode(mode);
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
    mountEndpoints('add_p', {});
    mountProviderAdvanced('add_p', {});
    if (!isHubMode()) mountFormSwitch('addProvProbeModels', true, '添加后从上游拉取模型列表');
    rejectMultilineKeyPaste($('newProvApiKey'));
    watchProviderKeyDraft($('newProvApiKey'));
    watchProviderKeyDraft($('newProvKeyName'));
    wireAddProviderDialog(modes);
    applyNewProvSourceMode();
    openDialog(dlg, { focus: 'newProvName' });
  }

  const AI_STUDIO_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
  // 两个 Google 页签各自预填地址和名称；切回“表单”时清掉预填。
  const GOOGLE_MODES = {
    studio: { url: AI_STUDIO_URL, preset: 'google', name: 'gemini' },
    vertex: { url: VERTEX_EXPRESS_URL, preset: 'vertex', name: 'vertex' },
  };

  function applyGoogleMode(mode) {
    const google = GOOGLE_MODES[mode];
    for (const id of ['project_label', 'project_row', 'location_label', 'location_row']) toggle(`add_p_vx_${id}`, mode === 'vertex');
    const base = $('add_p_base');
    const ant = $('add_p_ant');
    for (const node of [ant?.closest('div'), ant?.closest('div')?.previousElementSibling]) {
      if (node) { node.hidden = Boolean(google); node.classList.toggle('hidden', Boolean(google)); }
    }
    const label = base?.closest('div')?.previousElementSibling;
    if (label) label.textContent = google ? '接口地址' : 'OpenAI 兼容地址';
    const was = $('newProvForm').dataset.google || '';
    const now = google ? mode : '';
    if (was === now) return;
    $('newProvForm').dataset.google = now;
    base.value = google ? google.url : '';
    if (ant) ant.value = '';
    base.dispatchEvent(new Event('input'));
    const name = $('newProvName');
    if (!name.value.trim() || name.value === GOOGLE_MODES[was]?.name) name.value = google?.name || '';
    const key = $('newProvKeyName');
    if (google && !key.value.trim()) key.value = 'key1';
    else if (!google && key.value === 'key1' && !key.dataset.edited) key.value = '';
  }

  function wireAddProviderDialog(modes) {
    $('newProvVaultSearch').addEventListener('input', renderVaultProviderPicks);
    $('curlPasteInput')?.addEventListener('input', (event) => {
      const parsed = parseCurl(event.target.value);
      if (!parsed?.base || !parsed.key) return;
      const endpoint = normalizeApiType(parsed.protocol) === 'anthropic-messages' ? 'add_p_ant' : 'add_p_base';
      $(endpoint).value = parsed.url || parsed.base;
      $(endpoint).dispatchEvent(new Event('input'));
      $('newProvApiKey').value = parsed.key;
      if (!$('newProvName').value.trim()) {
        try { $('newProvName').value = new URL(parsed.base).hostname; } catch (_) {}
      }
      event.target.value = '';
      $('newProvForm').dataset.google = '';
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

  async function pullVaultProvider(pId) {
    if (pullingVaultProvider) return;
    const dialog = $('addProviderDialog');
    const status = $('newProvVaultHint');
    if (state.config?.providers?.[pId]) {
      status.textContent = '此供应商已存在，请从供应商列表打开。';
      return;
    }
    pullingVaultProvider = pId;
    const controls = ['btnProvSourceToggle', 'btnCancelAddProvider', 'btnCloseAddProvider'].map($);
    for (const control of controls) control.disabled = true;
    renderVaultProviderPicks();
    status.textContent = '正在从 Hub 拉取供应商…';
    try {
      const res = await window.HOST.fetchVaultCredentials(pId);
      if (!res?.ok) throw new Error(res?.error || '请求未成功');
      // Close the completed editor before any config refresh can run its
      // unsaved-draft guard or open the provider detail.
      state.creatingProvider = false;
      closeDialog(dialog);
      state.activeEditorKey = `p_${pId}`;
      await loadData();
      const provider = state.config?.providers?.[pId];
      if (provider) {
        const message = `已从 Hub 拉取并保存 · ${(provider.api_keys || []).length} 把 Key`;
        showProviderKeySaveStatus(pId, message);
        toast(`${provider.name || pId} 已添加`, 'ok');
      } else {
        toast('供应商已拉取。刷新列表后可以打开详情并添加模型。', 'warn');
      }
    } catch (e) {
      const message = `从 Hub 拉取失败：${scrubUiText(e.message)}`;
      status.textContent = message;
      toast(message, 'err');
    } finally {
      pullingVaultProvider = '';
      for (const control of controls) control.disabled = false;
      if (!dialog.hidden) renderVaultProviderPicks();
    }
  }

  async function submitAddProvider() {
    const submit = $('btnConfirmAddProvider');
    if (submit.disabled || submit.hidden) return;

    const name = ($('newProvName')?.value || '').trim();
    if (!name) return toast('请输入供应商名称', 'warn');
    const id = autoProviderId(name);
    const listModels = Boolean($('addProvProbeModels')?.value);

    state.config = state.config || { providers: {}, agent_models: {} };
    state.config.providers = state.config.providers || {};

    const defOrigin = isHubMode() ? 'vault' : 'local';
    const parsed = namedApiKey($('newProvApiKey').value, $('newProvKeyName').value, [], defOrigin);
    if (parsed.error) return toast(parsed.error, 'warn');
    const mode = $('newProvForm').dataset.google || '';
    if (mode === 'vertex' && !parseVertexAddress($('add_p_base').value)) return toast('请检查项目 ID、位置和接口地址', 'warn');
    if (mode === 'vertex' && !setKeyProject(parsed.key, $('add_p_vx_project').value, $('add_p_vx_location').value)) return;
    const newProv = { id, name, preset_id: GOOGLE_MODES[mode]?.preset || 'custom', enabled: true, origin: defOrigin, api_keys: [parsed.key] };
    if (!readProviderEndpoints('add_p', newProv) || !readProviderAdvanced('add_p', newProv, true)) return;
    state.config.providers[id] = newProv;

    submit.disabled = true;
    const saved = await persistConfig('供应商创建成功');
    submit.disabled = false;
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
          if (models) state.modelProbeTimes[id] = Date.now();
        }
      } finally {
        state.verifyingProvider = null;
        const next = $(`btn_add_model_${id}`);
        if (next) next.disabled = false;
      }
    }

  }
