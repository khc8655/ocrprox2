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
  let latestOverviewUsage;
  let overviewLoadID = 0;
  let overviewErrors = [];
  let overviewErrorLimit = errorPageSize;
  let overviewErrorsLimited = false;
  let overviewClearedThrough = 0;
  let overviewRankScope = 'models';
  let overviewChartView = 'calendar';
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

  function cacheMetric(read, prompt, rate) {
    if (!(prompt > 0)) return { label: '—', title: '上游未提供可计算的缓存读取数据' };
    const percent = 100 * (rate ?? read / prompt);
    const label = percent > 0 && percent < 0.01 ? '<0.01%'
      : percent < 100 && percent > 99.99 ? '>99.99%'
      : `${percent.toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
    return { label, title: `缓存读取 ${(Number(read) || 0).toLocaleString()} / 输入 ${Number(prompt).toLocaleString()} Token` };
  }

  function renderOverviewUsage(usage) {
    const totals = usage.totals || {};
    const requests = totals.requests || 0;
    const input = totals.input_tokens || 0;
    const output = totals.output_tokens || 0;
    const failures = totals.failed || 0;
    const { formatRate, formatTokens } = window.USAGE;
    $('statRequests').textContent = requests.toLocaleString();
    $('statRequestsSub').textContent = `成功率 ${formatRate(totals.success || 0, requests)}`;
    $('statTokens').textContent = formatTokens(input + output);
    $('statTokensSub').textContent = `输入 ${formatTokens(input)} · 输出 ${formatTokens(output)}`;
    const cache = cacheMetric(totals.cache_counted_read_tokens, totals.cache_prompt_tokens, totals.cache_hit_rate);
    $('statCacheHit').textContent = cache.label;
    $('statCacheHit').title = cache.title;
    $('statCacheHitSub').textContent = totals.cache_prompt_tokens ? `缓存读取 ${formatTokens(totals.cache_counted_read_tokens)}` : '暂无缓存计数';
    $('statFailures').textContent = failures.toLocaleString();

    const retried = totals.retried_requests || 0;
    const failuresAfterRetry = overviewErrors.filter((r) => r.tries > 1 || r.retried_ms > 0).length;
    const retryLabel = overviewErrors.length === failures && failuresAfterRetry <= retried
      ? `重试后成功 ${(retried - failuresAfterRetry).toLocaleString()}`
      : `重试请求 ${retried.toLocaleString()}`;
    $('statFailuresSub').textContent = `${formatRate(failures, requests)} · ${retryLabel}`;
    for (const id of ['statRequestsSub', 'statTokensSub', 'statCacheHitSub', 'statFailuresSub']) {
      $(id).title = $(id).textContent;
    }

    renderOverviewChart(usage);
    renderOverviewRanks(usage);
  }

  function renderOverviewChart(usage) {
    const box = $('usageChartBox');
    if (overviewChartView === 'trend') window.USAGE.renderUsageTrend(box, usage.series || []);
    else window.USAGE.renderUsageCalendar(box, usage.heatmap);
  }

  function renderOverviewRanks(usage) {
    const byProvider = overviewRankScope === 'providers';
    const rank = $('usageModelRanks');
    const entries = Object.entries(usage[overviewRankScope] || {}).map(([id, row]) => ({
      label: byProvider ? providerNameOf(id) : id,
      speed: Number(row.tps) || 0,
      requests: Number(row.requests) || 0,
      tokens: (Number(row.in_tokens) || 0) + (Number(row.out_tokens) || 0),
    }));
    entries.sort((a, b) => b.speed - a.speed || b.tokens - a.tokens || b.requests - a.requests || a.label.localeCompare(b.label));
    if (!entries.length) {
      rank.innerHTML = '<p class="overview-empty">当前周期暂无用量记录</p>';
      return;
    }
    const table = ce('table');
    table.className = 'data-table overview-ranks';
    table.innerHTML = `<thead><tr><th scope="col">${byProvider ? '供应商' : '模型'}</th>
      <th scope="col" class="r" aria-sort="descending" title="按有可靠计时的流式输出速度排序">速度 <span aria-hidden="true">↓</span></th>
      <th scope="col" class="r">请求</th><th scope="col" class="r">Token</th></tr></thead>
      <tbody>${entries.slice(0, 6).map(({ label, speed, requests, tokens }) => `<tr>
        <td>${lineText(label)}</td><td class="r tabular">${eh(formatOutputSpeed(speed))}</td>
        <td class="r tabular" title="${requests.toLocaleString()}">${window.USAGE.formatTokens(requests)}</td>
        <td class="r tabular" title="${tokens.toLocaleString()}">${window.USAGE.formatTokens(tokens)}</td></tr>`).join('')}</tbody>`;
    rank.replaceChildren(table);
  }

  function wireOverviewViews() {
    for (const [id, activate] of [
      ['usageRankSeg', (value) => {
        overviewRankScope = value;
        if (latestOverviewUsage) renderOverviewRanks(latestOverviewUsage);
      }],
      ['usageChartSeg', (value) => {
        overviewChartView = value;
        if (latestOverviewUsage) renderOverviewChart(latestOverviewUsage);
      }],
    ]) {
      const buttons = $(id)?.querySelectorAll('button') || [];
      for (const button of buttons) clk(button, () => {
        for (const option of buttons) {
          option.classList.toggle('on', option === button);
          option.setAttribute('aria-pressed', String(option === button));
        }
        activate(button.dataset.value);
      });
    }
  }

  function refreshOverviewProviderNames() {
    if (latestOverviewUsage) renderOverviewRanks(latestOverviewUsage);
    if (overviewErrors.length) renderRecentRequests();
  }

  function wasRejectedLocally(rec) {
    return !rec.provider && !rec.try_failed?.length &&
      ['no_candidate', 'config_unavailable', 'protocol_mismatch', 'model_not_found'].includes(rec.reason);
  }

  function errorTarget(rec) {
    return [rec.provider && providerNameOf(rec.provider), rec.key_id].filter(Boolean).join(' / ') ||
      (wasRejectedLocally(rec) ? '未发往上游' : '—');
  }

  function errorReason(rec) {
    return reasonLabel(rec.reason) || rec.err_type || '—';
  }

  function requestErrorDetail(rec) {
    const attempts = Array.isArray(rec.try_failed) ? rec.try_failed : [];
    const final = attempts.at(-1) || rec;
    const attemptHtml = (attempt, index) => `<li class="reqlog-try">
      <div class="reqlog-try-line">
        <strong>${index + 1}.</strong><span>${lineText([errorTarget(attempt), attempt.model].filter(Boolean).join(' · '))}</span>
        <span class="overview-fail tabular">${eh(String(attempt.status || '无响应'))}</span>
        <span>${eh(errorReason(attempt))}</span>
        ${attempt.ms ? `<span class="text-muted tabular">${Number(attempt.ms)}ms</span>` : ''}
      </div>
      ${attempt.err ? `<div class="reqlog-err">${eh(scrubUiText(attempt.err))}</div>` : ''}
    </li>`;
    return `<div class="text-sm" title="${eh(new Date(rec.t * 1000).toLocaleString())}">${eh(rec.req || '—')} · ${eh(fmtTime(rec.t))} · ${eh(errorReason(final))}</div>
      ${attempts.length
        ? `<ol class="overview-attempts">${attempts.map(attemptHtml).join('')}</ol>`
        : `<p class="text-muted text-sm">${wasRejectedLocally(rec) ? '网关在发往上游前拒绝了请求' : '没有上游尝试明细'}</p>${final.err ? `<div class="reqlog-err">${eh(scrubUiText(final.err))}</div>` : ''}`}`;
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

  function formatOutputSpeed(value) {
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed <= 0) return '—';
    if (speed < 0.1) return '<0.1 tok/s';
    return `${speed.toLocaleString(undefined, { maximumFractionDigits: speed < 10 ? 1 : 0 })} tok/s`;
  }

  function trafficTokenCell(value) {
    const tokens = Number(value) || 0;
    return `<td class="r tabular" title="${tokens.toLocaleString()}">${window.USAGE.formatTokens(tokens)}</td>`;
  }

  function trafficSource(rec, failed) {
    const last = rec.try_failed?.at(-1);
    if (wasRejectedLocally(rec)) {
      const detail = [errorReason(rec), rec.err && scrubUiText(rec.err)].filter(Boolean).join(' · ');
      return `<span class="clip-text text-muted" title="${eh(detail)}">未发往上游</span>`;
    }
    if (failed && (last?.provider || rec.provider)) {
      const source = [last?.model || rec.served, providerNameOf(last?.provider || rec.provider)].filter(Boolean);
      return lineText(['尝试', ...source].join(' · '));
    }
    const label = [rec.served, rec.provider && providerNameOf(rec.provider)].filter(Boolean).join(' · ');
    return lineText(label || (failed ? '来源未记录' : '—'));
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
    table.innerHTML = '<thead><tr><th>时间</th><th class="cell-flex">请求模型</th><th class="cell-flex">实际模型 / 供应商</th><th class="r">输入 Token</th><th class="r">输出 Token</th><th class="r" title="缓存读取 Token 占完整输入的比例">缓存命中率</th><th class="r">首字耗时</th><th class="r">总耗时</th><th class="r overview-speed" title="仅显示有可靠输出计时的流式请求">输出速度</th><th>状态</th></tr></thead>';
    const body = table.createTBody();
    for (const rec of records.slice().reverse()) {
      const row = body.insertRow();
      const date = new Date(Number(rec.t) * 1000);
      const status = Number(rec.status) || 0;
      const failed = isFailedRequest(rec);
      const statusWord = status ? String(status) : '无响应';
      const failures = rec.try_failed?.length || 0;
      const withDetail = failed || failures > 0;
      const statusHtml = dotWord(failed ? 'err' : 'ok', statusWord);
      const statusDetail = failed ? `${statusWord} · ${errorReason(rec.try_failed?.at(-1) || rec)}`
        : (failures ? `${statusWord} · 重试 ${failures} 次` : statusWord);
      const cache = cacheMetric(Number(rec.cache_read) || 0, rec.cache_prompt_tokens);
      row.innerHTML = `<td class="tabular text-muted" title="${eh(date.toLocaleString())}">${eh(date.toLocaleTimeString([], { hour12: false }))}</td>
        <td>${lineText(rec.req || '—')}</td>
        <td>${trafficSource(rec, failed)}</td>
        ${trafficTokenCell(rec.in)}
        ${trafficTokenCell(rec.out)}
        <td class="r tabular" title="${eh(cache.title)}">${eh(cache.label)}</td>
        <td class="r tabular">${rec.stream && rec.ttft_ms > 0 ? requestDuration(rec.ttft_ms) : '—'}</td>
        <td class="r tabular">${requestDuration(rec.ms)}</td>
        <td class="r tabular">${lineText(formatOutputSpeed(rec.output_tps))}</td>
        <td>${withDetail ? `<button type="button" class="overview-error-button" title="${eh(statusDetail)}" aria-label="查看 ${eh(rec.req || '请求')} 的失败尝试">${statusHtml}</button>` : statusHtml}</td>`;
      const button = row.querySelector('button');
      clk(button, () => showRequestError([rec], button));
    }
    wrap.appendChild(table);
    container.replaceChildren(wrap);
  }

  let recentTrafficPending = false;
  window.addEventListener('llmproxy:session-change', () => {
    recentTrafficPending = false;
    const container = $('recentTrafficList');
    container?.replaceChildren();
    container?.removeAttribute('aria-busy');
    const button = $('btnRefreshRecentTraffic');
    if (button) button.disabled = false;
  });

  async function loadRecentTraffic() {
    const button = $('btnRefreshRecentTraffic');
    const container = $('recentTrafficList');
    if (recentTrafficPending || !window.HOST.getToken()) return;
    const revision = window.HOST.sessionRevision;
    recentTrafficPending = true;
    button.disabled = true;
    container.setAttribute('aria-busy', 'true');
    if (!container.firstChild) {
      container.appendChild(listRow({ title: '正在加载最近请求…', cls: 'text-muted' }));
    }
    try {
      const res = await window.HOST.getRecentRequests(50, false, true);
      if (revision !== window.HOST.sessionRevision) return;
      if (!res?.ok) throw new Error('recent requests unavailable');
      renderRecentTraffic(res.requests || []);
    } catch (_) {
      if (revision !== window.HOST.sessionRevision) return;
      container.replaceChildren(listRow({ title: '最近请求加载失败，请刷新重试', cls: 'text-muted' }));
    } finally {
      if (revision === window.HOST.sessionRevision) {
        recentTrafficPending = false;
        button.disabled = false;
        container.removeAttribute('aria-busy');
      }
    }
  }

  async function loadActivityData({ refreshRecent = true } = {}) {
    if (!window.HOST.getToken()) return;
    const revision = window.HOST.sessionRevision;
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
    if (revision !== window.HOST.sessionRevision) { box.removeAttribute('aria-busy'); return; }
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
    latestOverviewUsage = usage.value?.ok ? usage.value : null;
    if (latestOverviewUsage) {
      renderOverviewUsage(latestOverviewUsage);
    } else {
      for (const id of ['statRequests', 'statRequestsSub', 'statTokens', 'statTokensSub', 'statCacheHit', 'statCacheHitSub', 'statFailures', 'statFailuresSub']) {
        $(id).textContent = '—';
        $(id).removeAttribute('title');
      }
      $('usageChartBox').innerHTML = '<p class="overview-empty">用量加载失败</p>';
      $('usageModelRanks').innerHTML = '<p class="overview-empty">性能排行加载失败</p>';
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
  function hubReportDay() {
    return state.nodes.reduce((day, n) => n.enabled !== false && n.usage?.date > day ? n.usage.date : day, '');
  }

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

  function computeHubStats() {
    const cfg = state.config || {};
    const providers = Object.values(cfg.providers || {});
    const date = hubReportDay();
    const totals = { calls: 0, success: 0, failed: 0, input: 0, output: 0, syncs: 0, hits: 0, reports: 0 };
    const modelUsage = new Map();
    const nodeRows = [];

    for (const node of state.nodes) {
      totals.syncs += Number(node.sync_count) || 0;
      totals.hits += Number(node.hit_304_count) || 0;
      if (node.enabled === false) continue;
      const usage = node.usage?.date === date || !date ? node.usage : null;
      const row = { node, calls: null, top: '', max: 0 };
      nodeRows.push(row);
      if (!usage) continue;
      if (usage.date) totals.reports++;
      totals.input += Number(usage.in_tokens) || 0;
      totals.output += Number(usage.out_tokens) || 0;
      let callsFromModels = 0;
      for (const [name, model] of Object.entries(usage.model_stats || usage.models || {})) {
        const calls = Number(model?.calls ?? model?.requests ?? model) || 0;
        if (calls <= 0) continue;
        callsFromModels += calls;
        const agg = modelUsage.get(name) || { nodes: 0, requests: 0, success: 0, failed: 0, inTok: 0, outTok: 0, exact: false };
        agg.nodes++;
        agg.requests += calls;
        if (model && typeof model === 'object') {
          agg.success += Number(model.successes ?? model.success) || 0;
          agg.failed += Number(model.failed) || 0;
          agg.inTok += Number(model.in_tokens ?? model.input_tokens) || 0;
          agg.outTok += Number(model.out_tokens ?? model.output_tokens) || 0;
          agg.exact = true;
        }
        modelUsage.set(name, agg);
        if (calls > row.max) {
          row.max = calls;
          row.top = name;
        }
      }
      row.calls = Number(usage.date ? usage.requests : usage.requests || callsFromModels) || 0;
      totals.calls += row.calls;
      totals.success += Number(usage.successes) || 0;
      totals.failed += Number(usage.failed) || 0;
    }
    return {
      date, totals,
      models: [...modelUsage.entries()].sort((a, b) => b[1].requests - a[1].requests),
      nodeRows: nodeRows.sort((a, b) => (b.calls ?? -1) - (a.calls ?? -1)),
      providers: providers.length,
      keys: providers.reduce((sum, p) => sum + (p?.api_keys || []).length, 0),
      configured: Object.keys(cfg.agent_models || {}).length,
    };
  }

  function renderStatsView() {
    const kpiGrid = $('statsKpiGrid');
    const modelBody = $('statsModelUsageBody');
    const nodeBody = $('statsNodeDistBody');
    if (!kpiGrid || !modelBody || !nodeBody) return;
    const revision = window.HOST.sessionRevision;
    const sources = [['配置', state.hubConfigLoad], ['节点日报', state.hubReportsLoad]];
    const missing = sources.some(([, source]) => source?.revision !== revision || !source?.hasData);
    const failed = sources.filter(([, source]) => source?.revision === revision && source.status === 'error').map(([label]) => label);
    if (!failed.includes('节点日报') && state.hubNodesLoad?.revision === revision && state.hubNodesLoad.status === 'error') failed.push('节点');
    const loading = sources.some(([, source]) => source?.status === 'loading');
    const status = $('statsUpdatedAt');
    status.setAttribute('role', 'status');
    const setStatus = text => { if (status.textContent !== text) status.textContent = text; };
    const button = $('btnStatsRefresh');
    $('hubOverviewBox').hidden = missing;
    button.textContent = failed.length ? '重试' : '刷新';
    if (missing) {
      kpiGrid.textContent = modelBody.textContent = nodeBody.textContent = $('statsTokensTotal').textContent = '';
      setStatus(failed.length ? `${failed.join('、')}加载失败，请重试` : '正在加载概览…');
      return;
    }
    const agg = computeHubStats();
    const { totals, date } = agg;
    const kpis = [
      { label: '日报覆盖', value: `${totals.reports} / ${agg.nodeRows.length}`,
        sub: `${agg.nodeRows.length - totals.reports} 台未报本期` },
      { label: date ? '日报调用' : '历史调用', value: date || totals.calls ? totals.calls : '—',
        sub: date ? `成功 ${totals.success} · 失败 ${totals.failed}${totals.calls ? ` · ${fmtPct(totals.success / totals.calls * 100)}` : ''}` : '暂无日报' },
      { label: '下发规模', value: agg.providers, sub: `${agg.keys} 把 Key · ${agg.configured} 个模型` },
      { label: '配置访问', value: totals.syncs, sub: `304 命中 ${totals.hits} 次` },
    ];
    $('statsTokensTotal').textContent = date ? `总 Token（输入 / 输出） ${fmtCompactTokens(totals.input)} / ${fmtCompactTokens(totals.output)}` : '';
    kpiGrid.innerHTML = kpis.map((k) => `<div class="kpi-card"><span class="kpi-label">${eh(k.label)}</span><span class="kpi-value">${k.value}</span><span class="kpi-sub">${eh(k.sub)}</span></div>`).join('');

    // —— 模型使用分布 ——
    if (agg.models.length === 0) {
      modelBody.innerHTML = '<tr><td colspan="6" class="text-muted">本期暂无模型使用数据。</td></tr>';
    } else {
      modelBody.innerHTML = agg.models.map(([model, m]) => {
        const pct = totals.calls > 0 ? (m.requests / totals.calls) * 100 : 0;
        const rateTxt = m.exact && (m.success + m.failed) > 0 ? fmtPct((m.success / (m.success + m.failed)) * 100) : '—';
        const tokTxt = m.exact ? `${fmtCompactTokens(m.inTok)} / ${fmtCompactTokens(m.outTok)}` : '—';
        return `<tr><td>${lineText(model)}</td><td class="tabular r">${m.nodes}</td><td class="tabular r">${m.requests}</td><td class="tabular r">${rateTxt}</td><td class="tabular r">${tokTxt}</td><td>${statsShareBarHtml(pct)}</td></tr>`;
      }).join('');
    }

    nodeBody.innerHTML = agg.nodeRows.map(({ node, calls, top }) => `<tr><td>${lineText(node.name || node.id)}</td><td>${eh(node.usage?.date || '—')}</td><td class="tabular r">${calls ?? '—'}</td><td>${lineText(top || '—')}</td><td class="tabular r">${eh(fmtTime(node.usage?.date ? node.usage.updated_at : '') || '—')}</td></tr>`).join('')
      || '<tr><td colspan="5" class="text-muted">暂无启用的节点。</td></tr>';
    setStatus(failed.length ? `${failed.join('、')}刷新失败，显示上次数据` : loading ? '正在刷新，显示上次数据' : date ? `最新日报 · ${date}` : '暂无日报');
  }
