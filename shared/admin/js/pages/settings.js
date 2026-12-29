// settings.js — 系统设置页：setting-row 挂载、模型目录、预设同步、设置视图，及 persistConfig/applyPendingEdit 等保存配套与启动注册行（按原文件行序落位）
  function settingRow(title, desc, controlHtml, id = '', hintTitle = '') {
    return `<div class="srow2"${id ? ` id="${id}"` : ''}><div class="t">${lineText(title)}${desc ? fieldHint(desc, hintTitle || title) : ''}</div><div class="c">${controlHtml}</div></div>`;
  }

  function mountSegControl(slot, opts) {
    if (!slot) return null;
    const ctrl = makeSegPicker(opts);
    slot.appendChild(ctrl.el);
    return ctrl;
  }

  function mountPillControl(slot, opts) {
    if (!slot) return null;
    const ctrl = makePillSelect(opts);
    slot.appendChild(ctrl.el);
    return ctrl;
  }
  // 脏检查：可编辑字段集合是固定的（与 renderSettingsView 按 id 填值的清单一致）；
  // 基线在每次回填后重取。Vault 两行只存在于 Full，缺失的元素不计入。
  const SETTINGS_DIRTY_IDS = [
    'cfgRoutingStrategy', 'cfgFirstByteTimeout', 'cfgCooldown429', 'cfgCooldown5xx',
    'cfgCooldownNet', 'cfgCooldownAuth', 'cfgOcrInflight', 'cfgKbConcurrency',
    'gwClientKey', 'cfgVaultUrl', 'cfgVaultToken',
  ];
  const secretSettingIDs = new Set(['gwClientKey', 'cfgVaultToken']);
  const settingsSecrets = {};
  let settingsBaseline = null;
  let settingsSaveBar = null;

  function settingsSnapshot() {
    const snap = {};
    for (const id of SETTINGS_DIRTY_IDS) {
      const el = $(id);
      if (el) snap[id] = secretSettingIDs.has(id) ? (settingsSecrets[id] || '') : String(el.value ?? '');
    }
    return snap;
  }

  function markSettingsBaseline() {
    settingsBaseline = settingsSnapshot();
  }

  function settingsDirtyCount() {
    if (!settingsBaseline) return 0;
    const cur = settingsSnapshot();
    return SETTINGS_DIRTY_IDS.reduce((n, id) => (id in cur && cur[id] !== settingsBaseline[id] ? n + 1 : n), 0);
  }

  function settingsSaveBarUpdate() {
    if (settingsSaveBar) settingsSaveBar.update(settingsDirtyCount());
  }

  function showSettingSecret(id, value) {
    const el = $(id);
    if (!el) return;
    settingsSecrets[id] = value;
    el.readOnly = true;
    el.type = 'text';
    el.value = maskKeyForDisplay(value);
  }

  function editSettingSecret(id) {
    const el = $(id);
    if (!el || !settingsBaseline) return;
    el.type = 'password';
    el.readOnly = false;
    el.value = settingsSecrets[id] || '';
    el.focus();
    el.select();
  }

  function handleSettingsInput(event) {
    const el = event.target;
    if (secretSettingIDs.has(el.id)) {
      if (el.readOnly) el.value = maskKeyForDisplay(settingsSecrets[el.id]);
      else if (el.matches(':autofill')) el.value = settingsSecrets[el.id] || '';
      else settingsSecrets[el.id] = el.value;
    }
    settingsSaveBarUpdate();
  }

  // 放弃：二次确认后把所有可编辑字段回填成当前已保存的值。
  async function discardSettingsEdits() {
    const n = settingsDirtyCount();
    if (!n) return;
    const ok = await confirmDialog({
      title: '放弃未保存的修改',
      message: `确定放弃这 ${n} 项未保存的修改吗？输入框会恢复为当前已保存的值。`,
      confirmText: '放弃',
    });
    if (!ok) return;
    fillSettingsValues();
    markSettingsBaseline();
    settingsSaveBarUpdate();
    toast('已放弃未保存的修改', 'info');
  }

  function setupSettingsChrome() {
    const section = $('viewSettings');
    if (!section) return;
    if (!settingsSaveBar) {
      settingsSaveBar = createSaveBar({ onDiscard: discardSettingsEdits, onSave: saveSettingsFromBar });
      section.appendChild(settingsSaveBar.el);
    }
    // 脏检查挂在 section 上：输入框敲字（input）与下拉切换（change）都算改动；
    // 程序赋值（如「随机生成」）不触发事件，由触发方手动 settingsSaveBarUpdate()。
    section.addEventListener('input', handleSettingsInput);
    section.addEventListener('change', settingsSaveBarUpdate);
    clk($('btnEditClientKey'), () => editSettingSecret('gwClientKey'));
    clk($('btnEditVaultToken'), () => editSettingSecret('cfgVaultToken'));
    clk($('btnGenClientKey'), () => {
      if (!settingsBaseline) return;
      showSettingSecret('gwClientKey', generateClientSecretKey());
      settingsSaveBarUpdate();
    });
    const gatewayAddress = $('gwBaseUrl');
    if (gatewayAddress) gatewayAddress.title = gatewayAddress.value = accessCopyValues().openai;
    // UI v2.2 §3.5：不再有左侧锚点导航，一页从上往下排；分节标题按角色显示。
    applySettingsSections();
  }

  function renderSettingsLegacyStrategy(value) {
    const hint = $('cfgRoutingLegacy');
    if (!hint) return;
    const legacy = value && !isRoutePurpose(value);
    toggle(hint, Boolean(legacy));
    hint.title = hint.textContent = legacy ? `当前策略：${strategyLabel(value)}。选择上方策略可迁移。` : '';
  }

  function applySettingsSections() {
    const hub = isHubMode();
    for (const id of ['settingsSectHubLite', 'settingsSectHubSelf', 'settingsGrpCatalog', 'settingsBackupTitle']) {
      $(id).hidden = !hub;
    }
    for (const id of ['settingsGrpAccess', 'settingsGrpGuards', 'settingsGrpHub', 'settingsSectFullSystem']) {
      $(id).hidden = hub;
    }
    $('settingsAdvancedRouting').textContent = hub ? 'Lite 节点高级调度设置' : '高级调度设置';
  }

  // Mounts the routing-policy and concurrency-guard rows once at init; the inputs
  // keep the same ids, so renderSettingsView keeps filling values by id afterwards.
  function mountSettingRows() {
    const hub = isHubMode();
    const routingRows = $('routingPolicyRows');
    if (routingRows && !routingRows.childElementCount) {
      routingRows.innerHTML = [
        settingRow('默认调度策略', '没有单独指定策略的模型和路由用这个。会话优先复用会话缓存，高并发让多个来源分担请求。', `<div id="cfgRoutingStrategySlot"></div><span class="text-xs text-muted" id="cfgRoutingLegacy" hidden></span>`),
      ].join('');
      const cooldownRows = $('cooldownRows');
      cooldownRows.insertAdjacentHTML('beforeend', [
        settingRow('对话切换等待', '对话请求有后备来源时，流式等首段内容，非流式等完整响应，超时换来源。路由里填了以路由为准。向量、重排和 OCR 接口不用这个值。', `<div id="cfgFirstByteTimeoutSlot"></div>`),
        settingRow('429 限流', 'Key 被上游限流（HTTP 429）后暂停调度的时长。', `<div id="cfgCooldown429Slot"></div>`),
        settingRow('5xx 错误', '上游返回 5xx 服务端异常后，该 Key 暂停调度的时长。', `<div id="cfgCooldown5xxSlot"></div>`),
        settingRow('网络超时', '网络异常后，该 Key 暂停调度的时长。', `<div id="cfgCooldownNetSlot"></div>`),
        settingRow('401 / 403', '鉴权失败后暂停该 Key，从 1 分钟起逐次翻倍，这里是上限。填 0 不暂停。', `<div id="cfgCooldownAuthSlot"></div>`),
      ].join(''));
      if (!hub) {
        cooldownRows.insertAdjacentHTML('afterbegin', settingRow('正在冷却', '',
          `<span class="text-muted text-xs tabular" id="coolingKeyCount">0 把 Key</span><button class="btn" id="btnClearAllCooldowns" type="button" disabled>全部解除</button>`));
        clk($('btnClearAllCooldowns'), clearSettingsCooldowns);
      }
      mountSegControl($('cfgRoutingStrategySlot'), {
        id: 'cfgRoutingStrategy',
        value: 'sticky_failover',
        presets: ROUTE_PURPOSES,
        custom: false,
        onChange: renderSettingsLegacyStrategy,
      });
      mountSegControl($('cfgFirstByteTimeoutSlot'), {
        id: 'cfgFirstByteTimeout',
        presets: [{ value: '60', label: '60 秒' }, { value: '120', label: '120 秒' }, { value: '300', label: '300 秒' }],
        value: '120',
        customUnit: '秒',
        min: 5,
        max: 600,
      });
      const cdPresets = [{ value: '15', label: '15 秒' }, { value: '30', label: '30 秒' }, { value: '60', label: '60 秒' }];
      mountSegControl($('cfgCooldown429Slot'), { id: 'cfgCooldown429', presets: cdPresets, value: '15', customUnit: '秒', min: 0, max: 86400 });
      mountSegControl($('cfgCooldown5xxSlot'), { id: 'cfgCooldown5xx', presets: cdPresets, value: '30', customUnit: '秒', min: 0, max: 86400 });
      mountSegControl($('cfgCooldownNetSlot'), { id: 'cfgCooldownNet', presets: cdPresets, value: '15', customUnit: '秒', min: 0, max: 86400 });
      mountSegControl($('cfgCooldownAuthSlot'), {
        id: 'cfgCooldownAuth',
        presets: [{ value: '0', label: '不封禁' }, { value: '3600', label: '1 小时' }, { value: '86400', label: '1 天' }],
        value: '86400',
        customUnit: '秒',
        min: 0,
        max: 604800,
      });
    }
    const guardRows = $('concurrencyGuardRows');
    if (guardRows && !guardRows.childElementCount) {
      guardRows.innerHTML = [
        settingRow('OCR 接口并发', '1~64；/v1/ocr 同时处理的请求数，超出排队。不限制对话接口。', `<div id="cfgOcrInflightSlot"></div>`),
        settingRow('OCR · 向量 · 重排总并发', '1~256；/v1/ocr、/v1/embeddings、/v1/rerank 合计同时处理的请求数，超出排队。不限制对话接口。', `<div id="cfgKbConcurrencySlot"></div>`),
      ].join('');
      mountSegControl($('cfgOcrInflightSlot'), {
        id: 'cfgOcrInflight',
        presets: ['2', '4', DEFAULT_OCR_INFLIGHT].map((value) => ({ value, label: value })),
        value: DEFAULT_OCR_INFLIGHT,
        min: 1,
        max: 64,
      });
      mountSegControl($('cfgKbConcurrencySlot'), {
        id: 'cfgKbConcurrency',
        presets: [{ value: '8', label: '8' }, { value: '16', label: '16' }, { value: '32', label: '32' }],
        value: '16',
        min: 1,
        max: 256,
      });
    }
    const gwRows = $('gatewayAccessRows');
    if (!hub && gwRows && !gwRows.childElementCount) {
      gwRows.innerHTML = [
        settingRow('网关地址',
          '客户端实际调用用的完整基址，供复制到 Cursor / Claude Code 等客户端；只读，由当前访问地址推导。',
          `<input class="input input--code input--wide" id="gwBaseUrl" readonly>`),
        settingRow('客户端密钥',
          '用于调用本机 /v1/*。保存新密钥后，旧密钥失效。',
          `<input class="input input--code input--wide privacy-mask" id="gwClientKey" type="text" readonly autocomplete="new-password" aria-label="客户端密钥" placeholder="未配置"><button class="btn" id="btnEditClientKey" type="button" aria-label="修改客户端密钥">修改</button><button class="btn" id="btnGenClientKey" type="button">生成</button>`),
      ].join('');
    }
    // Vault link (Full only): URL + node token.
    const vaultRows = $('vaultLinkRows');
    if (vaultRows && !vaultRows.childElementCount) {
      vaultRows.innerHTML = [
        settingRow('中枢地址',
          '中枢（Hub）的根地址；改地址必须重新输入 Token。',
          `<input class="input input--code input--wide" id="cfgVaultUrl" data-address-text autocomplete="off" placeholder="https://key.example.com">`),
        settingRow('节点 Token',
          '该节点专属的 stk_node_* 令牌，仅用于向中枢拉取配置与供应商；丢失请在中枢轮换。',
          `<input class="input input--code input--wide privacy-mask" id="cfgVaultToken" type="text" readonly autocomplete="new-password" aria-label="节点 Token" placeholder="未配置"><button class="btn" id="btnEditVaultToken" type="button" aria-label="修改节点 Token">修改</button>`),
      ].join('');
    }
    // Config backup: export / import.
    const backupRows = $('configBackupRows');
    if (backupRows && !backupRows.childElementCount) {
      backupRows.innerHTML = [
        settingRow('导出配置',
          '下载一份包含供应商、路由与设置的完整配置 JSON，可用于备份或迁移到另一台节点。',
          `<button class="btn" id="btnExportConfig" type="button">导出 JSON</button>`),
        settingRow('导入配置',
          '从 v1 / v2 备份恢复：增量合并保留现有内容，全量覆盖会替换全部配置；密钥类字段按脱敏规则处理。',
          `<div id="importConfigModeSlot"></div><input type="file" id="importConfigFile" accept=".json,application/json" hidden><button class="btn" id="btnTriggerImport" type="button">选择文件</button>`),
      ].join('');
      mountPillControl($('importConfigModeSlot'), {
        id: 'importConfigMode',
        ariaLabel: '导入模式',
        value: 'merge',
        options: [
          { value: 'merge', label: '增量合并' },
          { value: 'overwrite', label: '全量覆盖' },
        ],
      });
    }
    // Model catalog (Hub only) — 单行展示，匹配 11-settings.png。
    const catalogRows = $('modelCatalogRows');
    if (catalogRows && !catalogRows.childElementCount) {
      catalogRows.innerHTML = settingRow('models.dev 目录',
        '浏览器匿名下载 models.dev 目录，无法获取时由中枢拉取。中枢校验后写入 KV；失败不影响现有目录，未更新前节点各自使用内嵌目录。',
        `<span class="text-xs text-muted tabular" id="modelCatalogMeta">尚未更新</span><button class="btn" id="btnUpdateModelCatalog" type="button">立即更新</button>`);
    }
    // 预设与中枢同步（Full only）
    const syncRows = $('presetSyncRows');
    if (syncRows && !syncRows.childElementCount) {
      syncRows.innerHTML = settingRow('预设同步',
        '检查各供应商的预设适配规则是否有新版本；一键更新会重新拉取中枢托管供应商，并把未手动改过规则的本地供应商换到最新预设规则。',
        `<span class="text-xs text-muted tabular" id="presetSyncMeta">检查中…</span><button class="btn" id="btnSyncProviders" type="button">立即同步</button>`);
    }
  }

  // --- View: Settings (M16, U3, U4) ---
  // Model catalog card (Hub only). The catalog itself never rides on /api/config
  // (1.6 MB): the page gets meta only, and this card is the single place that
  // asks for a refresh — no background polling, no automatic network call.
  const MODEL_CATALOG_ERROR_TEXT = {
    'models.dev_unreachable': '两个官方目录地址均未能读取，已保留现有目录',
    'models.dev_invalid': 'models.dev 返回的不是合法 JSON，已保留现有目录',
    catalog_invalid: '模型目录格式或大小校验失败，已保留现有目录',
    catalog_write_failed: '目录已下载，但中枢写入 KV 失败，请检查 KV 绑定和容量',
    catalog_not_found: '中枢还没有模型目录',
    method_not_allowed: '当前接口不接受该操作',
  };

  // 目录抓取时间的展示统一走 fmtTime()（v2 §4.3：一分钟内「刚刚」、七天内
  // 相对时间、更早显示日期）。

  // ≥1000 -> K, exactly 1000000 -> M (the ask's formatting rule). Values that are
  // not published stay absent rather than printing a misleading 0.
  function fmtTokens(n) {
    const v = Math.floor(Number(n) || 0);
    if (v <= 0) return '';
    if (v === 1000000) return '1M';
    if (v >= 1000) return `${Math.round(v / 1000)}K`;
    return String(v);
  }

  function modelCatalogMetaText(m) {
    if (!m || !m.present) return '尚未更新';
    const when = fmtTime(m.fetched_at);
    const count = Number(m.model_count) || 0;
    return `${when || '时间未知'} · ${count.toLocaleString('en-US')} 个模型`;
  }

  function renderModelCatalogCard(refresh) {
    const metaEl = $('modelCatalogMeta');
    const btn = $('btnUpdateModelCatalog');
    if (!metaEl && !btn) return;
    const apply = (m) => {
      if (m && typeof m === 'object' && m.ok !== false) {
        state.config = state.config || {};
        state.config.model_catalog_meta = {
          present: Boolean(m.present),
          fetched_at: m.fetched_at || '',
          model_count: Number(m.model_count) || 0,
        };
      }
      if (metaEl) metaEl.title = metaEl.textContent = modelCatalogMetaText(state.config?.model_catalog_meta);
    };
    apply(state.config?.model_catalog_meta);
    // The config snapshot may predate a previous update (or a different tab's
    // update), so the authoritative meta is fetched once per page.
    if (refresh || !state.modelCatalogMetaLoaded) {
      const pending = window.HOST.getModelCatalogMeta();
      state.modelCatalogMetaLoaded = pending;
      pending.then(m => {
        if (state.modelCatalogMetaLoaded !== pending) return;
        if (!m?.ok) throw new Error('meta_unavailable');
        apply(m);
      }).catch(() => {
        if (state.modelCatalogMetaLoaded !== pending) return;
        state.modelCatalogMetaLoaded = false;
        if (metaEl) metaEl.title = metaEl.textContent = '目录状态读取失败';
      });
    }
    if (btn) {
      btn.onclick = async () => {
        if (btn.disabled) return;
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = '更新中…';
        try {
          const res = await window.HOST.updateModelCatalog();
          if (res && res.ok) {
            state.modelCatalogMetaLoaded = true;
            apply({ present: true, fetched_at: res.fetched_at, model_count: res.model_count });
            // A new catalog can change a model's ladder/toggle answer: drop the
            // session memo so the next dropdown/summary asks again.
            state.modelInfoCache = {};
            toast(`模型目录已更新：${Number(res.model_count || 0).toLocaleString('en-US')} 个模型`, 'ok');
          } else {
            const code = String(res?.error || '');
            const status = Number(res?.status) || 0;
            const message = MODEL_CATALOG_ERROR_TEXT[code] || (status === 545
              ? 'Hub 边缘网关返回 HTTP 545，请稍后重试'
              : status >= 400 ? `Hub 返回 HTTP ${status}` : 'Hub 返回了无法识别的响应');
            const detail = code === 'models.dev_unreachable'
              ? (res.detail || '').split(' / ').map((value) => {
                  if (value === 'timeout') return '超时';
                  if (/^http_[1-5]\d{2}$/.test(value)) return `HTTP ${value.slice(5)}`;
                  return '连接失败';
                }).join(' / ')
              : '';
            toast(`更新失败：${message}${detail ? `（${detail}）` : ''}`, 'err');
          }
        } catch (e) {
          toast(`更新失败：${scrubUiText(e.message)}`, 'err');
        } finally {
          btn.disabled = false;
          btn.textContent = label;
        }
      };
    }
  }

  // --- 预设与中枢同步（Full only, 约定 C/D） ---
  // 说明位显示「N 个供应商有新版本」（GET /api/admin/providers/preset-status）；
  // 「一键更新」POST /api/admin/providers/sync，完成后在这行下方给一个简短
  // 结果清单（更新了谁、从哪个版本到哪个版本、Key 增减、跳过及原因）并刷新配置。
  // 与 state.presetUpdateFlags（供应商列表行「可更新」）共用同一次 status 查询。
  const presetSyncTimeKey = 'llmproxy_preset_sync_time';

  function updatePresetSyncStatus(res) {
    const meta = $('presetSyncMeta');
    if (!meta) return;
    const rows = res?.providers || [];
    const versions = [...new Set(rows.map((row) => row.current_version).filter(Boolean))];
    let lastSync = '';
    try {
      lastSync = fmtTime(localStorage.getItem(presetSyncTimeKey));
    } catch (_) {}
    const status = res?.ok
      ? (res.update_count > 0 ? `${res.update_count} 个可更新` : '暂无可确认的新版')
      : '预设状态未知';
    meta.title = meta.textContent = [versions.length === 1 ? versions[0] : '', status, lastSync ? `上次同步 ${lastSync}` : '尚无同步记录'].filter(Boolean).join(' · ');
  }

  function renderPresetSyncRow() {
    if (isHubMode()) return;
    const btn = $('btnSyncProviders');

    if (btn) {
      btn.onclick = async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        btn.textContent = '更新中…';
        const out = $('presetSyncResult');
        try {
          const res = await window.HOST.syncProviders();
          if (!res || res.ok !== true) {
            toast(`一键更新失败: ${scrubUiText(res?.error || '请求未成功')}`, 'err');
            return;
          }
          const updated = Array.isArray(res.updated) ? res.updated : [];
          const skipped = Array.isArray(res.skipped) ? res.skipped : [];
          const errors = Array.isArray(res.errors) ? res.errors : [];
          if (updated.length || !errors.length) {
            try {
              localStorage.setItem(presetSyncTimeKey, new Date().toISOString());
            } catch (_) {}
          }
          toast(updated.length
            ? `已更新 ${updated.length} 个供应商`
            : (errors.length ? `更新完成，${errors.length} 个失败` : '没有需要更新的供应商'),
            errors.length ? 'warn' : 'ok');
          // 简短结果清单：更新（版本 A → B · Key +n/-n）/ 跳过（原因）/ 失败（错误）。
          if (out) {
            const lines = [];
            for (const u of updated) {
              const keyBits = [];
              const ka = Number(u.keys_added) || 0;
              const kr = Number(u.keys_removed) || 0;
              if (ka) keyBits.push(`+${ka} Key`);
              if (kr) keyBits.push(`-${kr} Key`);
              lines.push(`✓ ${u.id}：${u.from_version || '（未绑定）'} → ${u.to_version || '?'}${keyBits.length ? `（${keyBits.join('，')}）` : ''}`);
            }
            for (const sp of skipped) lines.push(`− ${sp.id}：跳过（${sp.reason || '未说明'}）`);
            for (const er of errors) lines.push(`✗ ${er.id}：失败（${scrubUiText(er.error || '未知错误')}）`);
            out.hidden = lines.length === 0;
            out.classList.toggle('hidden', lines.length === 0);
            out.innerHTML = lines.map((l) => `<div class="text-xs">${eh(l)}</div>`).join('');
          }
          // 同步改了供应商的规则与 preset_version：重拉配置并让列表行重绘。
          await loadData();
        } catch (e) {
          toast(`一键更新异常: ${scrubUiText(e.message)}`, 'err');
        } finally {
          btn.disabled = false;
          btn.textContent = '立即同步';
        }
      };
    }
  }

  // 按当前 state.config 回填所有可编辑字段（id 与 mountSettingRows 挂载的行一致）。
  function fillSettingsValues() {
    state.config = state.config || {};
    state.config.settings = state.config.settings || {};
    const s = state.config.settings;

    const setVal = (id, val) => {
      const el = $(id);
      if (!el) return;
      const str = val !== undefined ? String(val) : '';
      if (typeof el._syncPicker === 'function') el._syncPicker(str);
      else el.value = str;
    };

    const isZeroVersion = state.config._version === 0;
    setVal('cfgRoutingStrategy', s.agent_routing_strategy || 'sticky_failover');
    renderSettingsLegacyStrategy($('cfgRoutingStrategy')?.value);
    setVal('cfgFirstByteTimeout', s.agent_first_byte_timeout_sec || 120);
    setVal('cfgCooldown429', isZeroVersion && !s.cooldown_rate_limit_sec ? 15 : (s.cooldown_rate_limit_sec ?? 15));
    setVal('cfgCooldown5xx', isZeroVersion && !s.cooldown_server_error_sec ? 30 : (s.cooldown_server_error_sec ?? 30));
    setVal('cfgCooldownNet', isZeroVersion && !s.cooldown_network_error_sec ? 15 : (s.cooldown_network_error_sec ?? 15));
    setVal('cfgCooldownAuth', isZeroVersion && !s.cooldown_auth_error_sec ? 86400 : (s.cooldown_auth_error_sec ?? 86400));
    setVal('cfgOcrInflight', s.ocr_max_inflight || DEFAULT_OCR_INFLIGHT);
    setVal('cfgKbConcurrency', s.kb_global_max_concurrency || 16);

    showSettingSecret('gwClientKey', s.client_key || s.proxy_api_key || '');

    if (window.HOST.capabilities.vaultClient) {
      const v = state.config?.vault || {};
      setVal('cfgVaultUrl', v.url || '');
      const vaultAddress = $('cfgVaultUrl');
      if (vaultAddress) vaultAddress.title = scrubUiText(v.url || '');
      showSettingSecret('cfgVaultToken', v.node_token || '');
    }

    const rawArea = $('rawConfigTextarea');
    if (rawArea && $('rawJsonDetails')?.open) {
      rawArea.value = JSON.stringify(state.config, null, 2);
    }
  }

  function renderSettingsView() {
    state.config = state.config || {};
    state.config.settings = state.config.settings || {};
    const hub = isHubMode();
    fillSettingsValues();
    if (hub) renderModelCatalogCard();
    else renderPresetSyncRow();
    renderSystemVersion();
    renderSettingsCooldown();

    // 回填完成 → 重取基线并刷新浮条（配置被外部改动/保存成功时浮条自动收起）。
    markSettingsBaseline();
    settingsSaveBarUpdate();
    applySettingsSections();
  }

  function renderSystemVersion() {
    const version = state.systemVersion?.current_version;
    $('sysCurrentVersionSub').textContent = [version || '—', state.systemUpdateStatus || ''].filter(Boolean).join(' · ');
    renderMirrorSwitch();
  }

  let mirrorSwitch = null;

  function renderMirrorSwitch() {
    if (isHubMode() || !state.systemVersion) return;
    const mirror = state.systemVersion.github_mirror || '';
    if (mirror) $('sysMirrorSub').textContent = `检查更新和升级经 ${mirror}`;
    else $('sysMirrorSub').textContent = '检查更新和升级走镜像，国内服务器建议打开';
    if (mirrorSwitch) return mirrorSwitch.setValue(Boolean(mirror));
    mirrorSwitch = mountFormSwitch('sysMirror', Boolean(mirror), 'GitHub 加速');
    $('sysMirrorControl').querySelector('[role="switch"]').addEventListener('click', saveMirrorSwitch);
  }

  async function saveMirrorSwitch() {
    const enabled = Boolean($('sysMirror').value);
    const result = await window.HOST.setGithubMirror(enabled).catch(() => null);
    if (result?.ok) {
      state.systemVersion = { ...state.systemVersion, github_mirror: result.github_mirror };
      toast(enabled ? '已开启 GitHub 加速' : '已关闭 GitHub 加速', 'ok');
    } else {
      toast(result?.error || '加速设置没有保存，请重试', 'err');
    }
    renderMirrorSwitch();
  }

  function renderSettingsCooldown() {
    const count = $('coolingKeyCount');
    if (!count) return;
    const keys = new Set(state.cooldownsAll.filter((entry) => entry.key_id).map((entry) => JSON.stringify([entry.provider, entry.key_id])));
    count.textContent = `${keys.size} 把 Key`;
    $('btnClearAllCooldowns').disabled = keys.size === 0;
  }

  async function clearSettingsCooldowns() {
    const ok = await confirmDialog({
      title: '解除全部冷却',
      message: '确定解除所有模型与密钥的当前冷却限制吗？',
      confirmText: '解除',
    });
    if (!ok) return;
    try {
      const res = await window.HOST.clearCooldowns();
      if (!res?.ok) throw new Error(res?.error || '解除失败');
      await refreshCooldowns();
      toast('已清除所有冷却状态', 'ok');
    } catch (e) {
      toast(scrubUiText(e.message), 'err');
    }
  }

  // 保存浮条上的「保存」：与旧页头「保存全部设置」按钮完全相同的校验与落盘路径
  // （原 #btnSaveSettings 的处理体，按钮本身已由浮条取代）。
  let settingsSavePending = false;

  async function saveSettingsFromBar() {
    if (settingsSavePending || !settingsDirtyCount() || !state.config) return;
    // Never hand a live config object (or a live nested settings map) to a save.
    const draft = structuredClone(state.config);
    const s = draft.settings ||= {};
    const values = settingsSnapshot();
    const changed = id => values[id] !== settingsBaseline[id];

    const parseBoundedInt = (id, label, min, max, fallback) => {
      const raw = ($(id)?.value ?? '').trim();
      if (raw === '') return { val: fallback };
      const n = Number(raw);
      if (!Number.isFinite(n) || n < min || n > max) {
        return { error: `${label} 需在 ${min} ~ ${max} 之间` };
      }
      return { val: Math.floor(n) };
    };

    const fbTimeout = parseBoundedInt('cfgFirstByteTimeout', '首字超时', 5, 600, 120);
    if (fbTimeout.error) return toast(fbTimeout.error, 'err');
    const cd429 = parseBoundedInt('cfgCooldown429', '429 限流冷却', 0, 86400, 15);
    if (cd429.error) return toast(cd429.error, 'err');
    const cd5xx = parseBoundedInt('cfgCooldown5xx', '5xx 异常冷却', 0, 86400, 30);
    if (cd5xx.error) return toast(cd5xx.error, 'err');
    const cdNet = parseBoundedInt('cfgCooldownNet', '网络超时冷却', 0, 86400, 15);
    if (cdNet.error) return toast(cdNet.error, 'err');
    const cdAuth = parseBoundedInt('cfgCooldownAuth', '鉴权失败冷却', 0, 604800, 86400);
    if (cdAuth.error) return toast(cdAuth.error, 'err');
    const ocrInf = parseBoundedInt('cfgOcrInflight', 'OCR 接口并发', 1, 64, Number(DEFAULT_OCR_INFLIGHT));
    if (ocrInf.error) return toast(ocrInf.error, 'err');
    const kbConc = parseBoundedInt('cfgKbConcurrency', 'OCR · 向量 · 重排总并发', 1, 256, 16);
    if (kbConc.error) return toast(kbConc.error, 'err');

    if (window.HOST.capabilities.vaultClient && (changed('cfgVaultUrl') || changed('cfgVaultToken'))) {
      const prevUrl = (state.config?.vault?.url || '').trim();
      const vUrl = changed('cfgVaultUrl') ? values.cfgVaultUrl.trim() : prevUrl;
      const vToken = String(changed('cfgVaultToken') ? values.cfgVaultToken : (draft.vault?.node_token || '')).trim();
      const maskedToken = isMaskedSecretVal(vToken);
      if (maskedToken && vUrl && vUrl !== prevUrl) {
        toast('更换 Vault 中枢地址时，请重新填写对应的 NODE_TOKEN', 'warn');
        return;
      }
      if (vUrl || vToken) {
        draft.vault = {
          url: vUrl,
          node_token: maskedToken ? (vUrl === prevUrl ? vToken : '') : vToken,
        };
      } else if (state.config?.vault) {
        draft.vault = { url: '', node_token: '' };
      }
    }

    if (changed('gwClientKey')) {
      const ck = (settingsSecrets.gwClientKey || '').trim();
      s.client_key = ck;
      s.proxy_api_key = ck;
    }
    if (changed('cfgRoutingStrategy')) s.agent_routing_strategy = $('cfgRoutingStrategy')?.value || 'sticky_failover';
    if (changed('cfgFirstByteTimeout')) s.agent_first_byte_timeout_sec = fbTimeout.val;
    if (changed('cfgCooldown429')) s.cooldown_rate_limit_sec = cd429.val;
    if (changed('cfgCooldown5xx')) s.cooldown_server_error_sec = cd5xx.val;
    if (changed('cfgCooldownNet')) s.cooldown_network_error_sec = cdNet.val;
    if (changed('cfgCooldownAuth')) s.cooldown_auth_error_sec = cdAuth.val;
    if (changed('cfgOcrInflight')) s.ocr_max_inflight = ocrInf.val;
    if (changed('cfgKbConcurrency')) s.kb_global_max_concurrency = kbConc.val;

    delete s.run_mode;
    delete s.mode_schedule_enabled;
    delete s.mode_schedule_agent_window;
    delete s.mode_schedule_timezone;
    delete s.mode_schedule_webhook_url;
    delete s.mode_schedule_webhook_secret;

    for (const model of Object.values(draft.agent_models || {})) if (model) delete model._keySel;
    const host = window.HOST;
    const session = host.sessionRevision;
    const current = () => session === host.sessionRevision;
    const isSnapshot = cfg => cfg && cfg.ok !== false && cfg._version != null && cfg.providers && cfg.settings;
    const section = $('viewSettings');
    settingsSavePending = true;
    section.inert = true;
    try {
      const res = await host.saveConfig(draft);
      if (!current()) return;
      const data = res?.data;
      if (isSaveConflict(res, data)) {
        // No automatic POST on conflict. Preserve the form; a deliberate retry
        // applies only its dirty fields to the latest authoritative snapshot.
        const fresh = await host.getConfig();
        if (!current()) return;
        if (isSnapshot(fresh) && Number(fresh._version) >= Number(state.config?._version)) displayConfig(fresh);
        toast('配置已被改动，本次没有保存。草稿已保留，请核对后重试。', 'warn');
        return;
      }
      if (res?.status !== 200 || data?.ok === false) {
        const error = data?.error;
        toast(scrubUiText(typeof error === 'string' ? error : error?.message || '设置没有保存，请重试'), 'err');
        return;
      }
      let saved = data?.config || data;
      if (!isSnapshot(saved)) {
        try { saved = await host.getConfig(); } catch (_) { saved = null; }
        if (!current()) return;
        if (!isSnapshot(saved) || Number(saved._version) < Number(data?._version || 0)) {
          toast('服务器已接收保存，但没有确认最新配置。请刷新核对后再操作。', 'warn');
          return;
        }
      }
      if (Number(saved._version) < Number(state.config?._version)) saved = state.config;
      displayConfig(saved, { saved: true });
      if (state.activeTab !== 'settings') {
        fillSettingsValues();
        markSettingsBaseline();
        settingsSaveBarUpdate();
      }
      toast('设置保存成功', 'ok');
      if (host.capabilities.vaultClient) await loadVaultManifest({ force: true });
    } catch (e) {
      if (current()) toast(`设置操作异常：${scrubUiText(e.message)}`, 'err');
    } finally {
      section.inert = false;
      settingsSavePending = false;
    }
  }

  // 把「待保存的改动」贴到服务端刚回读的配置上。
  //
  // 冲突重试时不能拿本地的过期快照硬覆盖：服务端在冲突发生前可能刚写下
  // 别的内容（本页的 verify-key 结论就是最常见的一种），整份覆盖会把那份
  // 内容冲掉。所以这里只把「用户正在改的那一项」搬到服务端最新配置上，
  // 其余部分原样保留。
  //
  // edit: { scope: 'agent_models' | 'providers', key, value, removeKey? }
  function applyPendingEdit(freshCfg, edit) {
    if (!freshCfg || !edit || !edit.key) return null;
    const bag = edit.scope === 'agent_models' ? 'agent_models' : edit.scope === 'providers' ? 'providers' : null;
    if (!bag) return null;
    const cfg = Object.assign({}, freshCfg);
    const section = Object.assign({}, freshCfg[bag] || {});
    const serverProv = section[edit.key];
    section[edit.key] = edit.value;
    // 改名：服务端那份配置里的旧键也要删掉，否则两条路由并存。
    if (edit.removeKey && edit.removeKey !== edit.key) delete section[edit.removeKey];
    // 服务端在冲突发生前可能刚给某把 Key 写下了测试结论（verify-key 会落盘
    // last_test）。整份替换供应商会把那份结论冲掉，所以按 Key 标签把它
    // 捞回来 —— 密钥本体与其它属性仍以用户这份为准。
    if (bag === 'providers' && serverProv?.api_keys && edit.value?.api_keys) {
      for (const sk of serverProv.api_keys) {
        const mine = sk?.last_test && edit.value.api_keys.find((k) => k && (k.label || k.id) === (sk.label || sk.id));
        if (mine && sk.last_test.verdict &&
            (!mine.last_test?.verdict || Date.parse(sk.last_test.at) > Date.parse(mine.last_test.at))) {
          mine.last_test = sk.last_test;
        }
      }
    }
    cfg[bag] = section;
    return edit.limits ? applyModelLimits(cfg, edit.limits) : cfg;
  }

  // --- Common Helper: Persist Config ---
  //
  // pendingEdit: 可选的「待保存的改动」。冲突重试时用它把用户的改动重新
  // 贴到服务端最新的配置上（而不是拿一份过期快照硬覆盖）。
  // 返回 true = 落盘成功；false = 没保存成（调用方要负责回读 state.config）。
  async function persistConfig(successMsg, pendingEdit) {
    try {
      // m._keySel is editor-session state (checked-key pills), not config. The
      // full backend drops unknown route fields on the typed round-trip, but the
      // hub stores the payload verbatim in KV — strip it here so both hosts
      // honor the documented "dies with the config round-trip on save".
      for (const m of Object.values(state.config?.agent_models || {})) {
        if (m) delete m._keySel;
      }
      const res = await window.HOST.saveConfig(state.config);
      const data = res?.data || res || {};

      if (isSaveConflict(res, data)) {
        // 冲突时服务端会带回 current_version / submitted_version。
        // 落后一两版 = 本页自己的 verify-key 请求把结论落盘导致的（不是
        // 「别人改了」）；落后更多 = 真的有人在别处改了配置。
        const curVer = Number(data?.current_version ?? data?.data?.current_version);
        const subVer = Number(data?.submitted_version ?? data?.data?.submitted_version);
        const drift = curVer - subVer;
        // 版本只差一两版：多半是本页的测试请求把配置落盘了。回读服务端最新
        // 的配置，把用户正在改的那一项贴上去再保存 —— 用户的改动保住了，
        // 服务端刚写下的测试结论也不会被过期快照冲掉。
        if (pendingEdit && drift > 0 && drift <= 2) {
          const fresh = await window.HOST.getConfig?.();
          const merged = fresh && fresh._version === curVer ? applyPendingEdit(fresh, pendingEdit) : null;
          if (merged) {
            toast('配置版本已对齐，正在重试保存…', 'info');
            if (applySaveResponse(await window.HOST.saveConfig(merged), successMsg)) return true;
          }
        }
        // 真冲突：明确告诉操作者「改动没有保存」，而不是含糊地说「被人改了」。
        toast('保存未成功：配置已被改动，本次修改没有保存。请刷新后重试。', 'err');
        await loadData();
        return false;
      }

      if (!applySaveResponse(res, successMsg)) {
        const errMsg = typeof data.error === 'string' ? data.error : data.error?.message || '保存失败';
        if (isEmptyTemplateGuard(res, data)) {
          // 中枢的模板守卫（edgeone-hub/lib/config.js）：保存后一个「启用且有启用 Key」
          // 的供应商都不剩，节点下一次拉配置就会全断，守卫直接拒收。透传后端的英文
          // 报错对操作者没用 —— 要给可执行的补救指引。
          toast('保存未生效：中枢要求至少保留一个「已启用且有启用 Key」的供应商，否则节点下一次拉配置会全断。请先给某个供应商添加一把启用的 Key，再重试。', 'err');
          return false;
        }
        // 约定 C：本地 Key 与中枢 Key 同标签 → Full 节点返回
        // 400 {"ok":false,"error":"key_label_conflict","label":"…"}。译成可执行的话。
        if (res?.status === 400 && (data.error === 'key_label_conflict' || data.error?.code === 'key_label_conflict')) {
          toast(`保存未生效：标签「${data.label || '?'}」已被该供应商的中枢 Key 占用，请换一个标签`, 'err');
          return false;
        }
        toast(scrubUiText(errMsg), 'err');
        return false;
      }
      return true;
    } catch (e) {
      toast(`保存异常: ${scrubUiText(e.message)}`, 'err');
      return false;
    }
  }

  // 中枢的「空模板」守卫：保存的配置里一个可用供应商都不剩。
  // edgeone-hub/lib/config.js 抛 ConfigValidationError → HTTP 400。
  function isEmptyTemplateGuard(res, data) {
    const msg = typeof data?.error === 'string' ? data.error : data?.error?.message || '';
    return res?.status === 400 && /empty template|at least one enabled provider/i.test(msg);
  }

  // 保存请求是不是撞上了 CAS 冲突（409 config_version_conflict）。
  function isSaveConflict(res, data) {
    return res?.status === 409 ||
      data?.error === 'config_version_conflict' ||
      res?.error === 'config_version_conflict' ||
      data?.code === 'cas_version_conflict' ||
      data?.error?.code === 'cas_version_conflict' ||
      (typeof data?.error === 'string' && data.error.includes('conflict'));
  }

  // 把一次保存的响应落到 state.config 并重绘。成功返回 true。
  function applySaveResponse(res, successMsg) {
    const data = res?.data || res || {};
    if (isSaveConflict(res, data)) return false;
    if (!(res?.status === 200 || data?.ok || data?._version !== undefined)) return false;
    const config = data.config || (data._version !== undefined || data.providers ? data : state.config);
    if (data.config && data._version) config._version = data._version;
    if (config) displayConfig(config, { saved: true });
    toast(successMsg || '保存成功', 'ok');
    return true;
  }

  window.addEventListener('DOMContentLoaded', init);
