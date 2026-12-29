'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { startService, resources } = require('./openmaus-service.cjs')

async function connect(service) {
  const {origin} = service
  const res = await fetch(origin + '/api/auth/pair', {
    method:'POST', headers:{origin,'content-type':'application/json'},
    body:JSON.stringify({code:await service.pairCode(),cookie:true,label:'Evident check',attemptId:randomUUID()}),
    redirect:'error',signal:AbortSignal.timeout(5000),
  })
  const cookie = res.headers.get('set-cookie')?.split(';')[0]
  if (!res.ok || !cookie) throw Error('OpenMaus 配对失败 ' + res.status)
  return async function api(route, data) {
    const response = await fetch(origin + '/api/' + route, {
      headers:{cookie,origin,'content-type':'application/json'},redirect:'error',
      method:data ? 'POST' : 'GET',body:data && JSON.stringify(data),signal:AbortSignal.timeout(10000),
    })
    if (!response.ok) throw Error('OpenMaus 接口验证失败 ' + route + ' ' + response.status)
    return response.json()
  }
}

async function checkWorkspace(base = resources()) {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(),'evident-om-check-'))
  const options = {dir:path.join(testHome,'workspace'), testHome, base}
  let service
  try {
    const version = fs.readFileSync(path.join(base,'stamp'),'utf8')
    for (const name of ['@cursor/sdk','@anthropic-ai/claude-agent-sdk','@duckdb/node-api']) {
      fs.accessSync(path.join(base,'duckdb','node_modules',name,'package.json'))
    }
    service = await startService(options)
    const html = await (await fetch(service.origin,{redirect:'error'})).text()
    const asset = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)?.[1]
    if (!asset || !(await fetch(service.origin + asset,{method:'GET',redirect:'error'})).ok) throw Error('OpenMaus 前端资源缺失')
    const api = await connect(service)
    const a = (await api('bots',{name:'Test Alpha'})).bot
    const b = (await api('bots',{name:'Test Beta'})).bot
    const {group} = await api('groups',{name:'Evident check', memberIds:[a.id,b.id],
      setup:{bulletin:'',defaultResponder:{kind:'mentions'}}})
    const text = 'synthetic-' + randomUUID()
    await api('groups/' + group.id + '/messages',{threadId:group.threadId,text})
    await service.stop()
    service = await startService(options)
    const read = await connect(service)
    const roster = await read('bots?messages=0')
    const saved = roster.groups.find(item => item.id === group.id)
    if (![a.id,b.id].every(id => saved?.memberIds.includes(id))) throw Error('群聊成员未恢复')
    const result = await read('threads/' + saved.threadId + '/messages?limit=100')
    if (!result.messages.some(item => item.text === text)) throw Error('群聊消息未恢复')
    return {backend:'openmaus', version, scope:'synthetic', uiAssets:true, pairing:true, members:2, historyRestored:true}
  } finally {
    await service?.stop()
    fs.rmSync(testHome,{recursive:true,force:true,maxRetries:5})
  }
}
module.exports = {checkWorkspace}
