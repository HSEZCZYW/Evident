import { useEffect, useMemo, useState } from 'react'
import { ChartColumn, RefreshCw } from 'lucide-react'
import { Button, Empty, Head, Select, invoke } from './ui'
import {
  agentBreakdown,
  agentLabel,
  cacheShare,
  filterDaily,
  groupSeries,
  listAgents,
  listModels,
  modelBreakdown,
  rangeBounds,
  sourceStatus,
  sumRows,
  unfilteredTotals,
} from '../desktop/local-usage-view.mjs'
import './local-usage.css'

const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 })
const full = new Intl.NumberFormat('zh-CN')
const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })

function formatTokens(value) {
  const n = Number(value) || 0
  return { compact: compact.format(n), full: full.format(n) }
}

function formatCost(value, known = true) {
  if (!known || typeof value !== 'number' || !Number.isFinite(value)) return '未知'
  return usd.format(value) + ' USD'
}

function formatShare(value) {
  const pct = (Number(value) || 0) * 100
  if (pct > 0 && pct < 0.1) return pct.toFixed(3) + '%'
  return pct.toFixed(1) + '%'
}

function formatTime(value) {
  if (!value) return '未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

function TokenChart({ rows, active, onActive }) {
  const width = 920
  const height = 220
  const pad = { l: 46, r: 12, t: 12, b: 28 }
  const innerW = width - pad.l - pad.r
  const innerH = height - pad.t - pad.b
  const max = Math.max(1, ...rows.map((row) => row.totalTokens || 0))
  const gap = rows.length > 90 ? 1 : 2
  const barW = Math.max(1, innerW / Math.max(rows.length, 1) - gap)
  const ticks = [0, 0.5, 1]
  return (
    <svg className="usage-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="按日 Token 构成，突出缓存读取">
      {ticks.map((tick) => {
        const y = pad.t + innerH * (1 - tick)
        return (
          <g key={tick}>
            <line x1={pad.l} x2={width - pad.r} y1={y} y2={y} stroke="#393b40" />
            <text x={pad.l - 6} y={y + 4} textAnchor="end" fill="#a8adbd" fontSize="10">
              {compact.format(max * tick)}
            </text>
          </g>
        )
      })}
      {rows.map((row, index) => {
        const x = pad.l + (innerW / Math.max(rows.length, 1)) * index
        const parts = [
          ['cacheReadTokens', '#4c8dff'],
          ['inputTokens', '#83c995'],
          ['outputTokens', '#e9b765'],
          ['cacheCreationTokens', '#bd98f4'],
        ]
        let y = pad.t + innerH
        return (
          <g
            key={row.key || row.period}
            onMouseEnter={() => onActive(index)}
            onFocus={() => onActive(index)}
            tabIndex={0}
          >
            {parts.map(([key, color]) => {
              const value = row[key] || 0
              const h = (value / max) * innerH
              y -= h
              return <rect key={key} x={x} y={y} width={barW} height={Math.max(h, 0)} fill={color} opacity={active === index ? 1 : 0.88} />
            })}
          </g>
        )
      })}
      {rows.length > 0 && (
        <>
          <text x={pad.l} y={height - 8} fill="#a8adbd" fontSize="10">
            {rows[0].label || rows[0].period}
          </text>
          <text x={width - pad.r} y={height - 8} textAnchor="end" fill="#a8adbd" fontSize="10">
            {rows[rows.length - 1].label || rows[rows.length - 1].period}
          </text>
        </>
      )}
    </svg>
  )
}

function CostChart({ rows, active, onActive }) {
  const width = 920
  const height = 220
  const pad = { l: 52, r: 12, t: 12, b: 28 }
  const innerW = width - pad.l - pad.r
  const innerH = height - pad.t - pad.b
  const max = Math.max(0.0001, ...rows.map((row) => (row.costKnown === false ? 0 : row.totalCost || 0)))
  const points = rows.map((row, index) => {
    const x = pad.l + (rows.length === 1 ? innerW / 2 : (innerW * index) / (rows.length - 1))
    const y = pad.t + innerH - ((row.costKnown === false ? 0 : row.totalCost || 0) / max) * innerH
    return { x, y, row, index }
  })
  const d = points.map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`).join(' ')
  return (
    <svg className="usage-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="估算费用趋势">
      {[0, 0.5, 1].map((tick) => {
        const y = pad.t + innerH * (1 - tick)
        return (
          <g key={tick}>
            <line x1={pad.l} x2={width - pad.r} y1={y} y2={y} stroke="#393b40" />
            <text x={pad.l - 6} y={y + 4} textAnchor="end" fill="#a8adbd" fontSize="10">
              {usd.format(max * tick)}
            </text>
          </g>
        )
      })}
      {d && <path d={d} fill="none" stroke="#efa56e" strokeWidth="2" />}
      {points.map((point) => (
        <circle
          key={point.row.key || point.row.period}
          cx={point.x}
          cy={point.y}
          r={active === point.index ? 4 : 2.5}
          fill="#efa56e"
          tabIndex={0}
          onMouseEnter={() => onActive(point.index)}
          onFocus={() => onActive(point.index)}
        />
      ))}
      {rows.length > 0 && (
        <>
          <text x={pad.l} y={height - 8} fill="#a8adbd" fontSize="10">
            {rows[0].label || rows[0].period}
          </text>
          <text x={width - pad.r} y={height - 8} textAnchor="end" fill="#a8adbd" fontSize="10">
            {rows[rows.length - 1].label || rows[rows.length - 1].period}
          </text>
        </>
      )}
    </svg>
  )
}

export function LocalUsage() {
  const [payload, setPayload] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [preset, setPreset] = useState('all')
  const [agent, setAgent] = useState('all')
  const [model, setModel] = useState('all')
  const [grain, setGrain] = useState('day')
  const [tokenActive, setTokenActive] = useState(-1)
  const [costActive, setCostActive] = useState(-1)

  async function load(action = 'localUsage') {
    const next = await invoke(action)
    setPayload(next)
    setError('')
    return next
  }

  useEffect(() => {
    load()
      .catch((err) => setError(err.message || String(err)))
      .finally(() => setLoading(false))
  }, [])

  const daily = payload?.report?.daily || []
  const bounds = useMemo(() => rangeBounds(daily, preset), [daily, preset])
  const agents = useMemo(() => listAgents(daily), [daily])
  const models = useMemo(() => listModels(daily, agent), [daily, agent])
  const sources = useMemo(() => sourceStatus(daily), [daily])
  const filtered = useMemo(
    () => filterDaily(daily, { start: bounds.start, end: bounds.end, agent, model }),
    [daily, bounds, agent, model],
  )
  const unfiltered = preset === 'all' && agent === 'all' && model === 'all'
  const totals = unfiltered && payload?.report ? unfilteredTotals(payload.report) : sumRows(filtered)
  const series = useMemo(() => groupSeries(filtered, grain), [filtered, grain])
  const agentRows = useMemo(() => {
    const rows = agentBreakdown(daily, { start: bounds.start, end: bounds.end, model })
    return agent === 'all' ? rows : rows.filter((row) => row.id === agent)
  }, [daily, bounds, model, agent])
  const modelRows = useMemo(
    () => modelBreakdown(daily, { start: bounds.start, end: bounds.end, agent }),
    [daily, bounds, agent],
  )
  const tokenTip = tokenActive >= 0 ? series[tokenActive] : null
  const costTip = costActive >= 0 ? series[costActive] : null

  useEffect(() => {
    if (model !== 'all' && !models.includes(model)) setModel('all')
  }, [model, models])

  async function reload() {
    setLoading(true)
    try {
      await load('localUsage')
    } catch (err) {
      setError(err.message || String(err))
    } finally {
      setLoading(false)
    }
  }

  async function refresh() {
    if (refreshing) return
    setRefreshing(true)
    try {
      const next = await invoke('refreshLocalUsage')
      setPayload(next)
      setError('')
    } catch (err) {
      setError((err.message || String(err)) + '。已保留当前快照。')
    } finally {
      setRefreshing(false)
    }
  }

  if (loading && !payload) {
    return (
      <div className="local-usage">
        <Head title="本机模型用量" subtitle="正在读取离线快照…" />
      </div>
    )
  }

  if (error && !payload) {
    return (
      <div className="local-usage">
        <Head title="本机模型用量" subtitle="订阅 / CLI 历史用量，不是 Evident 账单" />
        <Empty title="无法读取用量快照" detail={error}>
          <Button onClick={reload}>重试</Button>
        </Empty>
      </div>
    )
  }

  if (!payload || payload.status === 'missing' || payload.status === 'error') {
    return (
      <div className="local-usage">
        <Head title="本机模型用量" subtitle="订阅 / CLI 历史用量，不是 Evident 账单">
          <Button icon={RefreshCw} onClick={reload}>
            重新读取
          </Button>
        </Head>
        <Empty
          icon={ChartColumn}
          title={payload?.status === 'error' ? '快照无法解析' : '尚未检测到用量快照'}
          detail={(payload?.warnings || []).join(' ') || payload?.sourcesHint || error}
        />
      </div>
    )
  }

  const token = formatTokens(totals.totalTokens)
  const cache = formatTokens(totals.cacheReadTokens)
  const input = formatTokens(totals.inputTokens)
  const output = formatTokens(totals.outputTokens)

  return (
    <div className="local-usage">
      <Head title="本机模型用量" subtitle="本机 Claude Code、Codex、DeepSeek Harness、Grok CLI 的历史用量">
        <Button onClick={reload} disabled={loading || refreshing}>
          重新读取
        </Button>
        <Button icon={RefreshCw} tone="primary" onClick={refresh} disabled={refreshing}>
          {refreshing ? '正在离线刷新…' : '离线刷新快照'}
        </Button>
      </Head>

      <div className="usage-banner" role="note">
        <ChartColumn size={16} />
        <p>
          这是 ccusage 20.1.4 从本机 CLI / 订阅日志统计的历史用量，金额按 API 标价估算，不是实际账单，也不是 Evident
          自身 API 的逐请求账本。默认只读离线快照，不会联网刷新价格，也不会开启遥测。
        </p>
      </div>

      {error && (
        <div className="usage-banner" role="alert">
          <p>{error}</p>
        </div>
      )}

      <section className="box usage-account">
        <div className="between">
          <h2>Grok Build 账户用量</h2>
          <small>与 grok.com 用量页同一口径 · UTC · 不并入下方本机合计</small>
        </div>
        {payload.accountUsage ? (
          <>
            <div className="usage-kpis">
              <section className="usage-kpi">
                <small>账户总 Token</small>
                <b title={full.format(payload.accountUsage.totalTokens)}>
                  {payload.accountUsage.displayTotal || compact.format(payload.accountUsage.totalTokens)}
                </b>
                <span>{full.format(payload.accountUsage.totalTokens)}</span>
              </section>
              <section className="usage-kpi">
                <small>Included</small>
                <b>
                  {payload.accountUsage.includedTokens == null
                    ? '未知'
                    : payload.accountUsage.displayTotal || compact.format(payload.accountUsage.includedTokens)}
                </b>
                <span>订阅内用量，不是 API 标价估算</span>
              </section>
              <section className="usage-kpi">
                <small>Credit usage</small>
                <b>
                  {payload.accountUsage.creditUsd == null
                    ? '未知'
                    : usd.format(payload.accountUsage.creditUsd) + ' USD'}
                </b>
                <span>网页显示的额外额度消耗</span>
              </section>
              <section className="usage-kpi">
                <small>本周 Included</small>
                <b>
                  {payload.accountUsage.weeklyIncludedPercent == null
                    ? '未知'
                    : payload.accountUsage.weeklyIncludedPercent.toFixed(0) + '%'}
                </b>
                <span>
                  {payload.accountUsage.range?.start || '—'} 至 {payload.accountUsage.range?.end || '—'} ·{' '}
                  {payload.accountUsage.timezone}
                </span>
              </section>
            </div>
            {!!payload.accountUsage.daily?.length && (
              <div className="scroll">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>日期（{payload.accountUsage.timezone}）</th>
                      <th>产品</th>
                      <th className="num">Token</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payload.accountUsage.daily.map((row) => (
                      <tr key={row.period + row.product}>
                        <td>{row.period}</td>
                        <td>{row.product}</td>
                        <td className="num">{full.format(row.totalTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="usage-note">
              {payload.accountUsage.sourceNote ||
                `这是 Grok Build 账户侧用量，日期按 ${payload.accountUsage.timezone} 划分。下方合计仍只含本机 CLI 日志，两边不要相加。`}
            </p>
          </>
        ) : (
          <div className="usage-account-empty">
            <b>尚未导入网页上的 Grok Build 用量</b>
            <p>
              网页显示的是账户 Included Token，例如 92.6M。下方 Grok CLI 只统计本机完成的 CLI 回合，所以会对不上。账户用量不会并进本机合计。
            </p>
          </div>
        )}
      </section>

      <div className="usage-kpis">
        <section className="box usage-kpi">
          <small>总 Token</small>
          <b title={token.full}>{token.compact}</b>
          <span>{token.full}</span>
        </section>
        <section className="box usage-kpi">
          <small>估算标价</small>
          <b>{formatCost(totals.totalCost, totals.costKnown)}</b>
          <span>API 标价估算，非实际扣费</span>
        </section>
        <section className="box usage-kpi">
          <small>缓存读取</small>
          <b title={cache.full}>{cache.compact}</b>
          <span>占总 Token {formatShare(cacheShare(totals))}</span>
        </section>
        <section className="box usage-kpi">
          <small>输入 / 输出</small>
          <b>
            {input.compact} / {output.compact}
          </b>
          <span>
            活跃 {totals.days} 天
            <br />
            {bounds.start || '—'} 至 {bounds.end || '—'}
          </span>
        </section>
      </div>

      <section className="box">
        <div className="between">
          <h2>数据源</h2>
          <small>
            快照 {formatTime(payload.generatedAt)} · {payload.tool}
          </small>
        </div>
        <div className="usage-sources">
          {sources.map((source) => (
            <button
              key={source.id}
              className={'usage-chip' + (source.present ? '' : ' missing') + (agent === source.id ? ' active' : '')}
              onClick={() => source.present && setAgent(agent === source.id ? 'all' : source.id)}
              disabled={!source.present}
              title={source.present ? '筛选该来源' : '未检测到数据源'}
            >
              {source.label}
              {source.present ? '' : ' · 未检测到数据源'}
            </button>
          ))}
        </div>
        {!!payload.warnings?.length && <p className="usage-note">{payload.warnings.join(' ')}</p>}
      </section>

      <section className="box">
        <div className="usage-filters">
          {[
            ['7', '最近 7 天'],
            ['30', '最近 30 天'],
            ['90', '最近 90 天'],
            ['all', '全部'],
          ].map(([id, label]) => (
            <button
              key={id}
              className={'usage-chip' + (preset === id ? ' active' : '')}
              aria-pressed={preset === id}
              onClick={() => setPreset(id)}
            >
              {label}
            </button>
          ))}
          <button
            className={'usage-chip' + (agent === 'all' ? ' active' : '')}
            aria-pressed={agent === 'all'}
            onClick={() => setAgent('all')}
          >
            全部 Agent
          </button>
          {agents.map((id) => (
            <button
              key={id}
              className={'usage-chip' + (agent === id ? ' active' : '')}
              aria-pressed={agent === id}
              onClick={() => setAgent(id)}
            >
              {agentLabel(id)}
            </button>
          ))}
          <Select
            aria-label="筛选模型"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            items={[['all', '全部模型'], ...models.map((name) => [name, name])]}
          />
          {[
            ['day', '按日'],
            ['week', '按周'],
            ['month', '按月'],
          ].map(([id, label]) => (
            <button
              key={id}
              className={'usage-chip' + (grain === id ? ' active' : '')}
              aria-pressed={grain === id}
              onClick={() => setGrain(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {!filtered.length ? (
        <Empty title="当前筛选没有记录" detail="这表示所选范围内没有匹配的聚合记录，不会显示成 0 消耗的假数据。" />
      ) : (
        <>
          <section className="box">
            <div className="between">
              <h2>Token 构成</h2>
              <div className="usage-legend">
                <span>
                  <i className="usage-swatch usage-cache" /> 缓存读取
                </span>
                <span>
                  <i className="usage-swatch usage-input" /> 输入
                </span>
                <span>
                  <i className="usage-swatch usage-output" /> 输出
                </span>
                <span>
                  <i className="usage-swatch usage-create" /> 缓存写入
                </span>
              </div>
            </div>
            <div className="usage-chart-wrap">
              <TokenChart rows={series} active={tokenActive} onActive={setTokenActive} />
              {tokenTip && (
                <div className="usage-tooltip">
                  <b>{tokenTip.label || tokenTip.period}</b>
                  <div>总量 {full.format(tokenTip.totalTokens || 0)}</div>
                  <div>缓存读取 {full.format(tokenTip.cacheReadTokens || 0)}</div>
                  <div>输入 {full.format(tokenTip.inputTokens || 0)}</div>
                  <div>输出 {full.format(tokenTip.outputTokens || 0)}</div>
                </div>
              )}
            </div>
            <p className="usage-note">
              缓存读取通常占总量的大部分。只看总 Token 会掩盖真实输入/输出规模，费用请看下方单独趋势。
            </p>
          </section>

          <section className="box">
            <div className="between">
              <h2>估算费用趋势</h2>
              <small>与 Token 图分开绘制，避免量纲混在同一坐标轴</small>
            </div>
            <div className="usage-chart-wrap">
              <CostChart rows={series} active={costActive} onActive={setCostActive} />
              {costTip && (
                <div className="usage-tooltip">
                  <b>{costTip.label || costTip.period}</b>
                  <div>{formatCost(costTip.totalCost, costTip.costKnown)}</div>
                </div>
              )}
            </div>
          </section>
        </>
      )}

      <div className="usage-tables">
        <section className="box">
          <div className="between">
            <h2>Agent 明细</h2>
          </div>
          <div className="scroll">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th className="num">天数</th>
                  <th className="num">总 Token</th>
                  <th className="num">占比</th>
                  <th className="num">估算 USD</th>
                </tr>
              </thead>
              <tbody>
                {agentRows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.label}</td>
                    <td className="num">{row.days}</td>
                    <td className="num" title={full.format(row.totalTokens)}>
                      {compact.format(row.totalTokens)}
                    </td>
                    <td className="num">{formatShare(row.share)}</td>
                    <td className="num">{formatCost(row.totalCost, row.costKnown)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section className="box">
          <div className="between">
            <h2>模型明细</h2>
          </div>
          <div className="scroll">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>Agent</th>
                  <th className="num">缓存读取</th>
                  <th className="num">总 Token</th>
                  <th className="num">估算 USD</th>
                </tr>
              </thead>
              <tbody>
                {modelRows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.model}</td>
                    <td>{row.agentLabel}</td>
                    <td className="num">{compact.format(row.cacheReadTokens)}</td>
                    <td className="num">{compact.format(row.totalTokens)}</td>
                    <td className="num">{formatCost(row.totalCost, row.costKnown)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  )
}
