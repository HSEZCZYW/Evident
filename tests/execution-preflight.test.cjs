'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { preflight, PREFLIGHT_STATUS } = require('../desktop/preflight.cjs')
const { Store } = require('../desktop/store.cjs')

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
const NOW = '2026-01-01T00:00:00.000Z'

function fixture({ gpu = false, remote = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-preflight-'))
  const script = path.join(dir, 'train.py')
  fs.writeFileSync(script, 'print("ok")\n')
  const version = sha(fs.readFileSync(script))
  const store = new Store(':memory:')
  const id = store.create('预检合成').id
  store.change(id, { field: 'tasks', value: [{
    id: 't1', title: '合成任务', path: remote ? '/remote/lab' : dir, remote: remote ? 'user@trusted:22' : false, gpu,
  }] })
  const design = {
    title: '预检方案', taskId: 't1', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'D1', seeds: ['1'] }], variants: [{ method: 'Full', params: { weight: 1 } }],
  }
  const saved = store.change(id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
  const bound = remote
    ? (() => {
        const project = store.get(id)
        project.studies = project.studies.map((item) => item.id === saved.id
          ? { ...item, binding: { script: '/remote/lab/train.py', version } } : item)
        store.save(project)
        return project.studies.find((item) => item.id === saved.id)
      })()
    : store.change(id, { field: 'study', value: { op: 'bind', id: saved.id, script, version } }).studies[0]
  return { dir, script, version, store, id, studyId: bound.id, project: store.get(id) }
}

const localProbes = {
  interpreter: () => ({ visible: true, path: 'python', version: '3.12.0' }),
  disk: () => ({ freeBytes: 100 * 1024 * 1024 }),
}

test('本地 CPU 预检通过：不查询 GPU、不推断登录额度、不泄漏环境变量', () => {
  const { store, id, studyId, project, dir, script, version } = fixture()
  process.env.EVIDENT_PREFLIGHT_SECRET = 'top-secret-value'
  try {
    let gpuProbed = false
    const report = preflight(project, {
      studyId, taskId: 't1', authorized: true, now: NOW,
      probes: { ...localProbes, gpu: () => { gpuProbed = true; throw Error('CPU 任务不应查询 GPU') } },
    })
    assert.equal(gpuProbed, false)
    assert.equal(report.status, 'pass')
    assert.equal(report.ok, true)
    const gpu = report.checks.find((item) => item.name === 'gpu')
    assert.equal(gpu.status, 'pass')
    assert.match(gpu.evidence, /CPU/)
    const scriptCheck = report.checks.find((item) => item.name === 'script')
    assert.equal(scriptCheck.status, 'pass')
    for (const check of report.checks) {
      assert.ok(Object.hasOwn(PREFLIGHT_STATUS, check.status))
      assert.ok(check.name && check.checkedAt && check.expiresAt && check.suggestion !== undefined)
    }
    const serialized = JSON.stringify(report)
    assert.equal(serialized.includes('top-secret-value'), false)
    assert.equal(serialized.includes('EVIDENT_PREFLIGHT_SECRET'), false)
    // 仅安装/可执行可见不能推断登录与额度。
    const caps = preflight(project, {
      studyId, taskId: 't1', authorized: true, now: NOW, probes: localProbes,
      capabilities: [{ name: 'model-x', executableVisible: true, observedAt: NOW, expiresAt: '2026-01-01T01:00:00.000Z' }],
    }).capabilities
    assert.equal(caps[0].status, 'unknown')
    assert.equal(caps[0].credentialUsable, null)
    assert.equal(caps[0].lastSuccessAt, null)
    assert.equal(JSON.stringify(caps).includes('token'), false)
  } finally {
    delete process.env.EVIDENT_PREFLIGHT_SECRET
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('解释器缺失、路径变化、版本漂移、数据缺失、输出冲突与无权限均阻断', () => {
  const { store, id, studyId, project, dir, script, version } = fixture()
  try {
    const missingInterp = preflight(project, { studyId, taskId: 't1', now: NOW, probes: { interpreter: false, disk: localProbes.disk } })
    assert.equal(missingInterp.checks.find((item) => item.name === 'interpreter').status, 'block')
    assert.equal(missingInterp.ok, false)

    const moved = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      expectedTaskPath: path.join(dir, 'other'), expectedScriptPath: path.join(dir, 'other.py'),
    })
    assert.equal(moved.checks.find((item) => item.name === 'task-path').status, 'block')
    assert.equal(moved.checks.find((item) => item.name === 'script').status, 'block')

    const missingData = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      dataPaths: [path.join(dir, 'no-such-data.csv')],
    })
    assert.equal(missingData.checks.find((item) => item.name === 'data').status, 'block')

    const conflict = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      reservedOutputs: [script],
    })
    assert.equal(conflict.checks.find((item) => item.name === 'output-conflict').status, 'block')

    const denied = preflight(project, { studyId, taskId: 't1', now: NOW, authorized: false, probes: localProbes })
    assert.equal(denied.checks.find((item) => item.name === 'permission').status, 'block')

    const staleDisk = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: { interpreter: localProbes.interpreter, disk: () => ({ available: false }) },
    })
    assert.equal(staleDisk.checks.find((item) => item.name === 'disk').status, 'unknown')
    assert.equal(staleDisk.ok, false)

    fs.writeFileSync(script, 'print("changed")\n')
    assert.notEqual(sha(fs.readFileSync(script)), version)
    const drifted = preflight(project, { studyId, taskId: 't1', now: NOW, probes: localProbes })
    assert.equal(drifted.checks.find((item) => item.name === 'script').status, 'block')
    assert.match(drifted.checks.find((item) => item.name === 'script').evidence, /版本漂移/)
  } finally {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('重复锁只读阻断且不清理；能力区分通过/警告/阻塞/未知与过期', () => {
  const { store, id, studyId, project, dir } = fixture()
  try {
    const lockFile = path.join(dir, 'running.lock')
    fs.writeFileSync(lockFile, 'other-process')
    const locked = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes, lockPaths: [lockFile],
    })
    assert.equal(locked.checks.find((item) => item.name === 'locks').status, 'block')
    assert.equal(fs.existsSync(lockFile), true, '预检不得清理未知锁')
    assert.match(locked.checks.find((item) => item.name === 'locks').evidence, /不自动清理/)

    const dupJobs = [
      { id: 'j1', taskId: 't1', dataset: 'D1', method: 'Full', seed: '1', status: 'running' },
      { id: 'j2', taskId: 't1', dataset: 'D1', method: 'Full', seed: '1', status: 'running' },
    ]
    const duplicated = preflight(project, { studyId, taskId: 't1', now: NOW, probes: localProbes, jobs: dupJobs })
    assert.equal(duplicated.checks.find((item) => item.name === 'locks').status, 'block')

    const capabilityReport = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes, authorized: true,
      capabilities: [
        { name: 'ok', executableVisible: true, credentialUsable: true, toolSupported: true, authorized: true, lastSuccessAt: NOW, observedAt: NOW, expiresAt: '2026-01-01T01:00:00.000Z' },
        { name: 'no-credential', executableVisible: true, credentialUsable: false, toolSupported: true, authorized: true, observedAt: NOW },
        { name: 'no-success-yet', executableVisible: true, credentialUsable: true, toolSupported: true, authorized: true, observedAt: NOW, expiresAt: '2026-01-01T01:00:00.000Z' },
        { name: 'stale', executableVisible: true, credentialUsable: true, toolSupported: true, authorized: true, lastSuccessAt: '2025-12-31T00:00:00.000Z', observedAt: '2025-12-31T00:00:00.000Z', expiresAt: '2025-12-31T01:00:00.000Z' },
      ],
    })
    const byName = Object.fromEntries(capabilityReport.capabilities.map((item) => [item.name, item]))
    assert.equal(byName.ok.status, 'pass')
    assert.equal(byName['no-credential'].status, 'block')
    assert.equal(byName['no-success-yet'].status, 'warn')
    assert.equal(byName.stale.status, 'unknown')
    assert.match(byName.stale.evidence, /过期/)
    for (const cap of capabilityReport.capabilities) {
      assert.ok(Object.hasOwn(PREFLIGHT_STATUS, cap.status))
      assert.ok(cap.observedAt && cap.expiresAt)
    }
  } finally {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('GPU 仅 GPU 任务检查：缺失未知、显存不足阻断、占用警告且不终止进程', () => {
  const { store, id, studyId, project, dir } = fixture({ gpu: true })
  try {
    const unknown = preflight(project, { studyId, taskId: 't1', now: NOW, probes: localProbes })
    const gpuUnknown = unknown.checks.find((item) => item.name === 'gpu')
    assert.equal(gpuUnknown.status, 'unknown')
    assert.match(gpuUnknown.evidence, /尚未观测/)
    assert.equal(unknown.ok, false)

    const observed = { checkedAt: NOW, available: true, devices: [
      { index: 0, totalMemoryMb: 8000, freeMemoryMb: 2000, usedMemoryMb: 6000, occupied: true, processes: [{ pid: 99 }] },
    ] }
    const lowMemory = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes, gpu: observed, device: '0', requiredVramMb: 4000,
    })
    assert.equal(lowMemory.checks.find((item) => item.name === 'gpu').status, 'block')
    const occupied = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes, gpu: observed, device: '0', requiredVramMb: 1000,
    })
    assert.equal(occupied.checks.find((item) => item.name === 'gpu').status, 'warn')
    assert.match(occupied.checks.find((item) => item.name === 'gpu').suggestion, /不自动终止/)

    const staleGpu = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      gpu: { ...observed, checkedAt: '2025-12-31T23:00:00.000Z' }, device: '0', requiredVramMb: 1000,
    })
    assert.equal(staleGpu.checks.find((item) => item.name === 'gpu').status, 'unknown')

    const tooMany = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes, gpu: { ...observed, checkedAt: NOW }, device: '1', requiredVramMb: 1000,
    })
    assert.equal(tooMany.checks.find((item) => item.name === 'gpu').status, 'block')
  } finally {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('远端离线/陈旧/未授权/主机不符均不会被当作通过；陈旧观测和漂移可识别', () => {
  const { store, id, studyId, project, dir, version } = fixture({ remote: true })
  try {
    const offline = preflight(project, { studyId, taskId: 't1', now: NOW, probes: localProbes })
    assert.equal(offline.status, 'unknown')
    assert.equal(offline.ok, false)
    assert.equal(offline.checks.find((item) => item.name === 'remote-connection').status, 'unknown')
    assert.equal(offline.checks.find((item) => item.name === 'remote-directory').status, 'unknown')

    const baseObs = {
      authorized: true, trusted: true, connected: true, observedAt: NOW,
      hostFingerprint: 'SHA256:trusted', directory: '/remote/lab', directoryExists: true,
      runtimeAvailable: true, interpreter: '/usr/bin/python3', scriptVersion: version,
      processesKnown: true, processes: [], logsAvailable: true,
      artifactsMissing: [], artifactConflict: false,
    }
    const ok = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes, authorized: true,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: baseObs },
    })
    assert.equal(ok.status, 'pass')
    assert.equal(ok.checks.find((item) => item.name === 'remote-process').status, 'pass')

    const stale = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: { ...baseObs, observedAt: '2025-12-31T22:00:00.000Z' } },
    })
    assert.equal(stale.checks.find((item) => item.name === 'remote-connection').status, 'unknown')
    assert.match(stale.checks.find((item) => item.name === 'remote-connection').evidence, /过期/)
    assert.equal(stale.ok, false)

    const unauth = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: { ...baseObs, authorized: false } },
    })
    assert.equal(unauth.checks.find((item) => item.name === 'remote-connection').status, 'block')

    const wrongHost = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: { ...baseObs, hostFingerprint: 'SHA256:other' } },
    })
    assert.equal(wrongHost.checks.find((item) => item.name === 'remote-host').status, 'block')

    const unknownProcess = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: { ...baseObs, processesKnown: false } },
    })
    assert.equal(unknownProcess.checks.find((item) => item.name === 'remote-process').status, 'unknown')
    assert.match(unknownProcess.checks.find((item) => item.name === 'remote-process').evidence, /不得当作缺失/)

    const remoteDrift = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: { ...baseObs, scriptVersion: 'b'.repeat(64) } },
    })
    assert.equal(remoteDrift.checks.find((item) => item.name === 'remote-script').status, 'block')

    const remoteDir = preflight(project, {
      studyId, taskId: 't1', now: NOW, probes: localProbes,
      trustedHostFingerprint: 'SHA256:trusted', remote: { t1: { ...baseObs, directory: '/remote/other' } },
    })
    assert.equal(remoteDir.checks.find((item) => item.name === 'remote-directory').status, 'block')
  } finally {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
