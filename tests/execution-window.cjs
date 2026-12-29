'use strict'

// 真实 Electron 窗口验收：预检、单项确认试跑、结果回收、重启持久化、预算面板。
// 仅使用隔离临时目录、合成脚本和本地合成数据；不访问真实库、模型或网络。
const { _electron } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

fs.mkdirSync('.local', { recursive: true })
const work = process.env.EVIDENT_TEST_DIR
  ? path.resolve(process.env.EVIDENT_TEST_DIR)
  : fs.mkdtempSync(path.resolve('.local/execution-window-'))
fs.mkdirSync(work, { recursive: true })
const childTmp = path.join(work, 'tmp')
fs.mkdirSync(childTmp, { recursive: true })
const root = path.join(work, 'experiments')
const task = path.join(root, 'DemoTask')
fs.mkdirSync(task, { recursive: true })
const script = path.join(task, 'train.py')
fs.writeFileSync(script, [
  'import argparse, json',
  'p = argparse.ArgumentParser()',
  'p.add_argument("--seed", type=int, required=True)',
  'p.add_argument("--dataset", required=True)',
  'p.add_argument("--weight", type=float, required=True)',
  'a = p.parse_args()',
  'assert a.dataset == "Demo"',
  'print(json.dumps({"score": 0.5 + a.weight / 10 + a.seed / 100}))',
].join('\n'))

const env = {
  ...process.env,
  EVIDENT_TEST_DIR: work,
  EVIDENT_DB: process.env.EVIDENT_DB || path.join(work, 'research.sqlite'),
  TMP: childTmp,
  TEMP: childTmp,
  EVIDENT_HEADLESS: process.env.EVIDENT_HEADLESS || '1',
}

const packagedExe = (process.env.EVIDENT_TEST_EXE || '').trim()
if (packagedExe && !path.isAbsolute(packagedExe)) {
  throw new Error('EVIDENT_TEST_EXE 必须是非空绝对路径')
}

async function launch() {
  const app = await _electron.launch({
    executablePath: packagedExe || require('electron'),
    args: packagedExe ? [] : ['.'],
    env,
    timeout: 20000,
  })
  const page = await app.firstWindow({ timeout: 15000 })
  page.setDefaultTimeout(12000)
  return { app, page }
}

;(async () => {
  let first = await launch()
  let id
  let studyId
  try {
    const { app, page } = first
    await page.getByText('新建项目', { exact: true }).first().waitFor()
    await page.getByText('新建项目', { exact: true }).first().click()
    await page.locator('dialog input').fill('执行窗口合成验收')
    await page.getByText('创建项目', { exact: true }).click()
    await page.getByText('执行窗口合成验收', { exact: true }).first().waitFor()
    id = await page.evaluate(() => window.evident.request('state').then((state) => state.project.id))
    const found = await page.evaluate(
      ({ id, root }) => window.evident.request('flow', { id, op: 'discoverRoot', root }),
      { id, root },
    )
    assert.equal(found.added.length, 1)
    await page.reload()
    await page.locator('button.nav[aria-label="实验任务"]').click()
    await page.getByText('DemoTask', { exact: true }).first().waitFor()
    await page.getByText('DemoTask', { exact: true }).first().click()
    await page.locator('.taskdetail').getByRole('button', { name: '实验方案', exact: true }).click()
    await page.getByRole('button', { name: '新建方案', exact: true }).click()
    const editor = page.locator('.study-editor')
    await editor.getByLabel('方案名称', { exact: true }).fill('单项确认合成方案')
    await editor.getByLabel('数据集', { exact: true }).fill('Demo')
    await editor.getByLabel('种子', { exact: true }).fill('1,2')
    await editor.getByLabel('参数 JSON', { exact: true }).fill('{"weight":1}')
    await editor.getByRole('button', { name: '确认范围并保存方案' }).click()
    await page.getByRole('heading', { name: '运行设置' }).waitFor()
    await app.evaluate(({ dialog }, script) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [script] })
      dialog.showMessageBox = async () => ({ response: 1 })
    }, script)
    await page.getByRole('button', { name: '选择 Python 脚本' }).click()
    await page.getByRole('button', { name: '提交下一批（2）', exact: true }).waitFor()
    await page.evaluate((id) => window.evident.request('refresh', { id }), id).then((state) => {
      studyId = state.project.studies[0].id
    })

    const panel = page.locator('section.execution-panel[aria-label="执行预检与确认"]')
    await panel.getByRole('heading', { name: '执行预检与确认' }).waitFor()
    await panel.getByRole('button', { name: '生成执行计划（只读）' }).click()
    const prepare = panel.getByRole('button', { name: /核对并准备确认（1 项）/ })
    await prepare.waitFor()
    const planText = await panel.innerText()
    assert.match(planText, /环境预检|预检/)
    await prepare.click()
    const confirmBox = panel.locator('.exec-confirm input[type="checkbox"]')
    await confirmBox.check()
    await panel.getByRole('button', { name: '确认并提交队列' }).click()
    await panel.getByText(/提交结果：已提交 1 项/).waitFor({ timeout: 15000 })

    const deadline = Date.now() + 25000
    let shown = null
    while (Date.now() < deadline) {
      shown = await page.evaluate(
        ({ id, studyId }) => window.evident.execution({ id, op: 'show', studyId }),
        { id, studyId },
      )
      if (shown.jobs.length === 1 && ['done', 'failed', 'interrupted', 'cancelled'].includes(shown.jobs[0].status)) break
      await page.waitForTimeout(200)
    }
    assert.equal(shown.jobs.length, 1)
    assert.equal(shown.jobs[0].status, 'done', '合成单项试跑未完成：' + JSON.stringify(shown.jobs[0]))
    assert.equal(shown.verification.rows.find((row) => row.seed === '1').passed, true)
    const refreshed = await page.evaluate((id) => window.evident.request('refresh', { id }), id)
    assert.equal(refreshed.project.runs.length, 1)
    assert.equal(refreshed.project.runs[0].params.dataset, 'Demo')
    await app.close()
    first = null
  } finally {
    if (first) await first.app.close()
  }

  // 重启：同一隔离 userData / EVIDENT_DB 再启动一次，核对方案、作业与结果仍在。
  let second = await launch()
  try {
    const { app, page } = second
    await page.getByText('执行窗口合成验收', { exact: true }).first().waitFor()
    const state = await page.evaluate((id) => window.evident.request('refresh', { id }), id)
    assert.equal(state.project.id, id)
    assert.equal(state.project.studies[0].id, studyId)
    assert.equal(state.jobs.length, 1)
    assert.equal(state.jobs[0].status, 'done')
    assert.equal(state.project.runs.length, 1)
    const shown = await page.evaluate(
      ({ id, studyId }) => window.evident.execution({ id, op: 'show', studyId }),
      { id, studyId },
    )
    assert.equal(shown.jobs[0].status, 'done')
    assert.equal(shown.verification.rows.find((row) => row.seed === '1').passed, true)

    // 预算面板：经真实侧栏「研究助手 → 模型设置 → 用量与预算」打开并读取隔离数据库里的空预算状态。
    await page.locator('.side-rail button[aria-label="研究助手"]').click()
    const assistant = page.getByRole('complementary', { name: '研究助手' })
    await assistant.waitFor()
    await assistant.getByTitle('模型设置').click()
    const budgetTab = assistant.getByRole('tab', { name: '用量与预算', exact: true })
    await budgetTab.click()
    await budgetTab.waitFor()
    assert.equal(await budgetTab.getAttribute('aria-selected'), 'true')
    const budget = assistant.locator('section.usage-budget[aria-label="用量与预算"]')
    await budget.waitFor()
    await budget.getByText('限额设置', { exact: true }).waitFor()
    assert.match(await budget.innerText(), /尚未设置预算限额|用量与预算/)
    const snapshot = await page.evaluate(
      (projectId) => window.evident.usageBudget({ op: 'state', projectId }),
      id,
    )
    assert.ok(snapshot && typeof snapshot === 'object')
    console.log('OK execution-window', work)
  } finally {
    await second.app.close()
  }
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
