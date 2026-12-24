// 临时 127.0.0.1 SFTP 服务（tests/fixture.py，需 Python asyncssh）。开发版无参数，打包版加 --packaged。
const { _electron } = require('playwright-core')
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process'), { once } = require('node:events')
const { randomUUID, createHash } = require('node:crypto')
const { studyManifest } = require('../desktop/study.mjs')
const sha = (s) => createHash('sha256').update(s).digest('hex')
const copiedCount = (c) => (Array.isArray(c) ? c.length : c && typeof c === 'object' ? Object.keys(c).length : c ? 1 : 0)
const named = (dir, name, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) named(p, name, out)
    else if (e.name === name) out.push(p)
  }
  return out
}
const relNamed = (root, name) => named(root, name).map((p) => path.relative(root, p).replace(/\\/g, '/')).sort()
function histories(v, out = [], seen = new Set(), depth = 0) {
  if (!v || typeof v !== 'object' || seen.has(v) || depth > 5) return out
  seen.add(v)
  for (const [k, x] of Object.entries(v)) {
    if (/history|version/i.test(k)) {
      if (Array.isArray(x)) out.push(x)
      else if (x && typeof x === 'object') out.push(...Object.values(x).filter(Array.isArray))
    }
    histories(x, out, seen, depth + 1)
  }
  return out
}
function hasStale(v, seen = new Set()) {
  if (!v || typeof v !== 'object' || seen.has(v)) return false
  seen.add(v)
  return Object.entries(v).some(([k, x]) => (/stale/i.test(k) && !!(Array.isArray(x) ? x.length : x)) || (x && typeof x === 'object' && hasStale(x, seen)))
}
const metricValues = (r) =>
  Object.values(r.metrics && typeof r.metrics === 'object' && !Array.isArray(r.metrics) ? { ...r, ...r.metrics } : r)
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/remote-workflow-'))
const oldText = 'dataset,method,seed,ACC\nCora,Full,1,0.80\nCora,DropA,1,0.70\n'
const newText = 'dataset,method,seed,ACC\nCora,Full,1,0.91\nCora,DropA,1,0.71\n'
const templateRoot = path.join(work, 'local'), templateDir = path.join(templateRoot, 'Local01')
fs.mkdirSync(path.join(templateDir, 'results'), { recursive: true })
fs.writeFileSync(path.join(templateDir, 'TASK.md'), '# Local01\n\n状态：待运行\n')
const upload = path.join(work, 'runs.csv')
fs.writeFileSync(upload, oldText)
const server = spawn('python', ['tests/fixture.py'], { stdio: ['ignore', 'pipe', 'inherit'] })
const packaged = process.argv.includes('--packaged')
;(async () => {
  let app, page
  const errors = []
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('SSH 测试服务启动超时')), 15000)
      server.once('error', reject); server.once('exit', (code) => reject(Error('SSH 测试服务提前退出 ' + code)))
      once(server.stdout, 'data').then(([chunk]) => { clearTimeout(timer); resolve(Number(String(chunk).trim().split(/\s+/)[0])) }, reject)
    })
    assert.ok(Number.isInteger(port) && port > 0, '应获得临时 SSH 端口')
    app = await _electron.launch({ executablePath: packaged ? path.resolve('release/win-unpacked/Evident.exe') : require('electron'), args: packaged ? [] : ['.'], env: { ...process.env, EVIDENT_TEST_DIR: work, EVIDENT_HEADLESS: '1' }, timeout: 20000 })
    page = await app.firstWindow({ timeout: 15000 })
    page.setDefaultTimeout(8000)
    page.on('pageerror', (e) => errors.push(e.message))
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }) })
    await page.waitForFunction(() => window.evident?.request)
    const id = await page.evaluate(() => window.evident.request('state').then((s) => s.project.id))
    const req = (action, data = {}) =>
      page.evaluate(({ action, data }) => window.evident.request(action, data), { action, data: { id, ...data } })
    const conn = await req('workspace', { op: 'connect', host: '127.0.0.1', port, username: 'tester', password: 'fixture' })
    assert.ok(conn.name && conn.home, 'SSH 应连通并返回标签与主目录')
    const label = conn.name
    const remoteDir = await req('workspace', { op: 'create', file: conn.home, title: 'R01', text: '状态：待运行', remote: label })
    const remoteRuns = await req('workspace', { op: 'transfer', file: upload, dest: remoteDir.replace(/\\/g, '/') + '/results', upload: true, remote: label })
    assert.equal(path.posix.basename(remoteRuns), 'runs.csv')
    const found = await req('flow', { op: 'discoverRoot', root: templateRoot })
    assert.ok(found.added.length >= 1, '应发现本地模板任务')
    const beforeBind = await req('state')
    const template = beforeBind.project.tasks.find((t) => t.title === 'Local01' || t.name === 'Local01')
    assert.ok(template, 'discoverRoot 应生成任务对象')
    const taskId = randomUUID()
    const remoteTask = { ...template, id: taskId, title: 'R01', name: 'R01', remote: label, syncMinutes: 0, syncError: '' }
    for (const k of Object.keys(remoteTask))
      if (typeof remoteTask[k] === 'string' && remoteTask[k].replace(/\\/g, '/').replace(/\/$/, '').endsWith('/Local01')) remoteTask[k] = remoteDir
    if (typeof remoteTask.mirror === 'string' && remoteTask.mirror.includes('Local01')) delete remoteTask.mirror
    await req('change', { field: 'tasks', value: [...beforeBind.project.tasks.filter((t) => t.id !== taskId), remoteTask] })
    const bound = (await req('state')).project.tasks.find((t) => t.id === taskId)
    assert.ok(bound && bound.remote === label && bound.syncMinutes === 0 && typeof bound.syncError === 'string')
    const sync = () => req('flow', { op: 'sync', taskId })
    const s1 = await sync()
    assert.ok(s1.mirror && fs.statSync(s1.mirror).isDirectory() && s1.summary, 'sync 应返回 mirror/summary')
    assert.ok(copiedCount(s1.copied) > 0, '首次同步应复制文件')
    const mirror = s1.mirror, v1Files = named(mirror, 'runs.csv')
    assert.equal(v1Files.length, 1, '首次同步镜像应有一个 runs.csv')
    const v1Path = v1Files[0]
    assert.equal(fs.readFileSync(v1Path, 'utf8'), oldText)
    const info1 = await req('flow', { op: 'inspectTask', taskId })
    assert.equal(info1.offline, false)
    const i1 = info1.items.find((x) => x.relative === 'results/runs.csv')
    assert.ok(i1 && i1.name === 'runs.csv' && i1.remote === label, '在线 inspectTask item 应含来源字段')
    assert.deepEqual([i1.path, i1.sourcePath], [remoteRuns, remoteRuns])
    const oldRows = await req('workspace', { op: 'results', file: i1.path, remote: i1.remote, taskId })
    assert.ok(oldRows.length >= 2)
    const h1 = sha(oldText), h2 = sha(newText)
    assert.ok(oldRows.every((r) => r.taskId === taskId && r.sourceHash === h1 && r.sourcePath === remoteRuns))
    await req('change', { field: 'append', value: oldRows })
    const s2 = await sync()
    assert.equal(copiedCount(s2.copied), 0, '重复同步 copied 应为空')
    assert.equal(named(mirror, 'runs.csv').length, 1)
    const deskRead = await req('desk', { op: 'read', file: remoteRuns, remote: label })
    const textRead = typeof deskRead === 'string' ? deskRead : deskRead && deskRead.text, hashRead = typeof deskRead === 'object' ? deskRead && deskRead.hash : undefined
    assert.equal(textRead, oldText)
    assert.ok(hashRead, 'desk read 应返回哈希')
    await req('desk', { op: 'save', file: remoteRuns, remote: label, hash: hashRead, text: newText })
    const deskAfter = await req('desk', { op: 'read', file: remoteRuns, remote: label })
    assert.equal(typeof deskAfter === 'string' ? deskAfter : deskAfter && deskAfter.text, newText)
    const liveRows = await req('workspace', { op: 'results', file: i1.path, remote: i1.remote, taskId })
    assert.ok(liveRows.every((r) => r.sourceHash === h2), '在线导入应读取远端新版，即使镜像尚未同步')
    assert.equal(liveRows[0].source, oldRows[0].source)
    assert.ok((await req('flow', { op: 'stale', taskId })).stale.some((file) => file.path === remoteRuns))
    const flowRows = await req('flow', { op: 'importCsv', taskId, file: remoteRuns })
    assert.ok(flowRows.every((r) => r.sourceHash === h2 && r.source === liveRows[0].source))
    const s3 = await sync()
    assert.ok(copiedCount(s3.copied) > 0, '修改后的同名结果应同步')
    assert.equal(fs.readFileSync(v1Path, 'utf8'), oldText, '原镜像文件不应被覆盖')
    assert.ok(named(s3.mirror, 'runs.csv').some((p) => p !== v1Path && fs.readFileSync(p, 'utf8') === newText))
    const beforeRepeat = relNamed(s3.mirror, 'runs.csv')
    const s4 = await sync()
    assert.equal(copiedCount(s4.copied), 0, '同内容再次同步 copied 应为空')
    assert.deepEqual(relNamed(s4.mirror, 'runs.csv'), beforeRepeat, '同内容不应产生重复副本')
    const study = (await req('change', { field: 'study', value: { op: 'add', study: {
      taskId, title: '合成远程方案', kind: 'custom', datasetArgument: '',
      datasets: [{ name: 'Demo', seeds: ['2'] }], variants: [{ method: 'Synthetic', params: {} }],
    } } })).project.studies[0]
    const manifest = path.join(work, 'study-manifest.json'), script = path.join(work, 'study.py')
    const output = path.join(work, 'study-output')
    fs.writeFileSync(manifest, JSON.stringify(studyManifest(study)))
    fs.writeFileSync(script, 'print(\'{"ACC": 0.75}\')\n')
    const batch = spawnSync('python', ['desktop/study_runner.py', '--manifest', manifest, '--script', script,
      '--output', output, '--execute'], { encoding: 'utf8', timeout: 15000 })
    assert.equal(batch.status, 0, batch.stderr)
    const jsonl = fs.readdirSync(output).find((name) => name.endsWith('.jsonl'))
    const remoteJsonl = await req('workspace', { op: 'transfer', file: path.join(output, jsonl),
      dest: path.posix.dirname(remoteRuns), upload: true, remote: label })
    const planRows = await req('workspace', { op: 'results', file: remoteJsonl, remote: label, taskId })
    const [planResult] = planRows
    assert.equal(planResult.studyId, study.id)
    assert.equal(planResult.taskId, taskId)
    assert.equal(planResult.sourcePath, remoteJsonl)
    assert.ok(fs.existsSync(path.join(output, planResult.attemptPath, 'stdout.log')))
    await req('change', { field: 'append', value: planRows })
    await sync()
    await req('workspace', { op: 'stop' })
    const info = await req('flow', { op: 'inspectTask', taskId })
    assert.equal(info.offline, true, '停止 SSH 后 inspectTask 应 offline')
    assert.ok(info.items.every((x) => x.remote === ''), '离线镜像 item.remote 应为空')
    const item = info.items.find((x) => x.relative === 'results/runs.csv')
    assert.ok(item && item.name === 'runs.csv' && item.sourcePath === remoteRuns, '镜像 item 应保留逻辑来源')
    assert.notEqual(item.path, v1Path)
    assert.equal(fs.readFileSync(item.path, 'utf8'), newText, '离线最新版本应可用')
    const planMirror = info.items.find((x) => x.sourcePath === remoteJsonl)
    assert.ok(planMirror, '离线镜像应能找到方案结果')
    const repeated = await req('workspace', { op: 'results', file: planMirror.path, remote: '', taskId })
    assert.equal(repeated[0].source, planResult.source)
    assert.equal(repeated[0].sourceHash, planResult.sourceHash)
    const imported = (await req('change', { field: 'append', value: repeated })).project.runs
    assert.equal(imported.filter((run) => run.studyId === study.id).length, 1)
    const st2 = await req('state')
    const oldRun = st2.project.runs.find((r) => r.taskId === taskId && r.sourceHash === h1)
    assert.ok(oldRun, '旧版导入记录应保留')
    const taskNow = st2.project.tasks.find((t) => t.id === taskId)
    assert.ok(hasStale(oldRun) || hasStale(taskNow) || hasStale(info), '同步新版后旧版应标记 stale')
    assert.ok(histories([st2.project, taskNow, info, s3, s4]).some((x) => x.length === 2), '应保留两版历史')
    const newRows = await req('workspace', { op: 'results', file: item.path, remote: '', taskId })
    assert.ok(newRows.length >= 2)
    assert.ok(newRows.every((r) => r.taskId === taskId && r.sourceHash === h2 && r.sourcePath === remoteRuns), '离线导入应由镜像索引推断来源与哈希')
    assert.ok(newRows.every((r) => r.source === oldRows[0].source), '离线与在线来源标识应一致')
    await req('change', { field: 'append', value: newRows })
    const final = await req('state')
    const added = final.project.runs.filter((r) => r.taskId === taskId && r.sourceHash === h2)
    assert.ok(added.length >= newRows.length, 'change 应追加结果')
    const full = added.find((r) => r.method === 'Full' && r.dataset === 'Cora' && String(r.seed) === '1')
    assert.ok(full && metricValues(full).some((v) => Number(v) === 0.91), '应保留 ACC=0.91 指标')
    const mirrorPath = s4.mirror || s3.mirror || mirror
    const report = '# R01 远程实验报告\n\n- ACC: 0.91\n- 版本: v2\n'
    await req('workspace', { op: 'saveNote', file: mirrorPath, name: 'report.md', text: report })
    assert.equal(fs.readFileSync(path.join(mirrorPath, 'report.md'), 'utf8'), report, 'Markdown 报告应写入镜像')
    assert.deepEqual(errors, [])
    console.log('OK remote-workflow', work, mirrorPath)
  } catch (e) {
    console.error(e)
    process.exitCode = 1
  } finally {
    if (app) await app.close().catch(() => {})
    server.kill()
  }
})()
