const byId = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('en-US');
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function compact(value) {
  if (value == null) return '—';
  if (value >= 1e9) return `${decimal.format(value / 1e9)}B`;
  if (value >= 1e6) return `${decimal.format(value / 1e6)}M`;
  if (value >= 1e3) return `${decimal.format(value / 1e3)}K`;
  return number.format(value);
}

function tokens(value) {
  return value == null ? '—' : `${number.format(value)} tok`;
}

function percent(value) {
  return value == null ? '—' : `${decimal.format(value * 100)}%`;
}

function contextPercent(context) {
  return context?.estimated && context.ratio != null ? `≈${percent(context.ratio)}` : percent(context?.ratio);
}

function time(value, short = false) {
  if (value == null) return '—';
  if (value < 60_000) return `${decimal.format(value / 1000)}${short ? 's' : ' 秒'}`;
  const seconds = Math.floor(value / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  if (short) return hours ? `${hours}h ${minutes}m` : `${minutes}m ${seconds % 60}s`;
  return `${hours ? `${hours} 小时 ` : ''}${minutes} 分 ${seconds % 60} 秒`;
}

function stripContent(stats) {
  return [compact(stats.tokens?.total), percent(stats.tokens?.cacheHit),
    time(stats.wallMs, true), contextPercent(stats.context)];
}

function showStrip(stats) {
  const values = stripContent(stats);
  ['tokens', 'cache', 'time', 'context'].forEach((id, index) => { byId(id).textContent = values[index]; });
}

function detailContent(index, stats) {
  const t = stats.tokens;
  if (index === 0) return ['累计 Token', tokens(t?.total), [
    ['总输入', tokens(t?.input)], ['总输出', tokens(t?.output)],
    ['推理输出', tokens(t?.reasoning)],
  ]];
  if (index === 1) return ['缓存', percent(t?.cacheHit), [
    ['缓存读取', tokens(t?.cached)], ['未缓存输入', tokens(t?.uncached)],
    ['总输入', tokens(t?.input)], ['缓存命中率', percent(t?.cacheHit)],
  ]];
  if (index === 3) {
    const context = stats.context;
    const estimated = context?.estimated && context.used != null;
    return ['上下文', contextPercent(context), [
      [estimated ? '已用（压缩后估算）' : '已用', `${estimated ? '≈' : ''}${tokens(context?.used)}`],
      ['窗口上限', tokens(context?.window)],
      ['输入', tokens(context?.input)],
      ['输出', tokens(context?.output)],
    ]];
  }
  return ['会话耗时', `${stats.rounds} 轮 · ${stats.steps} 步`, [
    ['已结束轮次', time(stats.wallMs)], ['工具用时', time(stats.toolMs)],
    ['非工具耗时（估算）', time(stats.nonToolMs)], ['每轮首 Token 平均', time(stats.ttftMs)],
    ['输出速率（估算）', stats.tps == null ? '—' : `${decimal.format(stats.tps)} tok/s`],
  ]];
}

function showDetail({ index, stats }) {
  const [title, meta, rows] = detailContent(index, stats);
  byId('detail-title').textContent = title;
  byId('detail-meta').textContent = meta;
  byId('rows').replaceChildren(...rows.map(([label, value]) => {
    const item = document.createElement('div');
    const term = document.createElement('dt');
    const definition = document.createElement('dd');
    term.textContent = label;
    definition.textContent = value;
    item.append(term, definition);
    return item;
  }));
}

if (typeof document === 'undefined') {
  module.exports = { stripContent, detailContent };
} else if (new URLSearchParams(location.search).get('view') === 'strip') {
  byId('strip').hidden = false;
  for (const element of document.querySelectorAll('[data-metric]')) {
    element.addEventListener('pointerenter', () => window.overlayMeter.hover(Number(element.dataset.metric)));
  }
  byId('strip').addEventListener('pointerleave', () => window.overlayMeter.hover(null));
  window.overlayMeter.onStats(showStrip);
} else {
  byId('detail').hidden = false;
  window.overlayMeter.onDetail(showDetail);
}
