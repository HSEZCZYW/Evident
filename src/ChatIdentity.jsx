import { date } from './ui'

const providers = {
  deepseek: 'DeepSeek', openai: 'OpenAI 兼容', custom: '兼容 API', ollama: 'Ollama',
  mock: '本地模拟', dsh: 'DeepSeek · DSH', codex: 'Codex', grok: 'Grok Build',
}
const modes = { ask: 'Ask', plan: 'Plan', agent: 'Agent', review: '复核' }
const efforts = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', default: '服务默认', disabled: '关闭' }
const origins = { cli: 'CLI', desktop: '桌面端' }

export function profileText(meta, fallback) {
  const provider = meta?.label || providers[meta?.provider] || meta?.provider || fallback || '助手'
  const model = meta?.reportedModel || meta?.model
  const effort = meta?.reportedEffort || meta?.effort
  return {
    provider,
    model: model || (meta?.provider ? '型号未回传' : '型号未记录'),
    effort: efforts[effort] || effort || '未记录',
    mode: modes[meta?.mode] || '',
    origin: origins[meta?.origin] || '',
  }
}

export function ChatIdentity({ meta, fallback, user = false, time, prefix }) {
  const info = profileText(meta, fallback)
  const stamp = time || meta?.finished
  const changed = meta?.reportedModel && meta.model && meta.reportedModel !== meta.model
  const changedEffort = meta?.reportedEffort && meta.effort && meta.effort !== 'default' && meta.reportedEffort !== meta.effort
  return (
    <div className="chat-identity">
      {prefix && <span>{prefix}</span>}
      {user ? <strong>{meta?.origin === 'cli' ? '指令输入' : '你'}</strong> : (
        <>
          <strong>{info.provider}</strong>
          <b>{info.model}</b>
          {changed && <span>请求 {meta.model}</span>}
          <span className="chat-effort">推理 · {info.effort}</span>
          {changedEffort && <span>设置 {efforts[meta.effort] || meta.effort}</span>}
          {info.mode && <span>{info.mode}</span>}
        </>
      )}
      {info.origin && <span>{info.origin}</span>}
      {stamp && <time dateTime={stamp} title={new Date(stamp).toLocaleString('zh-CN')}>{date(stamp)}</time>}
    </div>
  )
}
