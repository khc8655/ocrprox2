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

  // 节点上报的异常 Key：被拒绝、额度用尽，或当天一次都没成功。Key 恢复或更换后自动消失。
  function hubKeyFailures() {
    const out = [];
    for (const node of state.nodes || []) {
      if (node.enabled === false) continue;
      for (const [provider, labels] of Object.entries(node.key_failures || {})) {
        for (const [label, failure] of Object.entries(labels)) {
          const key = state.config?.providers?.[provider]?.api_keys?.find((k) => k && (k.label || k.id) === label);
          if (!key || key.enabled === false) continue;
          out.push({ ...failure, provider, label, node: node.name || node.id,
            fault: failure.reason === 'auth_invalid' || failure.reason === 'quota_exhausted' });
        }
      }
    }
    return out.sort((a, b) => b.fault - a.fault || (b.at || 0) - (a.at || 0));
  }

  function keyFailureText(failure) {
    const reason = failure.reason ? reasonLabel(failure.reason) : '请求失败';
    return failure.status ? `${reason}（${failure.status}）` : reason;
  }

  function keyFailureTime(failure) {
    if (!failure.at) return failure.date || '';
    return new Date(failure.at * 1000).toLocaleString([], {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    });
  }

  // 概览里选中的节点；空值时取请求最多的那台。
  let hubNodeID = '';

  function computeHubStats() {
    const date = hubReportDay();
    const totals = { success: 0, failed: 0, requests: 0, input: 0, output: 0, reports: 0 };
    const nodes = [];
    for (const node of state.nodes) {
      if (node.enabled === false) continue;
      const usage = date && node.usage?.date === date ? node.usage : null;
      nodes.push({ node, usage });
      if (!usage) continue;
      totals.reports++;
      totals.requests += Number(usage.requests) || 0;
      totals.success += Number(usage.successes) || 0;
      totals.failed += Number(usage.failed) || 0;
      totals.input += Number(usage.in_tokens) || 0;
      totals.output += Number(usage.out_tokens) || 0;
    }
    nodes.sort((a, b) => Boolean(b.usage) - Boolean(a.usage) ||
      (Number(b.usage?.requests) || 0) - (Number(a.usage?.requests) || 0));
    const keys = Object.values(state.config?.providers || {}).filter((provider) => provider && provider.enabled !== false)
      .reduce((sum, provider) => sum + (provider.api_keys || []).filter((key) => key && key.enabled !== false).length, 0);
    return { date, totals, nodes, keys, failures: hubKeyFailures() };
  }

  // 一台节点用过的对外模型，按请求数排名。
  function rankModels(usage) {
    return Object.entries(usage?.model_stats || {})
      .map(([name, stat]) => ({ name, calls: Number(stat?.calls) || 0, success: Number(stat?.successes) || 0,
        failed: Number(stat?.failed) || 0, tokens: (Number(stat?.in_tokens) || 0) + (Number(stat?.out_tokens) || 0) }))
      .filter((model) => model.calls > 0)
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  }

  // 占比条用 SVG 属性定宽，页面不写内联样式。
  function shareBar(value, max) {
    const width = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
    return `<svg class="share-bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
      <rect class="share-bar-track" width="100" height="6" rx="3"></rect><rect class="share-bar-fill" width="${width}" height="6" rx="3"></rect></svg>`;
  }

  function successRate(success, total) {
    return total > 0 ? `${Math.floor((success / total) * 1000) / 10}%` : '—';
  }

  function nodeCardHtml({ node, usage }, selected, failures) {
    const bad = failures.filter((failure) => failure.node === (node.name || node.id)).length;
    const models = rankModels(usage);
    const max = models[0]?.calls || 0;
    const body = !usage ? `<span class="node-card-empty">未上报${node.usage?.date ? `，最后一次 ${eh(node.usage.date)}` : ''}</span>`
      : !models.length ? '<span class="node-card-empty">当天没有请求</span>'
        : models.slice(0, 3).map((model) => `<span class="node-card-model">${lineText(model.name)}${shareBar(model.calls, max)}<span class="tabular">${model.calls.toLocaleString()}</span></span>`).join('') +
          (models.length > 3 ? `<span class="node-card-more">另有 ${models.length - 3} 个模型</span>` : '');
    return `<button class="node-card" type="button" data-node="${eh(node.id)}" aria-pressed="${selected}">
      <span class="node-card-head"><span class="dot dot--${!usage ? 'warn' : 'ok'}" aria-hidden="true"></span><strong>${lineText(node.name || node.id)}</strong>
        ${bad ? `<span class="pill pill--red">${bad} 把 Key 异常</span>` : ''}</span>
      <span class="node-card-total"><span class="tabular">${usage ? (Number(usage.requests) || 0).toLocaleString() : '—'}</span> 次请求</span>
      <span class="node-card-models">${body}</span>
    </button>`;
  }

  function nodeDetailHtml({ node, usage }) {
    const models = rankModels(usage);
    const max = models[0]?.calls || 0;
    const sources = usage?.sources || [];
    const sourceMax = sources[0]?.calls || 0;
    const requests = Number(usage?.requests) || 0;
    const metric = (label, value) => `<div><span class="kpi-label">${label}</span><strong class="kpi-value">${value}</strong></div>`;
    const info = [
      ['版本', node.last_binary_version || '—'],
      ['角色', node.role === 'full' ? 'Full' : 'Lite'],
      ['日报', usage ? `${usage.date} · ${fmtTime(usage.updated_at)}收到` : '未上报'],
      ['配置访问', node.last_config_at ? `${fmtTime(node.last_config_at)} · ${Number(node.sync_count) || 0} 次` : '暂无记录'],
      ['访问地址', node.usage?.access_url || '—'],
    ];
    return `<div class="node-detail-head"><h2>${lineText(node.name || node.id)}</h2>
        <dl class="node-info">${info.map(([label, value]) => `<div><dt>${label}</dt><dd>${lineText(value)}</dd></div>`).join('')}</dl></div>
      <div class="node-metrics">
        ${metric('请求', usage ? requests.toLocaleString() : '—')}
        ${metric('成功率', usage ? successRate(Number(usage.successes) || 0, requests) : '—')}
        ${metric('输入 Token', usage ? fmtCompactTokens(usage.in_tokens) : '—')}
        ${metric('输出 Token', usage ? fmtCompactTokens(usage.out_tokens) : '—')}
      </div>
      <div class="node-columns">
        <section><h3>模型排名</h3>${models.length ? `<table class="rank-table"><thead><tr><th>#</th><th>模型</th><th></th><th>请求</th><th>成功率</th><th>Token</th></tr></thead>
          <tbody>${models.map((model, i) => `<tr><td>${i + 1}</td><td>${lineText(model.name)}</td><td>${shareBar(model.calls, max)}</td>
            <td>${model.calls.toLocaleString()}</td><td class="${model.failed > model.calls * 0.05 ? 'overview-fail' : ''}">${successRate(model.success, model.calls)}</td><td>${fmtCompactTokens(model.tokens)}</td></tr>`).join('')}</tbody></table>`
          : '<p class="node-card-empty">没有模型数据</p>'}</section>
        <section><h3>常用上游（前三）</h3>${sources.length ? sources.map((source) => `<div class="source-row">
            <span>${lineText(`${providerNameOf(source.provider)} · ${source.model}`)}</span>
            <span class="tabular">${Number(source.calls).toLocaleString()}${source.failed ? ` <em>失败 ${Number(source.failed)}</em>` : ''}</span>
            ${shareBar(source.calls, sourceMax)}</div>`).join('') : '<p class="node-card-empty">节点版本较旧或当天没有请求</p>'}</section>
      </div>`;
  }

  function renderStatsView() {
    const kpiGrid = $('statsKpiGrid');
    const nodeBody = $('statsNodeDistBody');
    const detail = $('statsNodeDetail');
    const keyBody = $('statsKeyFailureBody');
    if (!kpiGrid || !nodeBody || !detail || !keyBody) return;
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
      kpiGrid.textContent = nodeBody.textContent = detail.textContent = keyBody.textContent = '';
      setStatus(failed.length ? `${failed.join('、')}加载失败，请重试` : '正在加载概览…');
      return;
    }
    const { totals, date, nodes, keys, failures } = computeHubStats();
    const silent = nodes.filter((row) => !row.usage).map((row) => row.node.name || row.node.id);
    const kpis = [
      { label: '请求', value: date ? totals.requests.toLocaleString() : '—',
        sub: date ? `成功率 ${successRate(totals.success, totals.requests)} · 失败 ${totals.failed}` : '暂无日报' },
      { label: 'Token', value: date ? fmtCompactTokens(totals.input + totals.output) : '—',
        sub: `输入 ${fmtCompactTokens(totals.input)} · 输出 ${fmtCompactTokens(totals.output)}` },
      { label: '上报节点', value: `${totals.reports} / ${nodes.length}`, sub: silent.length ? `未上报：${silent.join('、')}` : nodes.length ? '全部已上报' : '还没有节点' },
      { label: '异常 Key', value: failures.length, sub: `下发 ${keys} 把`, bad: failures.length > 0 },
    ];
    kpiGrid.innerHTML = kpis.map((k) => `<div class="kpi-card"><span class="kpi-label">${eh(k.label)}</span><span class="kpi-value${k.bad ? ' overview-fail' : ''}">${eh(String(k.value))}</span><span class="kpi-sub" title="${eh(k.sub)}">${lineText(k.sub)}</span></div>`).join('');

    const selected = nodes.find((row) => row.node.id === hubNodeID) || nodes[0];
    nodeBody.innerHTML = nodes.map((row) => nodeCardHtml(row, row === selected, failures)).join('')
      || '<p class="node-card-empty">暂无启用的节点。</p>';
    detail.hidden = !selected;
    detail.innerHTML = selected ? nodeDetailHtml(selected) : '';
    nodeBody.onclick = (event) => {
      const card = event.target.closest('button[data-node]');
      if (!card) return;
      hubNodeID = card.dataset.node;
      renderStatsView();
      nodeBody.querySelector(`button[data-node="${CSS.escape(hubNodeID)}"]`)?.focus();
    };

    keyBody.innerHTML = failures.length ? failures.map((failure) => `<button class="key-fault" type="button" data-provider="${eh(failure.provider)}">
      <span class="dot dot--${failure.fault ? 'err' : 'warn'}" aria-hidden="true"></span>
      <span class="key-fault-name">${lineText(`${providerNameOf(failure.provider)} · ${failure.label}`)}</span>
      <span class="key-fault-reason">${lineText(keyFailureText(failure))}</span>
      <span class="key-fault-meta">${lineText(`${failure.node} · 失败 ${Number(failure.failed) || 0} 次 · ${keyFailureTime(failure)}`)}</span>
      <span class="key-fault-go" aria-hidden="true">›</span></button>`).join('')
      : `<p class="key-fault key-fault--none">下发的 ${keys} 把 Key 没有异常上报。</p>`;
    keyBody.onclick = (event) => {
      const row = event.target.closest('button[data-provider]');
      if (row) openProviderFromStats(row.dataset.provider);
    };
    setStatus(failed.length ? `${failed.join('、')}刷新失败，显示上次数据` : loading ? '正在刷新，显示上次数据' : date ? `${date} 的数据 · 节点每天上报前一天` : '暂无日报');
  }
