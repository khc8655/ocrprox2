// Hub 统计与 Full 概览。
  const FAILURE_REASON_LABELS = {
    auth_invalid: 'Key 无效或无权限',
    quota_exhausted: '额度/余额耗尽',
    rate_limited: '被限流',
    model_not_found: '模型不存在',
    context_too_long: '上下文超长',
    upstream_error: '上游服务错误',
    timeout: '超时',
    network: '网络错误',
    client_disconnected: '客户端断开',
    bad_response: '上游响应异常',
    protocol_mismatch: '协议不匹配',
    no_candidate: '没有可用来源',
    config_unavailable: '配置不可用',
    unknown: '未知',
  };

  function reasonLabel(reason) {
    const r = String(reason || '');
    return FAILURE_REASON_LABELS[r] || r;
  }


  const overviewErrorsKey = 'llmproxy_overview_errors_cleared_through';
  const errorPageSize = 50;
  const errorReplayLimit = 200;
  let overviewLoaded = false;
  let overviewLoadID = 0;
  let overviewErrors = [];
  let overviewErrorLimit = errorPageSize;
  let overviewErrorsLimited = false;
  let overviewClearedThrough = 0;
  try {
    overviewClearedThrough = Number(localStorage.getItem(overviewErrorsKey)) || 0;
  } catch (_) {}

  function usagePeriodStart(period) {
    const start = new Date();
    if (period === 'today') start.setHours(0, 0, 0, 0);
    else start.setDate(start.getDate() - (period === '7d' ? 7 : 30));
    return Math.floor(start.getTime() / 1000);
  }

  function isFailedRequest(rec) {
    return rec && (Number(rec.status) >= 400 || rec.status === 0) &&
      rec.source !== 'probe' && rec.ep !== '/admin/test-key';
  }

  function renderOverviewUsage(usage) {
    const totals = usage.totals || {};
    const requests = totals.requests || 0;
    const input = totals.input_tokens || 0;
    const output = totals.output_tokens || 0;
    const failures = totals.failed || 0;
    const { formatRate, formatTokens, renderUsageChart } = window.USAGE;
    $('statRequests').textContent = requests.toLocaleString();
    $('statRequestsSub').textContent = `成功率 ${formatRate(totals.success || 0, requests)}`;
    $('statTokens').textContent = formatTokens(input + output);
    $('statTokensSub').textContent = `输入 ${formatTokens(input)} · 输出 ${formatTokens(output)}`;
    $('statFailures').textContent = failures.toLocaleString();

    const retried = totals.retried_requests || 0;
    const failuresAfterRetry = overviewErrors.filter((r) => r.tries > 1 || r.retried_ms > 0).length;
    const retryLabel = overviewErrors.length === failures && failuresAfterRetry <= retried
      ? `重试后成功 ${(retried - failuresAfterRetry).toLocaleString()}`
      : `重试请求 ${retried.toLocaleString()}`;
    $('statFailuresSub').textContent = `${formatRate(failures, requests)} · ${retryLabel}`;

    renderUsageChart(Array.isArray(usage.series) ? usage.series : []);
    const rank = $('usageModelRanks');
    const entries = Object.entries(usage.models || {}).map(([model, row]) => ({
      model, requests: Number(row.requests) || 0,
      tokens: (Number(row.in_tokens) || 0) + (Number(row.out_tokens) || 0),
    }));
    entries.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.model.localeCompare(b.model));
    rank.replaceChildren();
    if (!entries.length) {
      rank.appendChild(listRow({ title: '当前周期暂无模型用量', cls: 'text-muted' }));
      return;
    }
    for (const { model, requests, tokens } of entries.slice(0, 10)) {
      const route = state.config?.agent_models?.[model];
      const candidates = route?.candidates || state.config?.kb_models?.[model] || [];
      const source = candidates.find((c) => c?.enabled !== false && c?.provider);
      const provider = source ? providerNameOf(source.provider) : '';
      const share = ce('progress');
      share.className = 'overview-model-share';
      share.max = Math.max(input + output, tokens, 1);
      share.value = tokens;
      share.setAttribute('aria-label', `Token 占比 ${formatRate(tokens, input + output)}`);
      share.title = formatRate(tokens, input + output);
      rank.appendChild(listRow({
        cls: 'overview-model-row',
        title: eh(model),
        sub: eh([provider, `${requests.toLocaleString()} 次`].filter(Boolean).join(' · ')),
        extra: share,
        count: formatTokens(tokens),
      }));
    }
  }

  function errorTarget(rec) {
    return [rec.provider && providerNameOf(rec.provider), rec.key_id].filter(Boolean).join(' / ') || '—';
  }

  function errorReason(rec) {
    return reasonLabel(rec.reason) || rec.err_type || '—';
  }

  function requestErrorDetail(rec) {
    const attempts = Array.isArray(rec.try_failed) ? rec.try_failed : [];
    const final = attempts.at(-1) || rec;
    const attemptHtml = (attempt, index) => `<li class="reqlog-try">
      <div class="reqlog-try-line">
        <strong>${index + 1}.</strong><span>${eh(errorTarget(attempt))}</span>
        <span class="overview-fail tabular">${eh(String(attempt.status || '无响应'))}</span>
        <span>${eh(errorReason(attempt))}</span>
        ${attempt.ms ? `<span class="text-muted tabular">${Number(attempt.ms)}ms</span>` : ''}
      </div>
      ${attempt.err ? `<div class="reqlog-err">${eh(scrubUiText(attempt.err))}</div>` : ''}
    </li>`;
    return `<div class="text-sm" title="${eh(new Date(rec.t * 1000).toLocaleString())}">${eh(rec.req || '—')} · ${eh(fmtTime(rec.t))} · ${eh(errorReason(final))}</div>
      ${attempts.length
        ? `<ol class="overview-attempts">${attempts.map(attemptHtml).join('')}</ol>`
        : `<p class="text-muted text-sm">没有上游尝试明细</p>${final.err ? `<div class="reqlog-err">${eh(scrubUiText(final.err))}</div>` : ''}`}`;
  }

  function showRequestError(requests, trigger) {
    const dlg = $('requestErrorDialog');
    const body = $('requestErrorBody');
    const detail = ce('div');
    detail.innerHTML = requestErrorDetail(requests[0]);
    body.replaceChildren(detail);
    if (requests.length > 1) {
      const picker = makePillSelect({
        sm: true, ariaLabel: '查看组内请求', value: '0',
        options: requests.map((rec, i) => ({ value: String(i), label: `${i + 1} / ${requests.length} · ${new Date(rec.t * 1000).toLocaleString()}` })),
        onChange: (i) => { detail.innerHTML = requestErrorDetail(requests[i]); },
      });
      picker.el.classList.add('mb-2');
      body.prepend(picker.el);
    }
    registerDialog(dlg.id, () => {
      closeDialog(dlg);
      if (trigger.isConnected) trigger.focus();
    });
    openDialog(dlg, { focus: 'btnCloseRequestError' });
  }

  function renderRecentRequests() {
    const container = $('recentReqList');
    const groups = [];
    let count = 0;
    for (const rec of overviewErrors.slice().reverse()) {
      if (rec.t <= overviewClearedThrough) continue;
      count++;
      const final = rec.try_failed?.at(-1) || rec;
      const key = JSON.stringify([rec.req, rec.status, final.provider, final.key_id, final.reason, final.err_type]);
      const last = groups.at(-1);
      if (last?.key === key) last.requests.push(rec);
      else groups.push({ key, final, requests: [rec] });
    }
    const heading = $('overviewErrorsTitle');
    heading.textContent = `错误日志 · ${count}${overviewErrorsLimited ? '（近期）' : ''}`;
    heading.title = overviewErrorsLimited ? `查阅范围为最近 ${errorReplayLimit} 条失败或重试记录` : '';
    $('btnClearErrors').disabled = count === 0;
    toggle('btnShowMoreErrors', groups.length > overviewErrorLimit);
    container.replaceChildren();
    if (!count) {
      container.appendChild(listRow({ title: overviewLoaded ? '查阅范围内暂无失败请求' : '正在加载错误日志…', cls: 'text-muted' }));
      return;
    }

    const wrap = ce('div');
    wrap.className = 'table-wrap';
    const table = ce('table');
    table.className = 'data-table overview-errors';
    table.innerHTML = '<thead><tr><th>时间</th><th>模型</th><th>供应商 / Key</th><th>状态</th><th>原因</th><th class="r">请求数</th></tr></thead>';
    const body = table.createTBody();
    for (const { final, requests } of groups.slice(0, overviewErrorLimit)) {
      const rec = requests[0];
      const row = body.insertRow();
      row.className = 'reqlog-row';
      const model = rec.req || '—';
      const status = Number(rec.status) || '—';
      row.innerHTML = `<td class="tabular text-muted" title="${eh(new Date(rec.t * 1000).toLocaleString())}">${eh(fmtTime(rec.t))}</td>
        <td><button type="button" class="overview-error-button">${lineText(model)}</button></td>
        <td class="text-muted">${lineText(errorTarget(final))}</td>
        <td><span class="overview-fail tabular">${status}</span></td>
        <td>${lineText(errorReason(final))}</td>
        <td class="r tabular text-muted">${requests.length}</td>`;
      const button = row.querySelector('button');
      button.setAttribute('aria-label', `查看 ${model} 的失败详情`);
      clk(row, () => showRequestError(requests, button));
    }
    wrap.appendChild(table);
    container.appendChild(wrap);
  }

  function requestDuration(value) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms < 0) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)} 秒` : `${ms} ms`;
  }

  function requestSpeed(rec) {
    const out = Number(rec.out);
    const ttft = Number(rec.ttft_ms);
    const flow = Number(rec.flow_ms) || (ttft > 0 ? Number(rec.ms) - ttft : 0);
    return rec.stream && Number.isFinite(out) && out > 0 && flow >= 20
      ? `${Math.round(out * 1000 / flow).toLocaleString()} token/秒` : '—';
  }

  function renderRecentTraffic(records) {
    const container = $('recentTrafficList');
    if (!records.length) {
      container.replaceChildren(listRow({ title: '暂无客户端请求', cls: 'text-muted' }));
      return;
    }
    const wrap = ce('div');
    wrap.className = 'table-wrap';
    const table = ce('table');
    table.className = 'data-table data-table--compact overview-traffic';
    table.innerHTML = '<thead><tr><th>时间</th><th class="cell-flex">请求模型</th><th class="cell-flex">实际模型 / 供应商</th><th class="r">输入 Token</th><th class="r">输出 Token</th><th class="r">首字耗时</th><th class="r">总耗时</th><th class="r" title="仅显示有可靠输出计时的流式请求">速度</th><th>状态</th></tr></thead>';
    const body = table.createTBody();
    for (const rec of records.slice().reverse()) {
      const row = body.insertRow();
      const date = new Date(Number(rec.t) * 1000);
      const status = Number(rec.status) || 0;
      const failed = isFailedRequest(rec);
      const statusWord = status ? String(status) : '无响应';
      const statusHtml = dotWord(failed ? 'err' : 'ok', statusWord);
      const withDetail = failed || Boolean(rec.try_failed?.length);
      const provider = rec.provider || rec.try_failed?.at(-1)?.provider;
      row.innerHTML = `<td class="tabular text-muted" title="${eh(date.toLocaleString())}">${eh(date.toLocaleTimeString([], { hour12: false }))}</td>
        <td>${lineText(rec.req || '—')}</td>
        <td>${lineText(provider ? `${rec.served || '—'} · ${providerNameOf(provider)}` : rec.served || '—')}</td>
        <td class="r tabular">${(Number(rec.in) || 0).toLocaleString()}</td>
        <td class="r tabular">${(Number(rec.out) || 0).toLocaleString()}</td>
        <td class="r tabular">${rec.stream && rec.ttft_ms > 0 ? requestDuration(rec.ttft_ms) : '—'}</td>
        <td class="r tabular">${requestDuration(rec.ms)}</td>
        <td class="r tabular">${requestSpeed(rec)}</td>
        <td>${withDetail ? `<button type="button" class="overview-error-button" aria-label="查看 ${eh(rec.req || '请求')} 的失败尝试">${statusHtml}</button>` : statusHtml}</td>`;
      const button = row.querySelector('button');
      clk(button, () => showRequestError([rec], button));
    }
    wrap.appendChild(table);
    container.replaceChildren(wrap);
  }

  async function loadRecentTraffic() {
    const button = $('btnRefreshRecentTraffic');
    const container = $('recentTrafficList');
    if (button.disabled || !window.HOST.getToken()) return;
    button.disabled = true;
    container.setAttribute('aria-busy', 'true');
    if (!container.firstChild) {
      container.appendChild(listRow({ title: '正在加载最近请求…', cls: 'text-muted' }));
    }
    try {
      const res = await window.HOST.getRecentRequests(50, false, true);
      if (!res?.ok) throw new Error('recent requests unavailable');
      renderRecentTraffic(res.requests || []);
    } catch (_) {
      container.replaceChildren(listRow({ title: '最近请求加载失败，请刷新重试', cls: 'text-muted' }));
    } finally {
      button.disabled = false;
      container.removeAttribute('aria-busy');
    }
  }

  async function loadActivityData({ refreshRecent = true } = {}) {
    if (!window.HOST.getToken()) return;
    if (refreshRecent) loadRecentTraffic();
    else overviewErrorLimit = errorPageSize;
    const loadID = ++overviewLoadID;
    const period = state.currentPeriod;
    const start = usagePeriodStart(period);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    const box = $('fullOverviewBox');
    box.setAttribute('aria-busy', 'true');
    const [usage, recent] = await Promise.allSettled([
      window.HOST.getUsage(period, tz),
      window.HOST.getRecentRequests(errorReplayLimit, true, true),
    ]);
    if (loadID !== overviewLoadID) return;
    box.removeAttribute('aria-busy');
    overviewLoaded = true;
    const replay = recent.value?.requests || [];
    overviewErrorsLimited = !recent.value?.truncated && replay[0]?.t >= start;
    if (recent.value?.ok) {
      overviewErrors = replay.filter((rec) => rec.t >= start && isFailedRequest(rec));
      renderRecentRequests();
    } else {
      overviewErrors = [];
      renderRecentRequests();
      $('recentReqList').replaceChildren(listRow({ title: '错误日志加载失败', cls: 'text-muted' }));
    }
    if (usage.value?.ok) {
      renderOverviewUsage(usage.value);
    } else {
      for (const id of ['statRequests', 'statRequestsSub', 'statTokens', 'statTokensSub', 'statFailures', 'statFailuresSub']) {
        $(id).textContent = '—';
      }
      $('usageChartBox').replaceChildren(listRow({ title: '用量加载失败', cls: 'text-muted' }));
      $('usageModelRanks').replaceChildren();
    }
  }

  async function clearOverviewErrors() {
    const ok = await confirmDialog({
      title: '清空错误日志',
      message: '从此浏览器隐藏已记录的错误。用量统计和服务器账本会保留。',
      confirmText: '清空',
    });
    if (!ok) return;
    overviewErrorLimit = errorPageSize;
    overviewClearedThrough = Math.floor(Date.now() / 1000);
    try {
      localStorage.setItem(overviewErrorsKey, String(overviewClearedThrough));
    } catch (_) {}
    renderRecentRequests();
    toast('错误日志已清空', 'ok');
  }

  // ================================================================
  // 中枢概览（#statsView）使用节点上报的数据。
  // 顶部一条指标带（在线节点 / 节点累计调用与成功率 / 下发规模 / 配置同步）+
  // 「模型使用分布」「节点分布」两张表；数据只来自节点上报（node.usage），
  // 聚合口径与原 renderHubOverview 一致（15 分钟在线窗口、model_stats 优先、
  // models 计数回退）。原函数随 #hubKpiGrid / #hubModelUsageBody 一并退役，
  // 数据源不变；页头注明更新时间。
  // ================================================================

  // Token 量的紧凑展示（1.2M / 340K）。
  function fmtCompactTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return `${String(Math.round(v / 100000) / 10).replace(/\.0$/, '')}M`;
    if (v >= 1000) return `${Math.round(v / 1000)}K`;
    return String(v);
  }

  function fmtPct(x) {
    return `${Math.round(x * 10) / 10}%`;
  }

  // 占比条：纯 SVG（尺寸用 SVG 属性，颜色走既有 chart-rect 类，无内联样式）。
  function statsShareBarHtml(pct) {
    const w = Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
    const fillW = pct > 0 ? Math.max(1.5, w) : 0;
    return `<svg viewBox="0 0 100 8" preserveAspectRatio="none" width="100%" height="8" role="img" aria-label="占比 ${fmtPct(pct)}"><rect x="0" y="1" width="100" height="6" rx="3" class="chart-rect--out"></rect><rect x="0" y="1" width="${fillW}" height="6" rx="3" class="chart-rect--in"></rect></svg>`;
  }

  // 聚合：口径与原 renderHubOverview 相同，另加每节点的调用合计与最常用模型。
  function computeHubStats() {
    const cfg = state.config || {};
    const providers = cfg.providers || {};
    const agentModels = cfg.agent_models || {};
    const nodes = (state.nodes || []).slice();
    const date = nodes.reduce((latest, n) => n.enabled !== false && n.usage?.date > latest ? n.usage.date : latest, '');
    let onlineCount = 0;
    let pendingCount = 0;
    let revokedCount = 0;
    let totalSyncs = 0;
    let total304 = 0;
    let hasExactStats = false;
    const modelUsage = new Map(); // model -> { nodes:Set, requests, success, failed, inTok, outTok, exact }
    const nodeRows = [];

    for (const n of nodes) {
      totalSyncs += Number(n.sync_count) || 0;
      total304 += Number(n.hit_304_count) || 0;
      const st = nodeStatusWord(n);
      if (st.word === '已上报' || st.word === '已同步') onlineCount++;
      else if (st.word === '待安装') pendingCount++;
      else if (st.word === '已吊销') revokedCount++;

      let nodeCalls = 0;
      let nodeSuccess = 0;
      let nodeFailed = 0;
      let topModel = '';
      let topCalls = 0;
      const u = n.enabled !== false && (!date || n.usage?.date === date) ? n.usage : null;
      if (u && typeof u === 'object') {
        const statsMap = u.model_stats && typeof u.model_stats === 'object' ? u.model_stats : null;
        const fallback = !statsMap && u.models && typeof u.models === 'object' ? u.models : null;
        const entries = statsMap ? Object.entries(statsMap) : Object.entries(fallback || {});
        for (const [model, raw] of entries) {
          const calls = statsMap ? Number(raw?.calls ?? raw?.requests) || 0 : Number(raw) || 0;
          if (calls <= 0) continue;
          let agg = modelUsage.get(model);
          if (!agg) {
            agg = { nodes: new Set(), requests: 0, success: 0, failed: 0, inTok: 0, outTok: 0, exact: false };
            modelUsage.set(model, agg);
          }
          agg.nodes.add(n.name || n.id);
          agg.requests += calls;
          nodeCalls += calls;
          if (statsMap) {
            const s = Number(raw?.successes ?? raw?.success) || 0;
            const f = Number(raw?.failed) || 0;
            agg.success += s;
            agg.failed += f;
            agg.inTok += Number(raw?.in_tokens ?? raw?.input_tokens) || 0;
            agg.outTok += Number(raw?.out_tokens ?? raw?.output_tokens) || 0;
            agg.exact = true;
            hasExactStats = true;
            nodeSuccess += s;
            nodeFailed += f;
          }
          if (calls > topCalls) {
            topCalls = calls;
            topModel = model;
          }
        }
      }
      if (u?.date) {
        nodeCalls = Number(u.requests) || 0;
        nodeSuccess = Number(u.successes) || 0;
        nodeFailed = Number(u.failed) || 0;
        hasExactStats = true;
      }
      // 节点分布只看真实参与过同步的节点：待安装与已吊销不进表（与效果图一致）。
      if (st.word !== '待安装' && st.word !== '已吊销') {
        nodeRows.push({ node: n, status: st, calls: nodeCalls, success: nodeSuccess, failed: nodeFailed, topModel });
      }
    }

    const models = [...modelUsage.entries()].sort((a, b) => b[1].requests - a[1].requests);
    const totalCalls = nodeRows.reduce((sum, row) => sum + row.calls, 0);
    const successCalls = nodeRows.reduce((sum, row) => sum + row.success, 0);
    const failedCalls = nodeRows.reduce((sum, row) => sum + row.failed, 0);
    nodeRows.sort((a, b) => b.calls - a.calls
      || String(a.node.name || a.node.id).localeCompare(String(b.node.name || b.node.id)));
    let totalKeys = 0;
    for (const p of Object.values(providers)) totalKeys += (p?.api_keys || []).length;

    return {
      nodes, date,
      onlineCount,
      pendingCount,
      revokedCount,
      totalSyncs,
      total304,
      totalCalls,
      successCalls,
      failedCalls,
      hasExactStats,
      providers: Object.keys(providers).length,
      totalKeys,
      modelsCount: Object.keys(agentModels).length,
      models,
      nodeRows,
    };
  }

  function renderStatsView() {
    const kpiGrid = $('statsKpiGrid');
    const modelBody = $('statsModelUsageBody');
    const nodeBody = $('statsNodeDistBody');
    if (!kpiGrid || !modelBody || !nodeBody) return;
    const agg = computeHubStats();

    // —— 指标带 ——
    const rateBase = agg.successCalls + agg.failedCalls;
    const kpis = [
      {
        label: '已联系节点',
        value: `${agg.onlineCount} <span class="text-xs text-muted">/ ${agg.nodes.length}</span>`,
        sub: `${agg.pendingCount} 个待安装 · ${agg.revokedCount} 个已吊销`,
      },
      {
        label: agg.date ? '日报调用' : '总调用',
        value: String(agg.totalCalls),
        sub: agg.hasExactStats && rateBase > 0 ? `成功率 ${fmtPct((agg.successCalls / rateBase) * 100)}` : '暂无上报',
      },
      {
        label: '下发规模',
        value: String(agg.providers),
        sub: `${agg.totalKeys} 把 Key · ${agg.modelsCount} 个模型`,
      },
      {
        label: '配置同步',
        value: String(agg.totalSyncs),
        sub: `304 命中 ${agg.total304} 次`,
      },
    ];
    kpiGrid.innerHTML = kpis.map((k) => `<div class="kpi-card"><span class="kpi-label">${eh(k.label)}</span><span class="kpi-value">${k.value}</span><span class="kpi-sub">${eh(k.sub)}</span></div>`).join('');

    // —— 模型使用分布 ——
    if (agg.models.length === 0) {
      modelBody.innerHTML = '<tr><td colspan="6" class="text-muted">本期暂无模型使用数据。</td></tr>';
    } else {
      modelBody.innerHTML = agg.models.map(([model, m]) => {
        const pct = agg.totalCalls > 0 ? (m.requests / agg.totalCalls) * 100 : 0;
        const rateTxt = m.exact && (m.success + m.failed) > 0 ? fmtPct((m.success / (m.success + m.failed)) * 100) : '—';
        const tokTxt = m.exact ? `${fmtCompactTokens(m.inTok)} / ${fmtCompactTokens(m.outTok)}` : '—';
        return `<tr><td>${lineText(model)}</td><td class="tabular r">${m.nodes.size}</td><td class="tabular r">${m.requests}</td><td class="tabular r">${rateTxt}</td><td class="tabular r">${tokTxt}</td><td>${statsShareBarHtml(pct)}</td></tr>`;
      }).join('');
    }

    // —— 节点分布 ——
    if (agg.nodeRows.length === 0) {
      nodeBody.innerHTML = '<tr><td colspan="5" class="text-muted">暂无已联系的节点。</td></tr>';
    } else {
      nodeBody.innerHTML = agg.nodeRows.map((r) => `<tr><td>${lineText(r.node.name || r.node.id)}</td><td><span class="row-status"><span class="dot dot--${r.status.dot}" aria-hidden="true"></span><span>${eh(r.status.word)}</span></span></td><td class="tabular r">${r.calls > 0 ? r.calls : '—'}</td><td>${lineText(r.topModel || '未上报')}</td><td class="tabular r">${eh(fmtTime(r.node.usage?.updated_at > r.node.last_seen || !r.node.last_seen ? r.node.usage?.updated_at : r.node.last_seen))}</td></tr>`).join('');
    }

    // 页头注明更新时间（fmtTime 相对时间）。
    const tEl = $('statsUpdatedAt');
    if (tEl) tEl.textContent = agg.date ? `日报 · ${agg.date}` : '暂无日报';
  }
