// Engine adapter for the vendored OpenMausBot runtime.
//
// Production: reuses Evident's existing local model gateway through
// desktop/dsh-chat.cjs (same configured provider/key path as before).
// Tests/offline development: set EVIDENT_OPENMAUS_ENGINE=mock to use a
// deterministic local mock with no network, no secrets and no model calls.

import dshChat from './dsh-chat.cjs'

function numberEnv(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function createMockEngine(options = {}) {
  const delayMs = options.delayMs ?? numberEnv(process.env.EVIDENT_OPENMAUS_MOCK_DELAY_MS, 0)
  const fail = options.fail ?? process.env.EVIDENT_OPENMAUS_MOCK_FAIL === '1'
  const replyTemplate = options.reply ?? process.env.EVIDENT_OPENMAUS_MOCK_REPLY ?? ''
  return async function mockEngine({ text, signal, assignment } = {}) {
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          return
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener?.('abort', onAbort)
          resolve()
        }, delayMs)
        const onAbort = () => {
          clearTimeout(timer)
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
      })
    }
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (fail) throw new Error('synthetic mock failure')
    const source = String(text ?? '')
    if (replyTemplate) return replyTemplate.replaceAll('{text}', source)
    return {
      text: '[mock] ' + source,
      evidence: { summary: 'local mock turn', toolCalls: 0, okToolCalls: 0 },
      assignmentId: assignment?.id,
    }
  }
}

export function createGatewayEngine({ userData, studio, fetchImpl, settings } = {}) {
  return async function gatewayEngine({ text } = {}) {
    if (!userData) throw new Error('未配置本地执行环境')
    const result = await dshChat.ask({
      userData,
      message: String(text ?? ''),
      context: '',
      studio,
      fetchImpl,
      settings,
    })
    return { text: result.answer || '', evidence: { summary: 'local gateway turn', toolCalls: 0, okToolCalls: 0 } }
  }
}

export function createEngine(options = {}) {
  const mode = options.mode ?? process.env.EVIDENT_OPENMAUS_ENGINE
  if (mode === 'mock') return createMockEngine(options)
  return createGatewayEngine(options)
}
