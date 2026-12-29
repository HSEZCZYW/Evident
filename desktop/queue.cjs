const { spawn, execFile } = require('node:child_process')
const path = require('node:path')
const os = require('node:os')
const {
  readFileSync, writeFileSync, mkdirSync, existsSync, openSync, closeSync,
} = require('node:fs')
const { dirname } = path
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
    // 提交事务提交后再启动，避免在调用方事务内切换到 running 或启动子进程。
    if (this.store.db && this.store.db.isTransaction) {
      setImmediate(() => {
        if (this.closing) return
        this.update(id)
        this.next()
      })
    } else {
      this.update(id)
      this.next()
    }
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
  attemptRoot() {
    const dbPath = typeof this.store.path === 'string' && this.store.path && this.store.path !== ':memory:'
      ? this.store.path
      : path.join(os.tmpdir(), 'evident-memory')
    return path.join(path.dirname(dbPath), 'attempts')
  }
  createAttempt(job) {
    const base = path.join(this.attemptRoot(), String(job.project || 'project'), String(job.id))
    let dir = base
    let n = 1
    while (existsSync(dir)) dir = base + '-' + (++n)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  async execute(job) {
    const { script, method, dataset, seed, params, project } = job
    let attemptDir = ''
    let stdout = ''
    let stderr = ''
    let command = ''
    try {
      if (job.status === 'cancelled' || this.store.jobCancelRequested(job.id)) {
        job.status = 'cancelled'
        return
      }
      // 每次执行尝试使用独立输出目录，保留日志与失败证据，不覆盖历史尝试。
      attemptDir = this.createAttempt(job)
      job.attemptPath = attemptDir
      job.attempt = Number.isInteger(job.attempt) ? job.attempt + 1 : 1
      writeFileSync(path.join(attemptDir, 'meta.json'), JSON.stringify({
        id: job.id, project: job.project, taskId: job.taskId || '', studyId: job.studyId || '',
        dataset, method, seed: String(seed), params: params || {}, script: script || '',
        version: job.version || null, startedAt: stamp(),
      }, null, 2))
      let result
      if (job.builtin) {
        result = synthetic(method, dataset, seed)
        command = result.command
      }
      else {
        if (sha(readFileSync(script)) !== job.version) throw Error('脚本在排队期间发生变化，请重新提交')
        const args = [
          '-u',
          script,
          '--seed',
          seed,
          ...Object.entries(params).flatMap(([k, v]) => ['--' + k, String(v)]),
        ]
        command = ['python', ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')
        const stdoutFile = path.join(attemptDir, 'stdout.log')
        const stderrFile = path.join(attemptDir, 'stderr.log')
        const outFd = openSync(stdoutFile, 'w')
        let errFd = openSync(stderrFile, 'w')
        const closeFds = () => {
          try { closeSync(outFd) } catch {}
          if (errFd !== null) { try { closeSync(errFd) } catch {}; errFd = null }
        }
        const readLogs = () => {
          try { stdout = readFileSync(stdoutFile, 'utf8').slice(-65536) } catch {}
          try { stderr = readFileSync(stderrFile, 'utf8').slice(-65536) } catch {}
          job.log = (stdout + stderr).slice(-16000)
        }
        const output = await new Promise((resolve, reject) => {
          const child = spawn('python', args, {
            cwd: attemptDir,
            windowsHide: true,
            stdio: ['ignore', outFd, errFd],
            env: {
              ...process.env, PYTHONIOENCODING: 'utf-8',
              EVIDENT_ATTEMPT_DIR: attemptDir, EVIDENT_JOB_ID: job.id, EVIDENT_PROJECT_ID: job.project,
            },
          })
          this.current.child = child
          let settled = false
          const timer = setInterval(() => {
            if (job.status === 'cancelled') return
            readLogs()
            try { this.store.job(job); this.update(project) } catch {}
          }, 500)
          timer.unref()
          child.once('error', (error) => {
            if (settled) return
            settled = true
            clearInterval(timer)
            closeFds()
            readLogs()
            reject(error)
          })
          child.once('close', (code) => {
            if (settled) return
            settled = true
            clearInterval(timer)
            closeFds()
            readLogs()
            if (code === 0) resolve(stdout)
            else {
              const error = Error('进程退出码 ' + code)
              error.exitCode = code
              reject(error)
            }
          })
        })
        if (sha(readFileSync(script)) !== job.version) throw Error('脚本在运行期间发生变化，结果未登记')
        const metrics = checkMetrics(JSON.parse(output.trim().split(/\r?\n/).at(-1)))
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
          raw: output.trim().split(/\r?\n/).at(-1),
          taskId: job.taskId || '',
        })
      }
      if (job.status === 'cancelled') return
      if (job.studyId) result.attemptPath = attemptDir
      result.exitCode = 0
      result.jobId = job.id
      if (job.taskId) result.taskId = job.taskId
      if (job.studyId) result.studyId = job.studyId
      job.exitCode = 0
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
        if (e.exitCode !== undefined) job.exitCode = e.exitCode
        if (attemptDir) {
          try { writeFileSync(path.join(attemptDir, 'error.txt'), (e.message || String(e)) + '\n') } catch {}
        }
      }
    } finally {
      job.finished = stamp()
      if (attemptDir) {
        try {
          writeFileSync(path.join(attemptDir, 'stdout.log'), stdout)
          writeFileSync(path.join(attemptDir, 'stderr.log'), stderr)
          writeFileSync(path.join(attemptDir, 'meta.json'), JSON.stringify({
            id: job.id, project: job.project, taskId: job.taskId || '', studyId: job.studyId || '',
            dataset, method, seed: String(seed), params: params || {}, script: script || '',
            version: job.version || null, status: job.status, error: job.error || '',
            command, attemptPath: attemptDir, finishedAt: job.finished,
          }, null, 2))
        } catch {}
      }
      this.store.transaction(() => {
        this.store.job(job)
        this.store.clearJobCancel(job.id)
      })
      if (job.studyId) {
        try {
          require('./execution-service.cjs').recordCheckpoint(this.store, job.project, job.studyId, { now: Date.now() })
        } catch {}
      }
      this.current = null
      this.update(project)
      this.next()
    }
  }
}
module.exports = { Queue }
