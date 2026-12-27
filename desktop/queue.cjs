const { spawn, execFile } = require('node:child_process')
const { dirname } = require('node:path')
const { readFileSync } = require('node:fs')
const { checkMetrics } = require('./domain.mjs')
const { record, stamp, synthetic, sha } = require('./store.cjs')

class Queue {
  constructor(store, update, { cliPid } = {}) {
    this.store = store
    this.update = update
    this.cliPid = cliPid
    this.waiting = []
    this.current = null
  }
  enqueue(id, items) {
    this.store.get(id)
    if (!items.length || items.length > 100) throw Error('每批支持 1 到 100 个任务')
    const versions = new Map()
    const batch = items.map((item) => {
      const { script, method, dataset, seed, params, builtin, taskId, studyId, expectedVersion } = item
      if (!method?.trim() || !dataset?.trim() || !/^\d{1,9}$/.test(seed))
        throw Error('请填写方法、数据集和非负整数种子')
      if (!builtin && !versions.has(script)) versions.set(script, sha(readFileSync(script)))
      const version = builtin ? null : versions.get(script)
      if (expectedVersion && version !== expectedVersion) throw Error('脚本内容已变化，请重新核对实验方案')
      return record({
        project: id,
        script,
        method,
        dataset,
        seed: String(seed),
        params,
        builtin,
        version,
        taskId: taskId || '',
        ...(studyId ? { studyId } : {}),
        ...(this.cliPid ? { cliPid: this.cliPid } : {}),
        status: 'pending',
        log: '',
      })
    })
    this.store.transaction(() => batch.forEach((j) => this.store.job(j)))
    this.waiting.push(...batch)
    if (!this.cancelTimer) {
      this.cancelTimer = setInterval(() => {
        for (const { id } of [...this.waiting, ...(this.current ? [this.current.job] : [])])
          if (this.store.jobCancelRequested(id)) this.stop(id)
      }, 300)
      this.cancelTimer.unref()
    }
    this.update(id)
    this.next()
    return batch.map((job) => job.id)
  }
  stop(id) {
    const i = this.waiting.findIndex((j) => j.id === id)
    if (i >= 0) {
      const [job] = this.waiting.splice(i, 1)
      job.status = 'cancelled'
      this.store.transaction(() => {
        this.store.job(job)
        this.store.clearJobCancel(id)
      })
      this.update(job.project)
    } else if (this.current?.job.id === id && this.current.job.status !== 'cancelled') {
      const { job, child } = this.current
      job.status = 'cancelled'
      if (child?.pid) {
        if (process.platform === 'win32')
          execFile(
            'taskkill.exe',
            ['/pid', String(child.pid), '/T', '/F'],
            { windowsHide: true },
            (err) => {
              if (err) child.kill()
            },
          )
        else child.kill()
      }
    }
  }
  next() {
    if (this.current || this.closing) return
    while (this.waiting.length && this.store.jobCancelRequested(this.waiting[0].id))
      this.stop(this.waiting[0].id)
    if (!this.waiting.length) {
      clearInterval(this.cancelTimer)
      this.cancelTimer = null
      return
    }
    const job = this.waiting.shift()
    this.current = { job }
    job.status = 'running'
    job.started = stamp()
    this.store.job(job)
    this.update(job.project)
    setImmediate(() => this.execute(job))
  }
  async execute(job) {
    const { script, method, dataset, seed, params, project } = job
    try {
      if (job.status === 'cancelled' || this.store.jobCancelRequested(job.id)) {
        job.status = 'cancelled'
        return
      }
      let result
      if (job.builtin) result = synthetic(method, dataset, seed)
      else {
        if (sha(readFileSync(script)) !== job.version) throw Error('脚本在排队期间发生变化，请重新提交')
        const args = [
          '-u',
          script,
          '--seed',
          seed,
          ...Object.entries(params).flatMap(([k, v]) => ['--' + k, String(v)]),
        ]
        const command = ['python', ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')
        const stdout = await new Promise((resolve, reject) => {
          const child = spawn('python', args, {
            cwd: dirname(script),
            windowsHide: true,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
          })
          this.current.child = child
          let output = '',
            lastUpdate = 0
          for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8')
            stream.on('data', (s) => {
              if (stream === child.stdout) output = (output + s).slice(-65536)
              job.log = (job.log + s).slice(-16000)
              if (Date.now() - lastUpdate > 600) {
                this.store.job(job)
                this.update(project)
                lastUpdate = Date.now()
              }
            })
          }
          child.once('error', reject)
          child.once('close', (code) =>
            code === 0 ? resolve(output) : reject(Error('进程退出码 ' + code)),
          )
        })
        if (sha(readFileSync(script)) !== job.version) throw Error('脚本在运行期间发生变化，结果未登记')
        const metrics = checkMetrics(JSON.parse(stdout.trim().split(/\r?\n/).at(-1)))
        result = record({
          script,
          method,
          dataset,
          seed,
          params,
          metrics,
          version: job.version,
          command,
          source: script,
          environment: process.platform + ' ' + process.arch,
          raw: stdout.trim().split(/\r?\n/).at(-1),
          taskId: job.taskId || '',
        })
      }
      if (job.status === 'cancelled') return
      result.jobId = job.id
      if (job.taskId) result.taskId = job.taskId
      if (job.studyId) result.studyId = job.studyId
      this.store.transaction(() => {
        if (this.store.jobCancelRequested(job.id)) {
          job.status = 'cancelled'
          return
        }
        this.store.change(project, { field: 'append', value: [result] })
        job.status = 'done'
        job.finished = stamp()
        this.store.job(job)
      })
    } catch (e) {
      if (job.status !== 'cancelled') {
        job.status = 'failed'
        job.error = e.message
      }
    } finally {
      job.finished = stamp()
      this.store.transaction(() => {
        this.store.job(job)
        this.store.clearJobCancel(job.id)
      })
      this.current = null
      this.update(project)
      this.next()
    }
  }
}
module.exports = { Queue }
