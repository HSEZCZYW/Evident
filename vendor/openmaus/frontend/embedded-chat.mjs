// Adapted from OpenMausBot 0.1.223 examples/embedded-chat/index.html
// (commit 1aa6f5fc2855e8fad4aafe66b96208a261b2a83d), Apache-2.0.
// See ../LICENSE. Changes: transport is Evident's IPC bridge instead of HTTP
// fetch + cookies; single-project scope; Chinese labels; added cancel button.
//
// The state machine keeps the upstream page's behaviour: one question at a
// time, optimistic question line, follow while answering, reload restores
// history from the server (here: the local OpenMausBot runtime store), and
// text is always written with textContent, never innerHTML.

export const OPENMAUS_RUNTIME = Object.freeze({
  name: 'OpenMausBot',
  version: '0.1.223',
  sha: '1aa6f5fc2855e8fad4aafe66b96208a261b2a83d',
  license: 'Apache-2.0',
})

const PROBLEMS = {
  failed: '助手未能回答。',
  busy: '助手正忙，请稍后再试。',
  usage_limit: '助手已达到用量上限，请稍后再试。',
  not_sent: '问题未能发送。',
}
const OPEN = ['queued', 'working', 'sending']

/** Mounts the native OpenMaus chat UI into `root`. Returns { reload, destroy }. */
export function mountOpenMausChat(root, { invoke, subscribe, projectId, projectName = '' } = {}) {
  if (!root) throw new Error('mountOpenMausChat: missing root element')
  if (typeof invoke !== 'function') throw new Error('mountOpenMausChat: missing invoke')
  if (!projectId) throw new Error('mountOpenMausChat: missing projectId')

  root.replaceChildren()
  root.classList.add('openmaus-native')

  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(props)) {
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = value
      else if (key.startsWith('on')) node[key] = value
      else if (value !== undefined && value !== null) node.setAttribute(key, String(value))
    }
    for (const child of children) if (child) node.append(child)
    return node
  }

  const header = el('header', {},
    el('strong', { text: 'OpenMausBot 聊天室' }),
    el('span', { class: 'omb-badge', text: 'OpenMaus ' + OPENMAUS_RUNTIME.version + ' 原生聊天前端' }),
    el('span', { text: projectName || projectId }),
  )
  const facts = el('ul', {},
    el('li', { text: 'Agent 运行调度：OpenMausBot Runtime（固定版本 ' + OPENMAUS_RUNTIME.version + '）' }),
    el('li', { text: '会话与历史保存在本地隔离的 OpenMausBot 运行时存储中' }),
    el('li', { text: '仅使用当前项目的独立聊天线程，不读取旧聊天记录' }),
  )
  const aside = el('aside', {},
    el('strong', { text: '当前项目' }),
    el('p', { text: projectName || projectId, style: 'margin:6px 0 0;color:var(--quiet)' }),
    facts,
  )
  const turnsBox = el('div', {
    id: 'omb-turns', role: 'log', 'aria-live': 'polite', tabindex: '0', 'aria-label': '对话',
  })
  const question = el('textarea', {
    id: 'omb-question', rows: '2', maxlength: '4000', 'aria-label': '你的问题', placeholder: '输入问题，Enter 发送，Shift+Enter 换行',
  })
  const send = el('button', { class: 'main', id: 'omb-send', type: 'submit', text: '发送' })
  const cancel = el('button', { id: 'omb-cancel', type: 'button', text: '取消', hidden: '' })
  const form = el('form', { id: 'omb-ask' }, question, send, cancel)
  const chat = el('section', { id: 'omb-chat', 'aria-label': 'Assistant' }, turnsBox, form)
  const main = el('main', { id: 'omb-app' }, aside, chat)

  root.append(header, main)

  let turns = []
  let notice = ''
  let destroyed = false
  let localSending = false
  let following = false
  let pollTimer = null
  let atEnd = true
  let unsubscribe = null

  const call = (op, body = {}) => invoke('openmausRoom', { id: projectId, op, ...body })
  const isOpen = (turn) => OPEN.includes(turn.status)
  const answering = () => turns.some((turn) => isOpen(turn))

  function lines() {
    const out = turns.flatMap((turn) => {
      const status = turn.status
      const questionLine = [String(turn.id || ''), 'question', String(turn.question || '')]
      if (status === 'answered') {
        return [questionLine, [String(turn.id || ''), 'reply', turn.reply || '助手已完成，但没有文字回复。']]
      }
      if (status === 'cancelled') return [questionLine, [String(turn.id || '') + ':c', 'note', '已取消']]
      if (status === 'failed' || status === 'not_sent') {
        return [questionLine, [String(turn.id || '') + ':p', 'problem', PROBLEMS.failed + (turn.error ? ' ' + String(turn.error) : '')]]
      }
      if (status === 'sending') return [questionLine, [String(turn.id || '') + ':n', 'note', '正在发送…']]
      if (status === 'queued') return [questionLine, [String(turn.id || '') + ':n', 'note', '排队中…']]
      if (status === 'working') return [questionLine, [String(turn.id || '') + ':n', 'note', '正在处理…']]
      return [questionLine]
    })
    if (notice) out.push(['notice', 'note', notice])
    else if (!turns.length) out.push(['empty', 'note', '还没有对话。发送一条消息开始。'])
    return out
  }

  function followEnd() {
    if (atEnd) turnsBox.scrollTop = turnsBox.scrollHeight
  }

  function show() {
    const wanted = lines()
    wanted.forEach((line, index) => {
      const key = line.join(' ')
      const kind = line[1]
      const text = line[2]
      const there = turnsBox.children[index]
      if (there && there.key === key) return
      const p = el('p', { class: kind, text })
      p.key = key
      turnsBox.insertBefore(p, there ?? null)
    })
    while (turnsBox.childElementCount > wanted.length) turnsBox.lastElementChild.remove()
    const busy = answering() || localSending
    send.setAttribute('aria-disabled', busy ? 'true' : 'false')
    cancel.hidden = !turns.some((turn) => isOpen(turn) && !String(turn.id || '').startsWith('local-'))
    followEnd()
  }

  function stopPolling() {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
  }

  function scheduleFollow() {
    if (destroyed || following) return
    following = true
    const tick = async () => {
      if (destroyed) return
      if (!turns.some((turn) => isOpen(turn) && !String(turn.id || '').startsWith('local-'))) {
        following = false
        return
      }
      try {
        const answer = await call('state')
        if (destroyed) return
        turns = answer.turns || []
        notice = ''
        show()
      } catch {
        if (destroyed) return
        notice = '连接本地运行时失败，正在重试…'
        show()
      }
      if (!destroyed && turns.some((turn) => isOpen(turn))) pollTimer = setTimeout(tick, 300)
      else following = false
    }
    pollTimer = setTimeout(tick, 120)
  }

  function take(answer) {
    turns = answer.turns || []
    notice = ''
    show()
    if (answer.busy || turns.some((turn) => isOpen(turn))) scheduleFollow()
  }

  async function reload() {
    try {
      const answer = await call('state')
      if (destroyed) return
      take(answer)
    } catch (error) {
      if (destroyed) return
      notice = '无法读取本地会话：' + (error?.message || String(error))
      show()
    }
  }

  async function ask(text) {
    const clean = String(text || '').trim()
    if (!clean || answering() || localSending) return
    const localId = 'local-' + Date.now()
    localSending = true
    notice = ''
    turns = [...turns, { id: localId, question: clean, status: 'sending' }]
    atEnd = true
    show()
    try {
      const answer = await call('send', { text: clean })
      if (destroyed) return
      localSending = false
      take(answer)
    } catch (error) {
      if (destroyed) return
      localSending = false
      turns = turns.map((turn) => turn.id === localId
        ? { ...turn, status: 'failed', error: error?.message || String(error) }
        : turn)
      show()
    }
  }

  async function stop() {
    const open = turns.find((turn) => isOpen(turn) && !String(turn.id || '').startsWith('local-'))
    if (!open) return
    notice = ''
    try {
      const answer = await call('cancel', { turnId: open.id })
      if (destroyed) return
      take(answer)
    } catch (error) {
      notice = '取消失败：' + (error?.message || String(error))
      show()
    }
  }

  turnsBox.onscroll = () => {
    atEnd = turnsBox.scrollHeight - turnsBox.scrollTop - turnsBox.clientHeight < 40
  }
  form.onsubmit = (event) => {
    event.preventDefault()
    const text = question.value
    if (!text.trim() || answering() || localSending) return
    question.value = ''
    void ask(text)
  }
  question.onkeydown = (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    form.requestSubmit()
  }
  cancel.onclick = () => { void stop() }

  unsubscribe = subscribe?.((id) => {
    if (!destroyed && id === projectId) {
      // A worker/desktop notification only prompts a state read; follow()
      // still drives the live line updates while a turn is open.
      void call('state').then((answer) => { if (!destroyed) take(answer) }).catch(() => {})
    }
  })

  show()
  void reload()

  return {
    reload,
    destroy() {
      destroyed = true
      stopPolling()
      try { unsubscribe?.() } catch {}
      root.replaceChildren()
      root.classList.remove('openmaus-native')
    },
  }
}
