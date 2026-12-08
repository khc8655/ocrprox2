// Full 概览的用量统计，数据来自 /api/admin/usage。
(function () {
  const svgNs = 'http://www.w3.org/2000/svg';

  function formatTokens(n) {
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return Number(n || 0).toLocaleString();
  }

  function formatRate(n, total) {
    return total ? `${(100 * n / total).toFixed(1)}%` : '—';
  }

  function svgElement(tag, attrs) {
    const el = document.createElementNS(svgNs, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    return el;
  }

  function renderUsageTrend(box, series) {
    const peak = Math.max(0, ...series.map((p) => (p.input_tokens || 0) + (p.output_tokens || 0)));
    if (!peak) {
      box.innerHTML = '<p class="overview-empty">当前周期暂无 Token 用量</p>';
      return;
    }
    box.innerHTML = `<div class="overview-chart-meta">
      <span class="tabular">峰值 ${formatTokens(peak)} Token</span>
      <div class="chart-legend">
        <span class="legend-item"><i class="legend-swatch legend-swatch--in"></i>输入</span>
        <span class="legend-item"><i class="legend-swatch legend-swatch--out"></i>输出</span>
      </div>
    </div>`;
    const bars = document.createElement('div');
    bars.className = 'overview-bars';
    const labelEvery = Math.ceil(series.length / 6);
    series.forEach((point, index) => {
      const input = point.input_tokens || 0;
      const output = point.output_tokens || 0;
      const description = `${point.label} · ${point.requests || 0} 次请求 · 输入 ${formatTokens(input)} · 输出 ${formatTokens(output)} Token`;
      const inHeight = 100 * input / peak;
      const outHeight = 100 * output / peak;
      const bar = document.createElement('div');
      bar.className = 'overview-bar';
      bar.title = description;
      const svg = svgElement('svg', { viewBox: '0 0 20 100', preserveAspectRatio: 'none', role: 'img', 'aria-label': description });
      if (output) svg.appendChild(svgElement('rect', { x: 0, y: 100 - inHeight - outHeight, width: 20, height: inHeight + outHeight, rx: 2, class: 'chart-rect--out' }));
      if (input) svg.appendChild(svgElement('rect', { x: 0, y: 100 - inHeight, width: 20, height: inHeight, rx: output ? 0 : 2, class: 'chart-rect--in' }));
      bar.appendChild(svg);
      const label = document.createElement('span');
      label.className = 'overview-bar-label tabular';
      if ((index % labelEvery === 0 && index < series.length - labelEvery / 2) || index === series.length - 1) {
        label.textContent = String(point.label || '').replace(/^\d{4}-/, '');
      }
      bar.appendChild(label);
      bars.appendChild(bar);
    });
    box.appendChild(bars);
  }

  function renderUsageCalendar(box, heatmap) {
    const end = new Date(`${heatmap?.to}T00:00:00Z`);
    if (Number.isNaN(end.getTime())) {
      box.innerHTML = '<p class="overview-empty">暂无请求日历</p>';
      return;
    }
    const weeks = 12;
    const dayMs = 86400000;
    const weekday = (end.getUTCDay() + 6) % 7;
    const start = end.getTime() - (weekday + (weeks - 1) * 7) * dayMs;
    const counts = new Map((heatmap.days || []).map(({ date, calls }) => [date, Number(calls) || 0]));
    const days = Array.from({ length: weeks * 7 }, (_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10));
    const peak = Math.max(1, ...days.map((day) => counts.get(day) || 0));
    box.innerHTML = `<div class="overview-chart-meta"><span>近 12 周 · 每日请求</span></div>
      <div class="overview-calendar" role="group" aria-label="每日请求。用方向键查看日期">
        <div class="overview-week overview-weekdays" aria-hidden="true"><span></span><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span><span>日</span></div>
      </div>
      <div class="overview-chart-meta overview-calendar-foot">
        <span class="tabular overview-calendar-detail"></span>
        <span class="overview-calendar-legend" aria-label="颜色越深，请求越多">少 <i class="overview-day" aria-hidden="true"></i><i class="overview-day heat-1" aria-hidden="true"></i><i class="overview-day heat-2" aria-hidden="true"></i><i class="overview-day heat-3" aria-hidden="true"></i><i class="overview-day heat-4" aria-hidden="true"></i> 多</span>
      </div>`;
    const grid = box.querySelector('.overview-calendar');
    const detail = box.querySelector('.overview-calendar-detail');
    const cells = [];
    let lastMonth;
    for (let w = 0; w < weeks; w++) {
      const column = document.createElement('div');
      column.className = 'overview-week';
      const label = document.createElement('span');
      const labelDay = w === 0 ? days[0] : days[w * 7 + 6];
      const month = (labelDay > heatmap.to ? heatmap.to : labelDay).slice(0, 7);
      if (w !== 1 && month !== lastMonth) {
        label.textContent = `${Number(month.slice(5))}月`;
        lastMonth = month;
      }
      column.appendChild(label);
      for (const day of days.slice(w * 7, (w + 1) * 7)) {
        if (day > heatmap.to) break;
        const calls = counts.get(day) || 0;
        const cell = document.createElement('button');
        const level = calls ? Math.ceil(Math.sqrt(calls / peak) * 4) : 0;
        const description = `${day} · ${calls.toLocaleString()} 次请求`;
        cell.type = 'button';
        cell.className = `overview-day heat-${level}`;
        cell.title = description;
        cell.setAttribute('aria-label', description);
        cell.tabIndex = -1;
        const index = cells.push(cell) - 1;
        cell.addEventListener('pointerenter', () => { detail.textContent = description; });
        cell.addEventListener('focus', () => {
          grid.querySelector('[tabindex="0"]')?.setAttribute('tabindex', '-1');
          cell.tabIndex = 0;
          detail.textContent = description;
        });
        cell.addEventListener('keydown', (event) => {
          const delta = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[event.key];
          if (!delta) return;
          event.preventDefault();
          cells[index + delta]?.focus();
        });
        column.appendChild(cell);
      }
      grid.appendChild(column);
    }
    const today = cells.at(-1);
    today.tabIndex = 0;
    today.classList.add('overview-day--today');
    detail.textContent = today.title;
  }

  window.USAGE = { formatTokens, formatRate, renderUsageTrend, renderUsageCalendar };
})();
