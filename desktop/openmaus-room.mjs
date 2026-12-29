// Evident 1.1 chat room backend on the vendored OpenMausBot runtime.
//
// Every chat turn is an OpenMausBot Assignment in the upstream RuntimeStore:
// enqueue() records it, tick() dispatches it to the TurnRunner, runner.run()
// executes one turn via the configured engine, and the runtime settles the
// assignment (return / failure / cancellation). History is read back from the
// same store, so it survives process restarts.

import path from 'node:path'
import { Runtime, openRuntimeStore, TERMINAL } from '../vendor/openmaus/dist/runtime.mjs'

export const OPENMAUS_UPSTREAM = Object.freeze({
  name: 'OpenMausBot',
  version: '0.1.223',
  sha: '1aa6f5fc2855e8fad4aafe66b96208a261b2a83d',
  license: 'Apache-2.0',
  vendorDir: 'vendor/openmaus',
})

const STORE_FILENAME = 'openmaus-room.sqlite'
const ASSIGNEE_BOT = 'evident-assistant'
const MAX_QUESTION = 12000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function openMausStorePath(dbPath) {
  if (!dbPath) throw new Error('缺少数据库路径')
  return path.join(path.dirname(path.resolve(dbPath)), STORE_FILENAME)
}

function normalizeResult(value) {
  if (typeof value === 'string') return { kind: 'completed', text: value }
  if (!value || typeof value !== 'object') return { kind: 'completed', text: String(value ?? '') }
  if (value.kind === 'needs_input' && typeof value.question === 'string') {
    return {
      kind: 'needs_input',
      question: value.question,
      ...(Array.isArray(value.cards) ? { cards: value.cards.filter((x) => typeof x === 'string') } : {}),
    }
  }
  if (value.kind === 'failed' || value.error) {
    const text = String(value.text ?? value.error ?? '执行失败').slice(0, 4000)
    return { kind: 'failed', outcome: 'provider_error', text }
  }
  return {
    kind: 'completed',
    text: String(value.text ?? ''),
    ...(value.evidence && typeof value.evidence === 'object' ? { evidence: value.evidence } : {}),
  }
}

function mapStatus(status) {
  if (status === 'completed') return 'answered'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  if (status === 'queued' || status === 'resume') return 'queued'
  return 'working'
}

function publicTurn(a) {
  const status = mapStatus(a.status)
  return {
    id: a.id,
    question: a.brief,
    status,
    runtimeStatus: a.status,
    outcome: a.outcome || '',
    reply: a.status === 'completed' ? a.result : undefined,
    error: a.status === 'failed' ? (a.result || a.outcomeDetail || a.outcome || '执行失败') : undefined,
    createdAt: a.createdAt,
    startedAt: a.startedAt ?? null,
    finishedAt: a.finishedAt ?? null,
    updatedAt: a.lastActivityAt,
  }
}

function rootTurns(store, projectId) {
  return store.all({ assigneeThreadId: projectId })
    .filter((a) => !a.parentId)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(publicTurn)
}

function makeRunner({ engine, notify, log }) {
  const activeTurns = new Set()
  return {
    activeTurns,
    runner: {
      validate(a) {
        if (!a.brief || !a.brief.trim()) return '消息内容为空'
        if (!a.assignee?.destination?.threadId) return '缺少会话线程'
        return undefined
      },
      canStart() {
        return true
      },
      async run(a, input, signal) {
        const controller = new AbortController()
        activeTurns.add(controller)
        const combined = typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, controller.signal])
          : signal
        try {
          const result = await engine({
            assignment: a,
            input,
            text: a.brief,
            prompt: input?.envelope || a.brief,
            signal: combined,
          })
          if (combined.aborted) return { kind: 'failed', outcome: 'stopped', text: '已取消' }
          return normalizeResult(result)
        } catch (error) {
          if (combined.aborted) return { kind: 'failed', outcome: 'stopped', text: '已取消' }
          const message = String(error?.message || error || '执行失败').slice(0, 1000)
          log(`engine failed: ${message}`)
          return { kind: 'failed', outcome: 'provider_error', text: message }
        } finally {
          activeTurns.delete(controller)
        }
      },
      park() {},
      remind() {},
      report() {},
      changed(rows) {
        const threads = new Set(rows.map((a) => a?.assignee?.destination?.threadId).filter(Boolean))
        for (const threadId of threads) {
          try { notify(threadId) } catch {}
        }
      },
      names() {
        return { requester: 'Evident', assignee: 'OpenMaus Agent', person: '研究人员' }
      },
    },
  }
}

function snapshot(store, projectId) {
  const turns = rootTurns(store, projectId)
  return {
    project: projectId,
    turns,
    busy: turns.some((turn) => !['answered', 'failed', 'cancelled'].includes(turn.status)),
    runtime: { ...OPENMAUS_UPSTREAM },
    revision: store.revision(),
  }
}

export async function createOpenMausRoom({
  storePath = ':memory:',
  engine,
  notify = () => {},
  timerMs = 60,
  reconcile = true,
  log = (line) => { if (process.env.EVIDENT_DEBUG) console.error('[openmaus] ' + line) },
} = {}) {
  if (typeof engine !== 'function') throw new Error('OpenMaus 聊天室缺少执行引擎')
  const store = openRuntimeStore(storePath)
  const { runner, activeTurns } = makeRunner({ engine, notify, log })
  const runtime = new Runtime(store, runner, { log })
  if (reconcile) runtime.open()

  let timer = null
  if (timerMs > 0) {
    timer = setInterval(() => {
      try { runtime.tick() } catch (error) { log(`tick: ${error?.message || error}`) }
    }, timerMs)
    timer.unref?.()
  }

  function tick() {
    try { runtime.tick() } catch (error) { log(`tick: ${error?.message || error}`) }
  }

  function state(projectId) {
    return snapshot(store, projectId)
  }

  function assertProject(projectId) {
    if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 128) {
      throw new Error('会话范围无效')
    }
    return projectId
  }

  return {
    async handle(input = {}) {
      const projectId = assertProject(input.id)
      switch (input.op) {
        case 'state':
        case 'history':
          return state(projectId)
        case 'send': {
          const text = String(input.text ?? input.question ?? '').trim()
          if (!text) throw new Error('请输入问题')
          if (text.length > MAX_QUESTION) throw new Error('问题过长')
          const result = runtime.enqueue({
            origin: { kind: 'person', source: 'chat', ref: projectId, quote: text.slice(0, 400) },
            requester: { kind: 'person' },
            assignee: {
              botId: input.target && /^[\w.:-]{1,64}$/.test(String(input.target)) ? String(input.target) : ASSIGNEE_BOT,
              destination: { kind: 'standing_thread', threadId: projectId },
            },
            mode: 'work',
            reply: 'resume',
            brief: text,
            levels: { own: 'full' },
            driverKind: 'evident-local',
          })
          if (!result.ok) {
            const error = new Error(result.reason || '运行时拒绝了此次发送')
            error.code = 'OPENMAUS_REFUSED'
            throw error
          }
          tick()
          return { ...state(projectId), turnId: result.assignment.id }
        }
        case 'cancel': {
          const turnId = String(input.turnId || input.jobId || '')
          if (!turnId) throw new Error('缺少要取消的任务 ID')
          const a = store.get(turnId)
          if (!a || a.parentId || a.assignee.destination.threadId !== projectId) {
            throw new Error('找不到此聊天室任务')
          }
          let cancelled = false
          if (!TERMINAL.includes(a.status)) {
            runtime.cancel(turnId)
            tick()
            cancelled = true
          }
          return { ...state(projectId), cancelled, turnId, stopped: cancelled }
        }
        case 'wait': {
          const turnId = String(input.turnId || input.jobId || '')
          if (!turnId) throw new Error('缺少任务 ID')
          const timeoutMs = Math.max(1, Math.min(Number(input.timeoutMs) || 120_000, 3_600_000))
          const deadline = Date.now() + timeoutMs
          while (Date.now() < deadline) {
            tick()
            const a = store.get(turnId)
            if (a && TERMINAL.includes(a.status)) {
              return { ...state(projectId), turn: publicTurn(a), jobId: turnId }
            }
            await sleep(25)
          }
          const error = new Error('等待超时')
          error.code = 'OPENMAUS_TIMEOUT'
          throw error
        }
        default:
          throw new Error('未知的 OpenMaus 聊天室操作')
      }
    },
    state,
    tick,
    dispose() {
      if (timer) clearInterval(timer)
      timer = null
      try { runtime.close() } catch {}
      for (const controller of activeTurns) {
        try { controller.abort() } catch {}
      }
      activeTurns.clear()
      try { store.close() } catch {}
    },
  }
}

/** Read-only-style status read for CLI commands; returns null when no
 * OpenMaus room store exists yet so legacy history stays readable. */
export async function readOpenMausState(storePath, projectId) {
  if (!storePath || storePath === ':memory:') return null
  const fs = await import('node:fs')
  if (!fs.existsSync(storePath)) return null
  const store = openRuntimeStore(storePath)
  try {
    return snapshot(store, projectId)
  } finally {
    try { store.close() } catch {}
  }
}

/** Cancel a persisted turn from a separate CLI process. */
export async function cancelOpenMausTurn(storePath, projectId, turnId) {
  const fs = await import('node:fs')
  if (!storePath || storePath === ':memory:' || !fs.existsSync(storePath)) return null
  const store = openRuntimeStore(storePath)
  try {
    const a = store.get(turnId)
    if (!a || a.parentId || a.assignee.destination.threadId !== projectId) return null
    if (!TERMINAL.includes(a.status)) {
      const noop = {
        validate: () => undefined,
        canStart: () => true,
        run: async () => ({ kind: 'completed', text: '' }),
        park() {}, remind() {}, report() {}, changed() {},
        names: () => ({ requester: 'Evident', assignee: 'OpenMaus Agent' }),
      }
      const runtime = new Runtime(store, noop, { log: () => {} })
      runtime.cancel(turnId)
    }
    const after = store.get(turnId)
    return after ? publicTurn(after) : null
  } finally {
    try { store.close() } catch {}
  }
}
