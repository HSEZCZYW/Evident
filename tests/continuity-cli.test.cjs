const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store, record } = require('../desktop/store.cjs')
const { main } = require('../bin/evident.cjs')

async function invoke(args, dbPath) {
  const out = []
  const err = []
  const stdoutWrite = process.stdout.write
  const stderrWrite = process.stderr.write
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return stdoutWrite.call(process.stdout, chunk, ...rest)
    out.push(chunk)
    return true
  }
  process.stderr.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return stderrWrite.call(process.stderr, chunk, ...rest)
    err.push(chunk)
    return true
  }
  let status
  try {
    status = await main([...args, '--db', dbPath])
  } finally {
    process.stdout.write = stdoutWrite
    process.stderr.write = stderrWrite
  }
  const stdout = out.join('')
  const stderr = err.join('')
  let json = null
  try { json = JSON.parse(stdout) } catch {}
  return { status, stdout, stderr, json }
}

async function cli(args, dbPath, expected = 0) {
  const result = await invoke([...args, '--json'], dbPath)
  assert.equal(result.status, expected, result.stdout + result.stderr)
  assert.equal(result.json?.ok, expected === 0, result.stdout)
  return result.json
}

async function raw(args, dbPath) {
  return invoke([...args, '--json'], dbPath)
}

test('CLI 注册 0.9 接续命令并拒绝越权选项', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-continuity-offline-'))
  try {
    const missing = path.join(work, 'missing.sqlite')
    const caps = await cli(['capabilities'], missing)
    const byName = new Map(caps.data.commands.map((command) => [command.name, command]))
    for (const name of ['memory list', 'memory add', 'memory remove', 'checkpoint save', 'checkpoint remove', 'handoff show']) {
      assert.ok(byName.has(name), '缺少命令：' + name)
    }
    for (const name of ['memory list', 'handoff show']) {
      assert.equal(byName.get(name).mutates, false)
      assert.equal(byName.get(name).requiresApply, false)
    }
    for (const name of ['memory add', 'memory remove', 'checkpoint save', 'checkpoint remove']) {
      assert.equal(byName.get(name).mutates, true)
      assert.equal(byName.get(name).requiresApply, true)
    }

    for (const extra of [['--source', 'user'], ['--state', 'x'], ['--permission', 'all']]) {
      const rejected = await raw(['memory', 'add', '--text', 'x', '--action', 'resume', '--kind', 'note', ...extra], missing)
      assert.equal(rejected.status, 2)
      assert.equal(rejected.json.error.code, 'USAGE')
    }
    const readOnlyApply = await raw(['memory', 'list', '--apply'], missing)
    assert.equal(readOnlyApply.status, 2)
    assert.equal(readOnlyApply.json.error.code, 'USAGE')
    const handoffApply = await raw(['handoff', 'show', '--task', 't', '--study', 's', '--apply'], missing)
    assert.equal(handoffApply.status, 2)
    assert.equal(handoffApply.json.error.code, 'USAGE')

    const localDb = path.join(work, 'local.sqlite')
    const seed = new Store(localDb, { recoverJobs: false })
    seed.create('本地校验')
    seed.close()
    const badAction = await raw(['memory', 'add', '--text', 'x', '--action', 'invalid', '--kind', 'note'], localDb)
    assert.equal(badAction.status, 2)
    assert.match(badAction.json.error.message, /--action/)
    const badKind = await raw(['memory', 'add', '--text', 'x', '--action', 'resume', '--kind', 'invalid'], localDb)
    assert.equal(badKind.status, 2)
    assert.match(badKind.json.error.message, /--kind/)
    const longText = await raw(['memory', 'add', '--text', '长'.repeat(501), '--action', 'resume', '--kind', 'note'], localDb)
    assert.equal(longText.status, 2)
    assert.match(longText.json.error.message, /500/)
    const badTask = await raw(['memory', 'add', '--task', 'missing-task', '--text', 'x', '--action', 'resume', '--kind', 'note'], localDb)
    assert.equal(badTask.status, 1)
    assert.equal(badTask.json.error.code, 'NOT_FOUND')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('记忆与续接 CLI 使用合成临时库完成预览、写入、跨项目隔离、阻止分享和重启持久化', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-continuity-cli-'))
  const dbPath = path.join(work, 'research.sqlite')
  let seed = null
  try {
    seed = new Store(dbPath, { recoverJobs: false })
    const projectA = seed.create('甲项目')
    const taskA = record({ title: '甲任务', path: work, remote: '' })
    const taskA2 = record({ title: '甲任务二', path: work, remote: '' })
    projectA.tasks = [taskA, taskA2]
    seed.save(projectA)
    seed.change(projectA.id, {
      field: 'study',
      value: {
        op: 'add',
        study: {
          title: '甲方案', taskId: taskA.id, kind: 'custom', datasetArgument: '',
          datasets: [{ name: 'D1', seeds: ['1'] }], variants: [{ method: 'Full', params: { lr: 1 } }],
        },
      },
    })
    const studyId = seed.get(projectA.id).studies[0].id
    const version = 'a'.repeat(64)
    seed.change(projectA.id, {
      field: 'study',
      value: { op: 'bind', id: studyId, script: path.join(work, 'train.py'), version },
    })
    const studyA = seed.get(projectA.id).studies[0]
    const runA = record({
      taskId: taskA.id, studyId: studyA.id, dataset: 'D1', method: 'Full', seed: '1',
      metrics: { ACC: 0.8 }, params: { lr: 1 }, version,
    })
    const jobA = record({
      project: projectA.id, status: 'done', method: 'Full', dataset: 'D1', seed: '1',
      builtin: false, script: path.join(work, 'train.py'), taskId: taskA.id, studyId: studyA.id,
      version, params: { lr: 1 },
    })
    const withRun = seed.get(projectA.id)
    withRun.runs = [runA]
    seed.save(withRun)
    seed.job(jobA)

    const projectB = seed.create('乙项目')
    const taskB = record({ title: '乙任务', path: work, remote: '' })
    projectB.tasks = [taskB]
    seed.save(projectB)
    seed.change(projectB.id, {
      field: 'study',
      value: {
        op: 'add',
        study: {
          title: '乙方案', taskId: taskB.id, kind: 'custom', datasetArgument: '',
          datasets: [{ name: 'D2', seeds: ['1'] }], variants: [{ method: 'Full', params: {} }],
        },
      },
    })
    const studyB = seed.get(projectB.id).studies[0]
    seed.close()
    seed = null

    const state = { projectRule: null, taskRule: null, reportRule: null, blockRule: null, checkpoint: null }

    await t.test('写命令默认只预览，预览不改库且拒绝非法任务范围', async () => {
      const addArgs = ['memory', 'add', '--text', '续跑前核对种子覆盖', '--action', 'resume', '--kind', 'note', projectA.id]
      const preview = await cli(addArgs, dbPath)
      assert.equal(preview.readOnly, true)
      assert.equal(preview.data.applied, false)
      assert.equal(preview.data.action.op, 'addRule')
      const empty = await cli(['memory', 'list', projectA.id], dbPath)
      assert.equal(empty.readOnly, true)
      assert.deepEqual(empty.data.rules, [])
      assert.deepEqual(empty.data.checkpoints, [])

      const badTask = await raw(['memory', 'add', '--task', 'missing-task', '--text', 'x', '--action', 'resume', '--kind', 'note', projectA.id], dbPath)
      assert.notEqual(badTask.status, 0)
      assert.equal(badTask.json.ok, false)
      assert.equal(badTask.json.error.code, 'NOT_FOUND')
      assert.deepEqual((await cli(['memory', 'list', projectA.id], dbPath)).data.rules, [])
    })

    await t.test('添加、按最新在前读取、筛选适用规则并预览后删除', async () => {
      const projectRule = (await cli(['memory', 'add', '--text', '续跑前核对种子覆盖', '--action', 'resume', '--kind', 'note', projectA.id, '--apply'], dbPath)).data.rule
      assert.equal(projectRule.taskId, '')
      assert.equal(projectRule.text, '续跑前核对种子覆盖')
      assert.equal(projectRule.action, 'resume')
      assert.equal(projectRule.kind, 'note')
      assert.equal(projectRule.source, 'user')
      assert.ok(projectRule.id && projectRule.at)
      state.projectRule = projectRule

      const reportRule = (await cli(['memory', 'add', '--text', '报告前复核图表', '--action', 'report', '--kind', 'note', projectA.id, '--apply'], dbPath)).data.rule
      state.reportRule = reportRule
      const taskRule = (await cli(['memory', 'add', '--task', taskA.id, '--text', '只恢复该任务', '--action', 'resume', '--kind', 'note', projectA.id, '--apply'], dbPath)).data.rule
      assert.equal(taskRule.taskId, taskA.id)
      assert.equal(taskRule.source, 'user')
      state.taskRule = taskRule

      const listed = await cli(['memory', 'list', projectA.id], dbPath)
      assert.deepEqual(listed.data.rules.map((rule) => rule.id), [taskRule.id, reportRule.id, projectRule.id])
      const applicable = await cli(['memory', 'list', '--task', taskA.id, '--action', 'resume', projectA.id], dbPath)
      assert.deepEqual(applicable.data.active.rules.map((rule) => rule.id).sort(), [projectRule.id, taskRule.id].sort())

      const removePreview = await cli(['memory', 'remove', '--id', reportRule.id, projectA.id], dbPath)
      assert.equal(removePreview.data.applied, false)
      assert.equal((await cli(['memory', 'list', projectA.id], dbPath)).data.rules.length, 3)
      const removed = await cli(['memory', 'remove', '--id', reportRule.id, projectA.id, '--apply'], dbPath)
      assert.equal(removed.readOnly, false)
      assert.equal(removed.data.applied, true)
      assert.equal(removed.data.removed.id, reportRule.id)
      const afterRemove = await cli(['memory', 'list', projectA.id], dbPath)
      assert.equal(afterRemove.data.rules.length, 2)
      assert.ok(!afterRemove.data.rules.some((rule) => rule.id === reportRule.id))

      const missing = await raw(['memory', 'remove', '--id', 'missing-rule', projectA.id], dbPath)
      assert.notEqual(missing.status, 0)
      assert.equal(missing.json.error.code, 'NOT_FOUND')
    })

    await t.test('检查点保存预览、写入与非法范围拒绝', async () => {
      const cpFlags = ['checkpoint', 'save', '--task', taskA.id, '--study', studyA.id, '--goal', '完成剩余种子', '--next', '补跑失败项', '--reason', '环境已修复']
      const preview = await cli([...cpFlags, projectA.id], dbPath)
      assert.equal(preview.data.applied, false)
      assert.equal((await cli(['memory', 'list', projectA.id], dbPath)).data.checkpoints.length, 0)

      const noReason = await cli(['checkpoint', 'save', '--task', taskA.id, '--study', studyA.id, '--goal', '空说明', '--next', '无', projectA.id], dbPath)
      assert.equal(noReason.data.applied, false)
      assert.equal(noReason.data.checkpoint.reason, '')

      const saved = await cli([...cpFlags, projectA.id, '--apply'], dbPath)
      assert.equal(saved.data.applied, true)
      const checkpoint = saved.data.checkpoint
      assert.equal(checkpoint.taskId, taskA.id)
      assert.equal(checkpoint.studyId, studyA.id)
      assert.equal(checkpoint.goal, '完成剩余种子')
      assert.equal(checkpoint.next, '补跑失败项')
      assert.equal(checkpoint.reason, '环境已修复')
      assert.ok(checkpoint.id && checkpoint.at)
      assert.ok(Object.hasOwn(checkpoint, 'signature'))
      state.checkpoint = checkpoint

      for (const args of [
        ['checkpoint', 'save', '--task', 'missing-task', '--study', studyA.id, '--goal', 'g', '--next', 'n', '--reason', 'r', projectA.id],
        ['checkpoint', 'save', '--task', taskA.id, '--study', 'missing-study', '--goal', 'g', '--next', 'n', '--reason', 'r', projectA.id],
        ['checkpoint', 'save', '--task', taskA2.id, '--study', studyA.id, '--goal', 'g', '--next', 'n', '--reason', 'r', projectA.id],
        ['checkpoint', 'save', '--task', taskA.id, '--study', studyA.id, '--goal', 'g'.repeat(301), '--next', 'n', '--reason', 'r', projectA.id],
        ['checkpoint', 'save', '--task', taskA.id, '--study', studyA.id, '--goal', 'g', '--next', 'n'.repeat(301), '--reason', 'r', projectA.id],
        ['checkpoint', 'save', '--task', taskA.id, '--study', studyA.id, '--goal', 'g', '--next', 'n', '--reason', 'r'.repeat(201), projectA.id],
      ]) {
        const rejected = await raw(args, dbPath)
        assert.notEqual(rejected.status, 0)
        assert.equal(rejected.json.ok, false)
      }
      const listed = await cli(['memory', 'list', projectA.id], dbPath)
      assert.equal(listed.data.checkpoints.length, 1)
      assert.equal(listed.data.checkpoints[0].id, checkpoint.id)
    })

    await t.test('跨项目数据、任务和方案范围相互隔离', async () => {
      const other = await cli(['memory', 'list', projectB.id], dbPath)
      assert.deepEqual(other.data.rules, [])
      assert.deepEqual(other.data.checkpoints, [])

      const bRule = (await cli(['memory', 'add', '--text', '乙项目记忆', '--action', 'all', '--kind', 'note', projectB.id, '--apply'], dbPath)).data.rule
      assert.equal(bRule.taskId, '')
      const aList = await cli(['memory', 'list', projectA.id], dbPath)
      assert.equal(aList.data.rules.length, 2)
      assert.equal(aList.data.checkpoints.length, 1)
      const bList = await cli(['memory', 'list', projectB.id], dbPath)
      assert.equal(bList.data.rules.length, 1)
      assert.equal(bList.data.checkpoints.length, 0)

      const cpFlagsA = ['checkpoint', 'save', '--task', taskA.id, '--study', studyA.id, '--goal', '越界', '--next', '不应写入', '--reason', '测试']
      const wrongProject = await raw([...cpFlagsA, projectB.id], dbPath)
      assert.notEqual(wrongProject.status, 0)
      assert.equal(wrongProject.json.ok, false)
      const wrongProject2 = await raw(['checkpoint', 'save', '--task', taskB.id, '--study', studyB.id, '--goal', '越界', '--next', '不应写入', '--reason', '测试', projectA.id], dbPath)
      assert.notEqual(wrongProject2.status, 0)
      assert.equal((await cli(['memory', 'list', projectA.id], dbPath)).data.checkpoints.length, 1)
      assert.equal((await cli(['memory', 'list', projectB.id], dbPath)).data.checkpoints.length, 0)

      const crossHandoff = await raw(['handoff', 'show', '--task', taskA.id, '--study', studyA.id, projectB.id], dbPath)
      assert.notEqual(crossHandoff.status, 0)
      assert.equal(crossHandoff.json.ok, false)
      const mismatchHandoff = await raw(['handoff', 'show', '--task', taskA2.id, '--study', studyA.id, projectA.id], dbPath)
      assert.notEqual(mismatchHandoff.status, 0)
      assert.equal(mismatchHandoff.json.ok, false)
    })

    await t.test('阻止分享时不输出交接内容，解除阻止后输出进度与安全卡片并持久化', async () => {
      const blockRule = (await cli(['memory', 'add', '--text', '禁止外发交接卡', '--action', 'handoff', '--kind', 'block', projectA.id, '--apply'], dbPath)).data.rule
      assert.equal(blockRule.kind, 'block')
      assert.equal(blockRule.source, 'user')
      state.blockRule = blockRule

      const blockedJson = await raw(['handoff', 'show', '--task', taskA.id, '--study', studyA.id, projectA.id], dbPath)
      assert.notEqual(blockedJson.status, 0)
      assert.equal(blockedJson.json.ok, false)
      assert.equal(blockedJson.json.error.code, 'HANDOFF_BLOCKED')
      assert.equal(blockedJson.json.data, undefined)
      assert.equal(blockedJson.json.error.details.canShare, false)
      assert.ok(Array.isArray(blockedJson.json.error.details.blocked))
      assert.ok(blockedJson.json.error.details.blocked.length > 0)
      assert.ok(!JSON.stringify(blockedJson.json).includes('续跑前核对种子覆盖'))

      const blockedText = await invoke(['handoff', 'show', '--task', taskA.id, '--study', studyA.id, projectA.id], dbPath)
      assert.notEqual(blockedText.status, 0)
      assert.equal(blockedText.stdout.trim(), '')
      assert.match(blockedText.stderr, /当前续接被阻止/)

      await cli(['memory', 'remove', '--id', blockRule.id, projectA.id, '--apply'], dbPath)
      const handoffResult = await cli(['handoff', 'show', '--task', taskA.id, '--study', studyA.id, projectA.id], dbPath)
      assert.equal(handoffResult.readOnly, true)
      const handoff = handoffResult.data
      assert.equal(handoff.projectId, projectA.id)
      assert.equal(handoff.taskId, taskA.id)
      assert.equal(handoff.studyId, studyA.id)
      assert.equal(handoff.taskTitle, '甲任务')
      assert.equal(handoff.studyTitle, '甲方案')
      assert.ok(Object.hasOwn(handoff, 'remote'))
      assert.equal(handoff.canShare, true)
      assert.equal(typeof handoff.markdown, 'string')
      assert.ok(handoff.markdown.trim().length > 0)
      assert.match(handoff.markdown, /[\u4e00-\u9fff]/)
      assert.ok(Array.isArray(handoff.rows))
      assert.equal(handoff.rows.length, 1)
      const row = handoff.rows[0]
      for (const key of ['dataset', 'method', 'seed', 'status', 'resultId', 'jobId']) assert.ok(Object.hasOwn(row, key), '缺少逐项字段：' + key)
      assert.equal(row.dataset, 'D1')
      assert.equal(row.method, 'Full')
      assert.equal(row.seed, '1')
      assert.equal(row.status, 'done')
      assert.equal(row.resultId, runA.id)
      assert.equal(row.jobId, jobA.id)
      assert.equal(handoff.counts.done, 1)
      assert.ok(Array.isArray(handoff.rules))
      assert.deepEqual(handoff.rules.map((rule) => rule.id).sort(), [state.projectRule.id, state.taskRule.id].sort())
      assert.ok(!handoff.rules.some((rule) => rule.action === 'report'))
      assert.ok(handoff.checkpoint)
      assert.equal(handoff.checkpoint.id, state.checkpoint.id)
      assert.equal(handoff.stale, false)
      assert.equal(typeof handoff.signature, 'string')
      assert.ok(Array.isArray(handoff.blocked))

      const handoffText = await invoke(['handoff', 'show', '--task', taskA.id, '--study', studyA.id, projectA.id], dbPath)
      assert.equal(handoffText.status, 0)
      assert.equal(handoffText.stdout, handoff.markdown.replace(/\n?$/, '\n'))

      const reopened = new Store(dbPath, { recoverJobs: false })
      let stored
      try {
        const continuity = require('../desktop/continuity.mjs')
        stored = continuity.continuityState(reopened.get(projectA.id))
      } finally {
        reopened.close()
      }
      assert.deepEqual(stored.rules.map((rule) => rule.id), [state.taskRule.id, state.projectRule.id])
      assert.deepEqual(stored.checkpoints.map((checkpoint) => checkpoint.id), [state.checkpoint.id])
      const persisted = await cli(['memory', 'list', projectA.id], dbPath)
      assert.deepEqual(persisted.data.rules.map((rule) => rule.id), [state.taskRule.id, state.projectRule.id])
      assert.deepEqual(persisted.data.checkpoints.map((checkpoint) => checkpoint.id), [state.checkpoint.id])
    })
  } finally {
    if (seed) {
      try { seed.close() } catch {}
    }
    fs.rmSync(work, { recursive: true, force: true })
  }
})
