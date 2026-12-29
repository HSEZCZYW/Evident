const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

fs.mkdirSync('.local', { recursive: true })
const work = process.env.EVIDENT_TEST_DIR
  ? path.resolve(process.env.EVIDENT_TEST_DIR)
  : fs.mkdtempSync(path.resolve('.local/study-'))
fs.mkdirSync(work, { recursive: true })
const childTmp = path.join(work, 'tmp')
fs.mkdirSync(childTmp, { recursive: true })
const root = path.join(work, 'experiments')
const task = path.join(root, 'DemoTask')
fs.mkdirSync(task, { recursive: true })
const script = path.join(task, 'train.py')
// 跨尝试标记必须显式落在临时测试根目录，不能依赖每次尝试独立的工作目录。
const marker = path.join(work, 'first-failure')
fs.writeFileSync(script, [
  'import argparse, json',
  'from pathlib import Path',
  'p = argparse.ArgumentParser()',
  'p.add_argument("--seed", type=int, required=True)',
  'p.add_argument("--dataset", required=True)',
  'p.add_argument("--weight", type=float, required=True)',
  'a = p.parse_args()',
  'assert a.dataset == "Demo"',
  'marker = Path(' + JSON.stringify(marker) + ')',
  'if a.seed == 2 and a.weight == 0 and not marker.exists():',
  '    marker.touch()',
  '    raise RuntimeError("synthetic first attempt failure")',
  'print(json.dumps({"score": 0.5 + a.weight / 10 + a.seed / 100}))',
].join('\n'))
const packaged = process.argv.includes('--packaged')
;(async () => {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve('release/win-unpacked/Evident.exe') : require('electron'),
    args: packaged ? [] : ['.'],
    env: {
      ...process.env,
      EVIDENT_TEST_DIR: work,
      EVIDENT_DB: process.env.EVIDENT_DB || path.join(work, 'research.sqlite'),
      TMP: childTmp,
      TEMP: childTmp,
      EVIDENT_HEADLESS: process.env.EVIDENT_HEADLESS || '1',
    },
    timeout: 20000,
  })
  try {
    const page = await app.firstWindow({ timeout: 15000 })
    page.setDefaultTimeout(10000)
    await page.getByRole('button', { name: '新建项目' }).first().waitFor()
    const id = await page.evaluate(() => window.evident.request('state').then((state) => state.project.id))
    const found = await page.evaluate(({ id, root }) => window.evident.request('flow', { id, op: 'discoverRoot', root }), { id, root })
    assert.equal(found.added.length, 1)
    await page.reload()
    await page.locator('button.nav[aria-label="实验任务"]').click()
    await page.getByText('DemoTask', { exact: true }).first().waitFor()
    await page.getByText('DemoTask', { exact: true }).first().click()
    await page.locator('.taskdetail').getByRole('button', { name: '实验方案', exact: true }).click()
    await page.getByRole('button', { name: '新建方案', exact: true }).click()
    const editor = page.locator('.study-editor')
    await editor.getByLabel('方案名称', { exact: true }).fill('受控合成消融')
    assert.notEqual(await editor.getByLabel('关联任务', { exact: false }).inputValue(), '')
    await editor.getByLabel('数据集', { exact: true }).fill('Demo')
    await editor.getByLabel('种子', { exact: true }).fill('1,2')
    await editor.getByLabel('参数 JSON', { exact: true }).fill('{"weight":1}')
    await editor.getByRole('button', { name: '添加变体' }).click()
    await editor.getByLabel('方法名称', { exact: true }).last().fill('Drop')
    await editor.getByLabel('参数 JSON', { exact: true }).last().fill('{"weight":0}')
    await editor.getByText('共 4 次运行', { exact: false }).waitFor()
    await editor.getByRole('button', { name: '确认范围并保存方案' }).click()
    await page.getByRole('heading', { name: '运行设置' }).waitFor()
    await app.evaluate(({ dialog }, script) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [script] })
      dialog.showMessageBox = async () => ({ response: 1 })
    }, script)
    await page.getByRole('button', { name: '选择 Python 脚本' }).click()
    await page.getByRole('button', { name: '提交下一批（4）', exact: true }).waitFor()
    await page.getByRole('button', { name: '提交下一批（4）', exact: true }).click()
    await page.waitForFunction(async (id) => {
      const state = await window.evident.request('refresh', { id })
      return state.jobs.length === 4 && state.jobs.every((job) => ['done', 'failed'].includes(job.status))
    }, id, { timeout: 25000 })
    await page.getByRole('button', { name: '失败或中断 1', exact: true }).waitFor()
    const first = await page.evaluate((id) => window.evident.request('refresh', { id }), id)
    assert.equal(first.project.runs.length, 3)
    assert.ok(await page.getByRole('button', { name: '提交下一批（0）' }).isDisabled())
    await page.getByLabel('同时重试失败项').check()
    await page.getByRole('button', { name: '提交下一批（1）', exact: true }).click()
    await page.waitForFunction(async (id) => {
      const state = await window.evident.request('refresh', { id })
      return state.jobs.length === 5 && state.jobs.filter((job) => job.status === 'done').length === 4
    }, id, { timeout: 25000 })
    await page.waitForFunction(() => document.querySelector('.study-counts')?.textContent.includes('已匹配并验证版本4'))
    const state = await page.evaluate((id) => window.evident.request('refresh', { id }), id)
    assert.equal(state.project.runs.length, 4)
    assert.deepEqual(state.project.runs.slice(0, 3), first.project.runs)
    assert.equal(state.jobs.at(0).seed, '2')
    assert.equal(state.jobs.at(0).method, 'Drop')
    const failedJob = state.jobs.find((job) => job.status === 'failed')
    const retryJob = state.jobs.find((job) => job.status === 'done' && job.seed === failedJob?.seed && job.method === failedJob?.method)
    assert.ok(failedJob && failedJob.attemptPath, '首次失败作业应保留尝试目录')
    assert.ok(retryJob && retryJob.attemptPath, '后续成功作业应保留尝试目录')
    assert.notEqual(retryJob.attemptPath, failedJob.attemptPath, '每次尝试应使用独立目录')
    assert.ok(fs.existsSync(failedJob.attemptPath) && fs.existsSync(retryJob.attemptPath))
    assert.match(failedJob.log, /synthetic first attempt failure/)
    assert.ok(state.project.runs.every((run) => run.studyId === state.project.studies[0].id &&
      run.taskId === state.project.studies[0].taskId && run.params.dataset === 'Demo'))
    assert.ok(await page.getByRole('button', { name: '提交下一批（0）' }).isDisabled())
    await page.locator('.study-summary').getByRole('button', { name: '结果分析' }).click()
    await page.locator('button.nav[aria-label="结果分析"][aria-current="page"]').waitFor()
    assert.ok(await page.getByText('Full', { exact: true }).count() > 0)
    console.log('OK study', work)
  } finally {
    await app.close()
  }
})().catch((err) => { console.error(err); process.exit(1) })
