const byId = (id) => document.getElementById(id);
const set = (id, value) => { byId(id).textContent = value; };
const thread = byId('thread');
const tabs = [...document.querySelectorAll('[role="tab"]')];
const number = new Intl.NumberFormat('en-US');
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
let selected = new URLSearchParams(location.search).get('thread') ?? '';
let compact = false;
let revision = 0;
let catalogKey = '';
let timer;
let pending = false;

function exact(value, unit = '') {
  return value == null ? '—' : `${number.format(value)}${unit}`;
}

function short(value) {
  if (value == null) return '—';
  if (value >= 1e9) return `${decimal.format(value / 1e9)}B`;
  if (value >= 1e6) return `${decimal.format(value / 1e6)}M`;
  if (value >= 1e3) return `${decimal.format(value / 1e3)}K`;
  return number.format(value);
}

function percent(value) {
  if (value == null) return '—';
  if (value > 0 && value < 0.001) return '<0.1%';
  return `${decimal.format(value * 100)}%`;
}

function duration(value) {
  if (value == null) return '—';
  if (value === 0) return '0 秒';
  if (value < 1000) return `${number.format(Math.round(value))} 毫秒`;
  if (value < 60_000) return `${decimal.format(value / 1000)} 秒`;
  const seconds = Math.floor(value / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${hours ? `${hours} 小时 ` : ''}${minutes} 分 ${seconds % 60} 秒`;
}

function summaryOption(row) {
  return [row.title, row.project].filter(Boolean).join(' · ');
}

function renderCatalog(rows, current) {
  const key = JSON.stringify([rows.map(({ id, title, project, archived }) => [id, title, project, archived]), selected]);
  if (key !== catalogKey) {
    const children = [new Option(rows[0] ? `跟随最近 · ${summaryOption(rows[0])}` : '跟随最近会话', '')];
    for (const [archived, label] of [[false, '最近会话'], [true, '已归档']]) {
      const choices = rows.filter((row) => row.archived === archived);
      if (!choices.length) continue;
      const group = document.createElement('optgroup');
      group.label = label;
      group.append(...choices.map((row) => new Option(summaryOption(row), row.id)));
      children.push(group);
    }
    if (selected && !rows.some((row) => row.id === selected)) {
      children.push(new Option(`会话 ${selected.slice(-8)}`, selected));
    }
    thread.replaceChildren(...children);
    thread.value = selected;
    catalogKey = key;
  }
  thread.title = current ? summaryOption(current) : '';
}

function render(result) {
  const stats = result.stats;
  const row = result.threads.find((entry) => entry.id === result.selected);
  renderCatalog(result.threads, row);
  const model = stats?.model || row?.model;
  set('model', model || '');
  byId('model').hidden = !model;
  byId('model').title = model || '';
  byId('feed').dataset.live = Boolean(stats);
  byId('feed').title = stats?.updatedAt ? `最近日志 ${clock.format(stats.updatedAt)}` : '';
  set('feed-label', stats ? (row?.archived ? '本地归档' : '本地更新') : result.unavailable ? '日志不可读' : selected ? '会话不可用' : '暂无会话');

  const tokens = stats?.tokens;
  const context = stats?.context;
  const rate = stats?.tps == null ? '—' : `≈${decimal.format(stats.tps)} tok/s`;
  set('activity-main', stats ? `${exact(stats.rounds)} 轮 · ${exact(stats.steps)} 步` : '—');
  set('activity-extra', stats?.tps != null ? rate : stats ? '输出速率待统计' : '等待轮次');
  set('tokens-main', tokens ? `${short(tokens.total)} tok` : '—');
  set('tokens-extra', tokens?.cacheHit != null ? `缓存命中 ${percent(tokens.cacheHit)}` : '缓存命中待统计');
  set('context-main', percent(context?.ratio));
  set('context-extra', context?.window ? `${context.estimated ? '≈' : ''}${short(context.used)} / ${short(context.window)}` : '等待窗口记录');

  set('round-status', stats ? `${exact(stats.completedRounds)} / ${exact(stats.rounds)} 轮已结束` : '—');
  set('wall', duration(stats?.wallMs));
  set('tools', duration(stats?.toolMs));
  set('non-tool', duration(stats?.nonToolMs));
  set('ttft', duration(stats?.ttftMs));
  set('tps', rate);
  set('ttft-samples', exact(stats?.ttftSamples, ' 轮'));

  set('token-total', exact(tokens?.total, ' tok'));
  set('input', exact(tokens?.input));
  set('output', exact(tokens?.output));
  set('cached', exact(tokens?.cached));
  set('reasoning', exact(tokens?.reasoning));
  set('uncached', exact(tokens?.uncached));
  set('cache-rate', percent(tokens?.cacheHit));

  set('context-basis', context?.estimated ? '压缩后估算' : '最近记录');
  byId('context-bar').value = Math.min(1, context?.ratio ?? 0);
  set('context-used', context?.estimated ? `≈${exact(context.used)}` : exact(context?.used));
  set('context-window', exact(context?.window));
  set('context-input', exact(context?.input));
  set('context-output', exact(context?.output));

  byId('tab-activity').title = [
    `已结束轮次耗时  ${duration(stats?.wallMs)}`,
    `已记录工具用时  ${duration(stats?.toolMs)}`,
    `每轮首 Token 平均  ${duration(stats?.ttftMs)}`,
    `输出速率估算  ${rate}`,
  ].join('\n');
  byId('tab-tokens').title = [
    `累计 Token  ${exact(tokens?.total)}`,
    `未缓存输入  ${exact(tokens?.uncached)}`,
    `缓存读取  ${exact(tokens?.cached)}`,
    `总输出  ${exact(tokens?.output)}`,
  ].join('\n');
  byId('tab-context').title = `已用 ${exact(context?.used)} / 上限 ${exact(context?.window)}${context?.estimated ? '（压缩后估算）' : ''}`;
}

async function refresh() {
  clearTimeout(timer);
  if (pending) return;
  pending = true;
  const currentRevision = revision;
  try {
    const result = await window.meter.snapshot(selected);
    if (currentRevision === revision) render(result);
  } catch {
    if (currentRevision === revision) {
      byId('feed').dataset.live = false;
      set('feed-label', '读取失败，正在重试');
    }
  } finally {
    pending = false;
    timer = setTimeout(refresh, currentRevision !== revision ? 0 : document.hidden ? 6000 : 1500);
  }
}

async function setCompact(state) {
  compact = state;
  byId('details').hidden = state;
  const toggle = byId('compact');
  toggle.setAttribute('aria-expanded', String(!state));
  toggle.textContent = state ? '展开' : '收起';
  await window.meter.compact(state);
}

function choose(tab) {
  for (const button of tabs) {
    const active = button === tab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    byId(button.getAttribute('aria-controls')).hidden = !active;
  }
  if (compact) void setCompact(false);
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => choose(tab));
  tab.addEventListener('keydown', (event) => {
    const destinations = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    if (!Object.hasOwn(destinations, event.key)) return;
    event.preventDefault();
    const next = tabs[destinations[event.key]];
    choose(next);
    next.focus();
  });
}

thread.addEventListener('change', () => {
  selected = thread.value;
  revision += 1;
  set('feed-label', '载入中');
  void refresh();
});
byId('pin').addEventListener('click', async () => {
  const enabled = await window.meter.togglePin();
  byId('pin').setAttribute('aria-pressed', String(enabled));
  byId('pin').title = enabled ? '取消置顶' : '窗口置顶';
});
byId('compact').addEventListener('click', () => void setCompact(!compact));
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
void refresh();
