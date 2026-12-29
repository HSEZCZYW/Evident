'use strict'
// Local, explicitly invoked bridge. Never forward conversation context automatically.
//
// 同时导出一个可注入的异步群客户端 createGroupClient：按调用方给的 groupId+threadId
// 路由，校验收件人是群成员，发送失败抛错（不报成功），增量回读按消息 id。普通路径
// 不读 DPAPI、不用写死的 Evident groupId；测试注入 mock fetch（或临时假服务）。
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { startService } = require('../desktop/openmaus-service.cjs')
const local = process.env.LOCALAPPDATA
const dir = path.join(process.env.APPDATA, 'Evident', 'openmaus-workspace')
const base = path.join(local,'Programs/Evident/1.1.0-local-20261228/resources/openmaus')
const file = path.join(local,'Evident','codex-group.dpapi')
const listener = path.join(dir,'listen-url.json')
const groupId = '2d31719f-3987-4cb1-9fda-de1e06cebeed'

function protect(value, decrypt = false) {
  const ps = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const cmd = 'Add-Type -AssemblyName System.Security; $ErrorActionPreference="Stop"; $x=[Console]::In.ReadToEnd(); ' +
    (decrypt
      ? '[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($x),$null,"CurrentUser"))'
      : '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($x),$null,"CurrentUser"))')
  return execFileSync(ps,['-NoProfile','-NonInteractive','-Command',cmd],{
    input:value,encoding:'utf8',windowsHide:true,stdio:['pipe','pipe','ignore'],
  }).trim()
}

// 可注入的异步群客户端。路由完全由调用方给的 groupId/threadId 决定，无写死群、无 DPAPI。
function createGroupClient({ origin, token, groupId, threadId, fetchImpl = globalThis.fetch, delayImpl = delay }) {
  if (!origin || !token) throw Error('缺少 OpenMaus origin 或 token')
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin)) throw Error('拒绝远程 origin，避免泄露凭据')
  const request = async (route, data) => {
    const res = await fetchImpl(origin + route, {
      redirect: 'error', signal: AbortSignal.timeout(20000), method: data ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: data && JSON.stringify(data),
    })
    if (!res.ok) throw Error('OpenMaus ' + res.status + ' ' + route.split('?')[0])
    return res.json()
  }
  const api = (route, data) => request('/api/' + route, data)
  const members = async () => {
    const list = await api('bots?messages=0')
    const group = (list.groups || []).find((g) => g.id === groupId)
    if (!group) throw Error('找不到群：' + groupId)
    const threadIds = [group.threadId, ...((group.tasks || []).map((x) => x.threadId).filter(Boolean))]
    if (!threadIds.includes(threadId)) throw Error('线程不属于该群：' + threadId)
    return { group, memberIds: group.memberIds || [], bots: list.bots || [], threadIds }
  }
  const history = async () => ((await api('threads/' + threadId + '/messages?limit=50')).messages || [])
  return {
    async members() { return members() },
    async send({ text, sendId, mentions = [] }) {
      if (typeof text !== 'string' || !text.trim() || text.length > 10000) throw Error('消息无效')
      const { group, memberIds, bots } = await members()
      if (sendId?.startsWith("plan-")) {
        const bot = bots.find((b) => b.id === mentions[0])
        if (!bot || bot.hidden || mentions.length !== 1 || !text.startsWith("@" + bot.name + " ")) throw Error("计划收件人已变更，请重新预览")
      }
      for (const m of mentions) {
        if (!memberIds.includes(m)) throw Error('收件人不是群成员：' + m)
      }
      // 定向提及唤起：mentions 只消歧不会唤起；正文缺显示名时用 bots 列表取名字拼 @名字+空格 前缀
      const prefixes = []
      for (const m of mentions) {
        const bot = bots.find((b) => b.id === m)
        const name = bot ? (bot.name || '') : ''
        if (name && !text.includes(name)) prefixes.push('@' + name + ' ')
      }
      const body = prefixes.join('') + text
      const payload = { text: body, threadId, sendId, mode: 'chat' }
      if (mentions.length) payload.mentions = mentions
      // 发送成功只看本次 sendId 与服务端消息 id，不用 m.text===text（他人同文不算成功）
      let found = (await history()).find((m) => m.sendId === sendId)
      if (!found) {
        await api('groups/' + group.id + '/messages', payload)
        for (let i = 0; i < 20 && !found; i++) { await delayImpl(350); found = (await history()).find((m) => m.sendId === sendId) }
      }
      if (!found || found.sendId !== sendId) throw Error('未收到回执，发送可能失败')
      return { id: found.id, text: found.text, sendId, verified: true }
    },
    async read({ after } = {}) {
      await members()
      const rows = (await history()).filter((m) => m.text && !['digest', 'activity'].includes(m.kind))
      if (!after) return rows.map(publicMessage)
      const idx = rows.findIndex((m) => m.id === after)
      return rows.slice(idx + 1).map(publicMessage)
    },
    // 增量回读（带游标归属）：after 为空或在本页内 → 返回游标之后的消息；after 非空且不在本页 → 不把整页当新消息。
    async readWindow({ after, limit = 50 } = {}) {
      const { memberIds, bots } = await members()
      const recipients = bots.filter((bot) => memberIds.includes(bot.id) && !bot.hidden).map(({ id, name }) => ({ id, name }))
      const rows = (await history()).slice(-limit)
      const idx = after ? rows.findIndex((m) => m.id === after) : -1
      const cursorFound = !after || idx >= 0
      // 保留原始行定位游标，只有用户自己写的文本能进入计划。
      const messages = cursorFound ? rows.slice(idx + 1)
        .filter((m) => m.id && m.role === 'user' && m.kind === 'text' && !m.from?.botId && m.text)
        .map(publicMessage) : []
      return { messages, recipients, cursorFound, full: rows.length >= limit }
    },
  }
}

// 未设环境参数时，优先复用本机已配对 DPAPI + 已校验 live 服务：先验活（pid+health），
// 再比对公开 environmentId 与已保存 envId 一致才交 bearer；无 live/不一致时返回 null。
// 依赖可注入（fetchImpl/protectFn/listenerPath/filePath），测试注入假 health/environment，不读真实凭据。
async function resolveLiveConnection({ fetchImpl = fetch, protectFn = protect, listenerPath = listener, filePath = file } = {}) {
  try {
    const url = await running(fetchImpl, listenerPath)
    if (!url) return null
    const descriptor = await request(url, '/.well-known/openmausbot/environment', null, null, fetchImpl)
    if (!descriptor.environmentId) return null
    if (!fs.existsSync(filePath)) return null
    const saved = JSON.parse(protectFn(fs.readFileSync(filePath, 'utf8'), true))
    if (saved.envId !== descriptor.environmentId) return null
    if (!saved.token) return null
    return { origin: url, token: saved.token }
  } catch { return null }
}

function publicMessage(m) {
  return { id: m.id, text: m.text, sendId: m.sendId, mentions: m.mentions || [] }
}

async function request(origin, route, token, data, fetchImpl = fetch) {
  const res = await fetchImpl(origin + route,{
    redirect:'error',signal:AbortSignal.timeout(20000),method:data ? 'POST' : 'GET',
    headers:{...(token ? {authorization:'Bearer '+token}:{}),'content-type':'application/json'},
    body:data && JSON.stringify(data),
  })
  if (!res.ok) throw Error('OpenMaus ' + res.status + ' ' + route.split('?')[0])
  return res.json()
}
async function running(fetchImpl = fetch, listenerPath = listener) {
  if (!fs.existsSync(listenerPath)) return
  const {url,pid} = JSON.parse(fs.readFileSync(listenerPath,'utf8'))
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !Number.isSafeInteger(pid)) throw Error('Invalid local endpoint')
  try { process.kill(pid,0) } catch (e) { if (e.code==='ESRCH') return; throw e }
  const h = await request(url,'/api/health', null, null, fetchImpl)
  if (h.app!=='openmausbot' || h.pid!==pid) throw Error('Service mismatch')
  return url
}
async function main() {
  const [op,id] = process.argv.slice(2)
  if (!['pair','status','send','read'].includes(op)) throw Error('Use pair | status | read | send <unique id> (UTF-8 stdin)')
  let text
  if (op==='send') {
    if (!/^[a-zA-Z0-9_-]{8,90}$/.test(id||'')) throw Error('Supply a stable send id')
    const input = fs.readFileSync(0,'utf8').trim()
    if (!input || input.length>10000) throw Error('Invalid message')
    text = '【Codex · 当前会话】' + input
  }
  const live = await running()
  if (op==='pair' && live) throw Error('Exit Evident once before pairing')
  if (op!=='pair' && !fs.existsSync(file)) throw Error('Pair first')
  const service = live ? null : await startService({dir,base})
  const origin = live || service.origin
  try {
    const descriptor = await request(origin,'/.well-known/openmausbot/environment')
    const envId = descriptor.environmentId
    if (!envId) throw Error('Missing workspace ID')
    let token
    if (op==='pair') {
      const result = await request(origin,'/api/auth/pair',null,{
        code:await service.pairCode({clientOnly:true}),label:'Codex · Evident 群聊',attemptId:randomUUID(),
      })
      if(!result.token || result.session?.scopes?.includes('admin')) throw Error('Unexpected pairing scope')
      token=result.token
    } else {
      const saved=JSON.parse(protect(fs.readFileSync(file,'utf8'),true))
      if(saved.envId!==envId) throw Error('Wrong workspace')
      token=saved.token
    }
    const api=(route,data)=>request(origin,'/api/'+route,token,data)
    const list=await api('bots?messages=0')
    const group=list.groups.find(g=>g.id===groupId && g.name==='Evident')
    if(!group || !/^[\w-]+$/.test(group.threadId)) throw Error('Evident group not found')
    if(op==='pair'){
      fs.mkdirSync(path.dirname(file),{recursive:true})
      fs.writeFileSync(file,protect(JSON.stringify({envId,token})),{mode:0o600})
    }
    const history=async()=> (await api('threads/'+group.threadId+'/messages?limit=30')).messages
    if(op==='send'){
      const sendId='codex-'+id
      const match=m=>m.sendId===sendId || m.text===text
      let found=(await history()).find(match)
      if(!found) {
        await api('groups/'+group.id+'/messages',{text,threadId:group.threadId,sendId,mode:'chat'})
        for(let i=0;i<20 && !found;i++){await delay(350);found=(await history()).find(match)}
      }
      if(!found || found.text!==text) throw Error('No matching receipt. Do not resend with a different id.')
      console.log(JSON.stringify({group:group.name,messageId:found.id,text:found.text,verified:true}))
      if(service) await delay(5000)
    } else if(op==='read'){
      console.log(JSON.stringify((await history()).filter(m=>m.text&&!['digest','activity'].includes(m.kind)).slice(-8)
        .map(m=>({id:m.id,from:list.bots.find(b=>b.id===m.from?.botId)?.name||m.role,text:m.text.slice(0,2000)}))))
    } else console.log(JSON.stringify({group:group.name,members:group.memberIds.length,connected:true,live:!!live}))
  } finally {await service?.stop()}
}

module.exports = { createGroupClient, resolveLiveConnection, protect, request }

if (require.main === module) {
  main().catch(e=>{console.error(e.message);process.exitCode=1})
}
