'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { startService, resources } = require('../desktop/openmaus-service.cjs')

test('full OpenMaus UI, service access control, pairing and shutdown', {timeout:90000}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-omb-test-'))
  const saved = { ...process.env }
  for (const key of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA']) process.env[key] = home
  process.env.PATH = path.dirname(process.execPath)
  t.after(() => {
    for (const key of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','PATH']) {
      if (saved[key]) process.env[key] = saved[key]
      else delete process.env[key]
    }
    fs.rmSync(home,{ recursive:true, force:true, maxRetries:5 })
  })
  const base = resources()
  const service = await startService({dir:path.join(home,'store'),base})
  const {origin} = service
  try {
    const res = await fetch(origin)
    assert.equal(res.status,200)
    assert.equal(res.headers.get('x-frame-options'),'DENY')
    const html = await res.text()
    const main = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)
    assert.ok(main)
    assert.equal((await fetch(origin + main[1])).status,200)
    const denied = await fetch(origin + '/api/auth/pairing', {method:'POST',headers:{'content-type':'application/json'},body:'{}'})
    assert.ok([401,403].includes(denied.status))
    const code = await service.pairCode()
    const exchange = () => fetch(origin + '/api/auth/pair', {
      method:'POST', headers:{origin,'content-type':'application/json','sec-fetch-site':'same-origin'},
      body:JSON.stringify({code,cookie:true,label:'synthetic',attemptId:crypto.randomUUID()}),
    })
    const paired = await exchange()
    assert.equal(paired.status,200)
    const cookie = paired.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    const state = await fetch(origin + '/api/auth/pairing',{headers:{cookie,origin}})
    assert.equal(state.status,200)
    async function api(route, data) {
      const response = await fetch(origin + '/api/' + route, {
        headers:{cookie,origin,'content-type':'application/json'},
        method:data ? 'POST' : 'GET', body:data ? JSON.stringify(data) : undefined,
      })
      const body = await response.json()
      assert.ok(response.ok, route + ': ' + response.status + ' ' + (body.error || ''))
      return body
    }
    const a = (await api('bots',{name:'Synthetic Alpha'})).bot
    const b = (await api('bots',{name:'Synthetic Beta'})).bot
    const {group} = await api('groups',{name:'Test team', memberIds:[a.id,b.id]})
    assert.ok((await api('bots?messages=0')).groups.some(row => row.id === group.id))
    assert.ok(!(await exchange()).ok)
  } finally {
    await service.stop()
  }
  await assert.rejects(fetch(origin + '/api/health'))
})
