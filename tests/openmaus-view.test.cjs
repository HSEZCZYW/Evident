'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createWorkspace } = require('../desktop/openmaus-view.cjs')
const { startService } = require('../desktop/openmaus-service.cjs')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

test('OpenMaus view controller uses a private origin and keeps a single service across route changes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'omb-view-'))
  const children = []
  let sessionCookie, guard, starts = 0, service
  const isolated = {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    webRequest:{onBeforeRequest(fn) {guard = fn}},
    cookies:{get:async () => sessionCookie ? [{}] : []},
    async fetch(url,opts) {
      const response = await fetch(url,{...opts,headers:{...opts.headers,...(sessionCookie ? {cookie:sessionCookie} : {})}})
      sessionCookie ||= response.headers.get('set-cookie')?.split(';')[0]
      return response
    },
  }
  const win = {
    isDestroyed:() => false, getContentBounds:() => ({width:1100,height:800}),
    contentView:{
      children, addChildView:v => children.push(v), removeChildView:v => children.splice(children.indexOf(v),1),
    },
    webContents:Object.assign(new EventEmitter(),{getZoomFactor:() => 1,send() {}}),
  }
  class TestView {
    constructor({webPreferences: prefs}) {
      assert.equal(prefs.sandbox,true)
      assert.equal(prefs.nodeIntegration,false)
      assert.equal(prefs.preload,undefined)
      assert.equal(prefs.session,isolated)
      this.webContents = Object.assign(new EventEmitter(),{
        isDestroyed:() => false, setWindowOpenHandler() {},close() {},
        async loadURL(url) {
          assert.equal(url,service.origin)
          assert.equal((await isolated.fetch(url + '/api/bots?messages=0',{})).status,200)
        },
      })
    }
    setBounds(bounds) { this.bounds=bounds }
  }
  const workspace = createWorkspace(win,home,{
    WebContentsView:TestView,
    session:{fromPartition(partition) {assert.ok(!partition.startsWith('persist:'));return isolated}},
  },async opts => {starts++;return service = await startService({...opts,testHome:home})})
  t.after(async () => {
    await workspace.dispose()
    fs.rmSync(home,{recursive:true,force:true,maxRetries:5})
  })
  const bounds = {x:220,y:80,width:1000,height:820}
  const launch = workspace.handle({op:'show',id:'a',bounds})
  await workspace.handle({op:'hide',id:'a'})
  await launch
  assert.equal(children.length,0)
  await workspace.handle({op:'show',id:'b',bounds})
  await workspace.handle({op:'hide',id:'a'})
  assert.equal(children.length,1)
  assert.deepEqual(children[0].bounds,{x:220,y:80,width:880,height:720})
  const allowed = url => new Promise(resolve => guard({url},r => resolve(!r.cancel)))
  assert.ok(await allowed(service.origin + '/api/bots'))
  assert.ok(await allowed(service.origin.replace('http:', 'ws:') + '/ws'))
  assert.ok(!await allowed('http://127.0.0.1:1/api/bots'))
  assert.ok(!await allowed('https://example.org/'))
  await workspace.handle({op:'hide',id:'b'})
  assert.equal(children.length,0)
  assert.equal(starts,1)
})
