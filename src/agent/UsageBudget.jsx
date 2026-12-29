import { useEffect, useState } from 'react'
import { Button, Field, invoke } from '../ui'

const SCOPES = [
  ['project', '项目周期'],
  ['task', '任务周期'],
  ['request', '单次请求'],
]
const PERIODS = [
  ['cycle', '整个周期'],
  ['day', '按天'],
  ['month', '按月'],
]
const BILLING_LABELS = {
  api: 'API 付费',
  subscription: '订阅',
  local: '本地',
  unknown: '未知计费',
}

function callBudget(op, projectId, taskId, data = {}) {
  const payload = { op, id: projectId, projectId, taskId, ...data }
  if (typeof window !== 'undefined' && typeof window.evident?.usageBudget === 'function') {
    return window.evident.usageBudget(payload)
  }
  return invoke('usageBudget', payload)
}

function money(value, currency) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '未知'
  return Number(value).toFixed(6) + (currency ? ' ' + currency : '')
}

function micros(value, currency) {
  if (value === null || value === undefined) return '未知'
  return money(Number(value) / 1_000_000, currency)
}

function emptyLimit(projectId) {
  return {
    scope: 'project',
    scopeId: projectId || '',
    period: 'cycle',
    currency: 'USD',
    amount: '',
    strict: true,
    maxRequests: '',
    maxSteps: '',
    maxRetries: '',
  }
}

function emptyPrice() {
  return {
    provider: 'deepseek',
    model: 'deepseek-flash',
    currency: 'USD',
    inputPerMillion: '',
    outputPerMillion: '',
    cacheReadPerMillion: '',
    cacheWritePerMillion: '',
    version: 'v1',
  }
}

export function UsageBudget({ projectId = '', taskId = '' }) {
  const [data, setData] = useState(null)
  const [limit, setLimit] = useState(() => emptyLimit(projectId))
  const [price, setPrice] = useState(emptyPrice)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function refresh() {
    setBusy(true)
    try {
      const next = await callBudget('state', projectId, taskId)
      setData(next)
      setError('')
    } catch (e) {
      setError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    let alive = true
    setLimit((prev) => ({ ...prev, scopeId: prev.scope === 'project' ? projectId : prev.scopeId }))
    setData(null)
    setError('')
    setNotice('')
    callBudget('state', projectId, taskId)
      .then((next) => {
        if (alive) setData(next)
      })
      .catch((e) => {
        if (alive) setError(e?.message || String(e))
      })
    return () => {
      alive = false
    }
  }, [projectId, taskId])

  async function submitLimit(e) {
    e.preventDefault()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await callBudget('saveLimit', projectId, taskId, {
        ...limit,
        amount: limit.amount === '' ? null : limit.amount,
        maxRequests: limit.maxRequests === '' ? null : limit.maxRequests,
        maxSteps: limit.maxSteps === '' ? null : limit.maxSteps,
        maxRetries: limit.maxRetries === '' ? null : limit.maxRetries,
      })
      if (result?.state) setData(result.state)
      setNotice('限额已保存')
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setBusy(false)
    }
  }

  async function removeLimit(row) {
    if (typeof window !== 'undefined' && !window.confirm('删除这条预算限额？')) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await callBudget('removeLimit', projectId, taskId, {
        scope: row.scope,
        scopeId: row.scopeId,
        period: row.period,
      })
      if (result?.state) setData(result.state)
      setNotice('限额已删除')
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setBusy(false)
    }
  }

  async function submitPrice(e) {
    e.preventDefault()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await callBudget('savePrice', projectId, taskId, {
        provider: price.provider,
        model: price.model,
        currency: price.currency,
        inputPerMillion: price.inputPerMillion === '' ? null : price.inputPerMillion,
        outputPerMillion: price.outputPerMillion === '' ? null : price.outputPerMillion,
        cacheReadPerMillion: price.cacheReadPerMillion === '' ? null : price.cacheReadPerMillion,
        cacheWritePerMillion: price.cacheWritePerMillion === '' ? null : price.cacheWritePerMillion,
        version: price.version,
      })
      if (result?.state) setData(result.state)
      setNotice('价格已保存（仅影响后续请求，历史记录保留原价格版本）')
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setBusy(false)
    }
  }

  async function removePrice(row) {
    if (typeof window !== 'undefined' && !window.confirm('删除这个模型价格？')) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await callBudget('removePrice', projectId, taskId, { provider: row.provider, model: row.model })
      if (result?.state) setData(result.state)
      setNotice('价格已删除')
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setBusy(false)
    }
  }

  const summary = data?.summary
  const limits = data?.limits || []
  const prices = data?.prices || []
  const records = data?.records || []

  return (
    <section className="usage-budget" aria-label="用量与预算">
      <div className="usage-budget-head">
        <b>用量与预算</b>
        <Button type="button" onClick={refresh} disabled={busy}>
          刷新
        </Button>
      </div>
      <p className="usage-budget-hint">
        预算不足时会保留检查点，可选择本地继续、缩小范围或等待；不会自动购买、重置额度或切换付费服务。严格预算下价格或费用上界未知会暂停请求。
      </p>
      {error && <div className="error usage-budget-error">{error}</div>}
      {notice && <div className="usage-budget-notice">{notice}</div>}
      {!data && !error && <p className="usage-budget-hint">正在读取用量…</p>}
      {summary && (
        <div className="usage-budget-block">
          <h4>用量汇总</h4>
          <div className="usage-budget-cards">
            <div className="usage-budget-card">
              <span>API 费用</span>
              <b>{micros(summary.api.knownCostMicros, summary.api.currency)}</b>
              <small>
                请求 {summary.api.requests} 笔
                {summary.api.estimatedCostMicros ? ' · 估算 ' + micros(summary.api.estimatedCostMicros, summary.api.currency) : ''}
                {summary.api.unknownCostRequests ? ' · 未知费用 ' + summary.api.unknownCostRequests + ' 笔' : ''}
                {summary.api.reservedRequests ? ' · 在途 ' + summary.api.reservedRequests : ''}
              </small>
              <small>
                token 输入 {summary.api.promptTokens} / 输出 {summary.api.completionTokens} / 缓存读 {summary.api.cacheReadTokens} / 缓存写 {summary.api.cacheWriteTokens}
              </small>
              <small>预留占用 {micros(summary.heldMicros, summary.api.currency)}</small>
            </div>
            <div className="usage-budget-card">
              <span>订阅额度</span>
              <b>{summary.subscription.requests} 笔</b>
              <small>token {summary.subscription.totalTokens}，不折算为剩余付费额度</small>
            </div>
            <div className="usage-budget-card">
              <span>本地模型</span>
              <b>{summary.local.requests} 笔</b>
              <small>token {summary.local.totalTokens}</small>
            </div>
            <div className="usage-budget-card">
              <span>GPU 时间</span>
              <b>{summary.gpu.seconds} 秒</b>
              <small>{summary.gpu.count} 次 · 费用 {summary.gpu.count ? micros(summary.gpu.costMicros, summary.gpu.currency) : '—'}</small>
            </div>
          </div>
          {summary.unknown.requests > 0 && (
            <p className="usage-budget-hint">未知计费：{summary.unknown.requests} 笔，token {summary.unknown.totalTokens}；未知费用不按零处理。</p>
          )}
          {Object.keys(summary.byStage || {}).length > 0 && (
            <div className="usage-budget-stages">
              {Object.entries(summary.byStage).map(([name, stage]) => (
                <span key={name || 'none'}>
                  {name || '未标记'}：{stage.requests} 笔 · API 费用 {micros(stage.api.costMicros, stage.api.currency)}
                  {stage.api.unknownCostRequests ? ' · 未知 ' + stage.api.unknownCostRequests + ' 笔' : ''}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="usage-budget-block">
        <h4>限额设置</h4>
        {limits.length === 0 && <p className="usage-budget-hint">尚未设置预算限额。</p>}
        {limits.map((row) => (
          <div key={row.scope + ':' + row.scopeId + ':' + row.period} className="usage-budget-item">
            <div>
              <b>{(SCOPES.find(([id]) => id === row.scope)?.[1] || row.scope)} · {row.scopeId || '全局'} · {row.period}</b>
              <small>
                {row.status
                  ? '已用 ' + micros(row.status.usedMicros, row.currency) +
                    (row.amountMicros === null ? ' · 金额不限' : ' / ' + micros(row.amountMicros, row.currency)) +
                    (row.status.remainingMicros === null ? '' : ' · 剩余 ' + micros(row.status.remainingMicros, row.currency))
                  : '金额 ' + (row.amountMicros === null ? '不限' : micros(row.amountMicros, row.currency))}
                {(row.status?.requestCount ?? 0) > 0 || row.maxRequests !== null ? ' · 请求 ' + (row.status?.requestCount ?? 0) + '/' + (row.maxRequests ?? '不限') : ''}
                {row.maxSteps !== null ? ' · 步数 ' + (row.status?.stepCount ?? 0) + '/' + row.maxSteps : ''}
                {row.maxRetries !== null ? ' · 重试 ' + (row.status?.retryCount ?? 0) + '/' + row.maxRetries : ''}
                {' · '}{row.strict ? '严格' : '非严格'}
                {row.status?.exhausted ? ' · 已用尽' : ''}
              </small>
            </div>
            <button type="button" className="usage-budget-remove" disabled={busy} onClick={() => removeLimit(row)}>
              删除
            </button>
          </div>
        ))}
        <form className="usage-budget-form" onSubmit={submitLimit}>
          <div className="usage-budget-grid">
            <Field label="范围">
              <select
                value={limit.scope}
                onChange={(e) => {
                  const scope = e.target.value
                  setLimit((prev) => ({
                    ...prev,
                    scope,
                    scopeId: scope === 'project' ? projectId : scope === 'task' ? taskId || prev.scopeId : prev.scopeId,
                  }))
                }}
              >
                {SCOPES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            <Field label="范围 ID" hint={limit.scope === 'project' ? '默认当前项目' : '任务或请求编号'}>
              <input
                value={limit.scopeId}
                onChange={(e) => setLimit((prev) => ({ ...prev, scopeId: e.target.value }))}
                placeholder={limit.scope === 'project' ? projectId : limit.scope === 'task' ? taskId : '请求编号'}
              />
            </Field>
            <Field label="周期">
              <select value={limit.period} onChange={(e) => setLimit((prev) => ({ ...prev, period: e.target.value }))}>
                {PERIODS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            <Field label="币种">
              <input value={limit.currency} onChange={(e) => setLimit((prev) => ({ ...prev, currency: e.target.value }))} />
            </Field>
            <Field label="金额上限" hint="留空表示不限制金额，仅按次数/步数约束">
              <input
                type="number"
                step="any"
                min="0"
                value={limit.amount}
                onChange={(e) => setLimit((prev) => ({ ...prev, amount: e.target.value }))}
              />
            </Field>
            <Field label="请求数上限">
              <input
                type="number"
                step="1"
                min="0"
                value={limit.maxRequests}
                onChange={(e) => setLimit((prev) => ({ ...prev, maxRequests: e.target.value }))}
              />
            </Field>
            <Field label="最大步数">
              <input
                type="number"
                step="1"
                min="0"
                value={limit.maxSteps}
                onChange={(e) => setLimit((prev) => ({ ...prev, maxSteps: e.target.value }))}
              />
            </Field>
            <Field label="重试上限">
              <input
                type="number"
                step="1"
                min="0"
                value={limit.maxRetries}
                onChange={(e) => setLimit((prev) => ({ ...prev, maxRetries: e.target.value }))}
              />
            </Field>
          </div>
          <label className="usage-budget-check">
            <input
              type="checkbox"
              checked={limit.strict}
              onChange={(e) => setLimit((prev) => ({ ...prev, strict: e.target.checked }))}
            />
            严格金额上限（价格或费用上界未知时暂停）
          </label>
          <Button type="submit" disabled={busy}>保存限额</Button>
        </form>
      </div>

      <div className="usage-budget-block">
        <h4>模型价格（每百万 token）</h4>
        {prices.length === 0 && <p className="usage-budget-hint">尚未配置模型价格；未知价格不按零处理。</p>}
        {prices.map((row) => (
          <div key={row.provider + ':' + row.model} className="usage-budget-item">
            <div>
              <b>{row.provider} / {row.model}</b>
              <small>
                {row.currency} · 输入 {row.inputPerMillion} · 输出 {row.outputPerMillion} · 缓存读 {row.cacheReadPerMillion ?? '未配置'} · 缓存写 {row.cacheWritePerMillion ?? '未配置'} · 版本 {row.version}
              </small>
            </div>
            <div className="usage-budget-item-actions">
              <button
                type="button"
                className="usage-budget-remove"
                disabled={busy}
                onClick={() => setPrice({
                  provider: row.provider,
                  model: row.model,
                  currency: row.currency,
                  inputPerMillion: String(row.inputPerMillion),
                  outputPerMillion: String(row.outputPerMillion),
                  cacheReadPerMillion: row.cacheReadPerMillion === null ? '' : String(row.cacheReadPerMillion),
                  cacheWritePerMillion: row.cacheWritePerMillion === null ? '' : String(row.cacheWritePerMillion),
                  version: row.version,
                })}
              >
                编辑
              </button>
              <button type="button" className="usage-budget-remove" disabled={busy} onClick={() => removePrice(row)}>
                删除
              </button>
            </div>
          </div>
        ))}
        <form className="usage-budget-form" onSubmit={submitPrice}>
          <div className="usage-budget-grid">
            <Field label="提供方">
              <input value={price.provider} onChange={(e) => setPrice((prev) => ({ ...prev, provider: e.target.value }))} />
            </Field>
            <Field label="模型">
              <input value={price.model} onChange={(e) => setPrice((prev) => ({ ...prev, model: e.target.value }))} />
            </Field>
            <Field label="币种">
              <input value={price.currency} onChange={(e) => setPrice((prev) => ({ ...prev, currency: e.target.value }))} />
            </Field>
            <Field label="输入价 / 百万">
              <input
                type="number"
                step="any"
                min="0"
                value={price.inputPerMillion}
                onChange={(e) => setPrice((prev) => ({ ...prev, inputPerMillion: e.target.value }))}
              />
            </Field>
            <Field label="输出价 / 百万">
              <input
                type="number"
                step="any"
                min="0"
                value={price.outputPerMillion}
                onChange={(e) => setPrice((prev) => ({ ...prev, outputPerMillion: e.target.value }))}
              />
            </Field>
            <Field label="缓存读 / 百万">
              <input
                type="number"
                step="any"
                min="0"
                value={price.cacheReadPerMillion}
                onChange={(e) => setPrice((prev) => ({ ...prev, cacheReadPerMillion: e.target.value }))}
              />
            </Field>
            <Field label="缓存写 / 百万">
              <input
                type="number"
                step="any"
                min="0"
                value={price.cacheWritePerMillion}
                onChange={(e) => setPrice((prev) => ({ ...prev, cacheWritePerMillion: e.target.value }))}
              />
            </Field>
            <Field label="价格版本">
              <input value={price.version} onChange={(e) => setPrice((prev) => ({ ...prev, version: e.target.value }))} />
            </Field>
          </div>
          <Button type="submit" disabled={busy}>保存价格</Button>
        </form>
      </div>

      <div className="usage-budget-block">
        <h4>最近请求记录</h4>
        {records.length === 0 && <p className="usage-budget-hint">还没有用量记录。</p>}
        {records.length > 0 && (
          <div className="usage-budget-records">
            {records.map((row) => (
              <div key={row.id} className="usage-budget-record">
                <span>{String(row.started || '').replace('T', ' ').slice(0, 19)}</span>
                <span>{row.stage || '未标记'}</span>
                <span>{row.provider || '—'}/{row.reportedModel || row.model || '—'}</span>
                <span>{BILLING_LABELS[row.billing] || row.billing}</span>
                <span>{row.totalTokens === null ? 'token 未知' : row.totalTokens + ' tokens'}</span>
                <span>
                  {row.cost === null ? (row.status === 'reserved' ? '在途' : '费用未知') : '费用 ' + money(row.cost, row.currency)}
                  {row.costStatus === 'estimated' ? '（估算）' : ''}
                </span>
                <span>{row.status}{row.errorCode ? ' · ' + row.errorCode : ''}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

export default UsageBudget
