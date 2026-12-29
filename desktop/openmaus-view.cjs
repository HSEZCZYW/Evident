'use strict'
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { startService } = require('./openmaus-service.cjs')

// A separate top-level view honors the upstream DENY framing policy. Never
// expose Evident's privileged preload or default browser session to the site.
function createWorkspace(win, userData, { WebContentsView, session }, start = startService) {
  let service, view, pending, active, rect, disposed = false
  function detach() {
    if (view && !win.isDestroyed() && win.contentView.children.includes(view)) {
      win.contentView.removeChildView(view)
    }
  }
  function destroyView() {
    detach()
    if (view && !view.webContents.isDestroyed()) view.webContents.close()
    view = null
  }
  function layout() {
    if (!active || !rect || !view || disposed || win.isDestroyed()) return
    const { width, height } = win.getContentBounds()
    const scale = win.webContents.getZoomFactor()
    const [x,y,w,h] = ['x','y','width','height'].map(k => Math.max(0, Math.round(rect[k]*scale)))
    const bounds = { x, y, width:Math.min(width-x,w), height:Math.min(height-y,h) }
    if (!Object.values(bounds).every(Number.isFinite) || bounds.width < 10 || bounds.height < 10) return detach()
    view.setBounds(bounds)
    if (!win.contentView.children.includes(view)) win.contentView.addChildView(view)
  }
  async function launch() {
    if (!service) service = await start({
      dir:path.join(userData,'openmaus-workspace'),
      onExit() {
        service = null
        destroyView()
        if (!disposed && !win.isDestroyed()) win.webContents.send('openmaus-stopped')
      },
    })
    if (disposed) return service.stop()
    const {origin} = service
    const isolated = session.fromPartition('evident-omb-' + randomUUID(), {cache:false})
    isolated.setPermissionRequestHandler((_contents,_permission,reply) => reply(false))
    isolated.setPermissionCheckHandler(() => false)
    // Browser cookies are host-scoped, not port-scoped. Keep this session on
    // the exact validated origin, including websocket connections.
    isolated.webRequest.onBeforeRequest((details,cb) => {
      const u = new URL(details.url)
      const local = u.origin === origin || u.origin === origin.replace('http:', 'ws:')
      cb({cancel: !local && !['data:','blob:','about:'].includes(u.protocol)})
    })
    const code = await service.pairCode()
    const response = await isolated.fetch(origin + '/api/auth/pair', {
      method:'POST', credentials:'include', redirect:'error',
      headers:{'content-type':'application/json',origin},
      body:JSON.stringify({code, cookie:true, label:'Evident',attemptId:randomUUID()}),
    })
    const authenticated = response.ok && (await isolated.cookies.get({url:origin})).length > 0 &&
      (await isolated.fetch(origin + '/api/auth/pairing', {credentials:'include', redirect:'error'})).ok
    const url = authenticated ? origin : origin + '/pair#code=' + encodeURIComponent(await service.pairCode())
    if (disposed) return
    view = new WebContentsView({ webPreferences:{
      session:isolated, sandbox:true, contextIsolation:true, nodeIntegration:false,
    }})
    const wc = view.webContents
    wc.setWindowOpenHandler(() => ({ action:'deny' }))
    wc.on('will-navigate', (event,url) => { if (new URL(url).origin !== origin) event.preventDefault() })
    wc.on('render-process-gone', () => {
      if (view?.webContents !== wc) return
      if (!disposed && !win.isDestroyed()) win.webContents.send('openmaus-stopped')
      destroyView()
    })
    await wc.loadURL(url)
    if (wc.isDestroyed()) throw Error('OpenMaus 视图已关闭')
  }
  win.webContents.on('did-start-navigation', (_e,_url,inPlace,isMain) => {
    if (isMain && !inPlace) { active = null; detach() }
  })
  return {
    async handle({op, id, bounds}) {
      if (!id || disposed) return
      if (op === 'hide') {
        if (active === id) { active = null; detach() }
        return
      }
      if (op === 'resize') {
        if (active === id) { rect = bounds; layout() }
        return
      }
      if (op !== 'show') throw Error('无效的聊天室操作')
      active = id
      rect = bounds
      if (!pending && !view) pending = launch().catch(err => {
        destroyView()
        throw Error('聊天室启动失败。' + (err.message?.startsWith('OpenMaus') || err.message?.startsWith('缺少 OpenMaus') ? err.message : '请检查本地服务并重试。'))
      }).finally(() => { pending = null })
      await pending
      layout()
    },
    async dispose() {
      disposed = true
      active = null
      destroyView()
      await pending?.catch(() => {})
      await service?.stop()
    },
  }
}
module.exports = { createWorkspace }
