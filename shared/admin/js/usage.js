// Full 概览的用量统计，数据来自 /api/admin/usage。
(function () {
  const byId = (id) => document.getElementById(id);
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

  function renderUsageChart(series) {
    const box = byId('usageChartBox');
    if (!series.some((p) => p.requests || p.input_tokens || p.output_tokens)) {
      box.classList.add('overview-chart--empty');
      box.innerHTML = '<p class="text-muted text-sm">当前周期暂无用量</p>';
      return;
    }
    box.classList.remove('overview-chart--empty');
    box.innerHTML = `<div class="overview-chart-head">
      <h2>用量</h2>
      <div class="chart-legend">
        <span class="legend-item"><i class="legend-swatch legend-swatch--in"></i>输入</span>
        <span class="legend-item"><i class="legend-swatch legend-swatch--out"></i>输出</span>
      </div>
    </div>`;
    const peak = Math.max(1, ...series.map((p) => (p.input_tokens || 0) + (p.output_tokens || 0)));
    const peakLabel = document.createElement('div');
    peakLabel.className = 'overview-chart-peak tabular';
    peakLabel.textContent = formatTokens(peak);
    box.appendChild(peakLabel);

    const bars = document.createElement('div');
    bars.className = 'overview-bars';
    const labelEvery = Math.ceil(series.length / 7);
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
      if (series.length <= 7 || (index + 1) % labelEvery === 0 || index === series.length - 1) {
        label.textContent = String(point.label || '').replace(/^\d{4}-/, '');
      }
      bar.appendChild(label);
      bars.appendChild(bar);
    });
    box.appendChild(bars);
  }

  window.USAGE = { formatTokens, formatRate, renderUsageChart };
})();
