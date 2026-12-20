const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/v050-'))
const project = path.join(work, 'project')
const a = path.join(project, 'A01')
const b = path.join(project, 'B02')
const c = path.join(project, 'group', 'C03')
fs.mkdirSync(path.join(a, 'results'), { recursive: true })
fs.mkdirSync(path.join(a, 'analysis'), { recursive: true })
fs.mkdirSync(path.join(a, 'figures'), { recursive: true })
fs.mkdirSync(path.join(a, 'logs'), { recursive: true })
fs.mkdirSync(b, { recursive: true })
fs.mkdirSync(c, { recursive: true })
fs.writeFileSync(path.join(a, 'TASK.md'), '# A01\n\n状态：待运行\n')
fs.writeFileSync(path.join(a, 'train.py'), 'print("synthetic")\n')
fs.writeFileSync(
  path.join(a, 'results', 'runs.csv'),
  'dataset,method,seed,ACC\nCora,Full,1,0.80\nCora,Full,2,0.82\nCora,DropA,1,0.76\nCora,DropA,2,0.78\n',
)
fs.writeFileSync(path.join(b, 'eval.py'), 'print("other")\n')
fs.writeFileSync(
  path.join(b, 'runs.csv'),
  'dataset,method,seed,ACC\nCora,Full,1,0.60\nCora,Full,2,0.62\n',
)
fs.writeFileSync(path.join(c, 'TASK.md'), '# C03\n\n状态：待运行\n')
fs.writeFileSync(path.join(c, 'nested.py'), 'print("nested")\n')
const packaged = process.argv.includes('--packaged')
;(async () => {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve('release/win-unpacked/Evident.exe') : require('electron'),
    args: packaged ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: work, EVIDENT_HEADLESS: '1' },
    timeout: 20000,
  })
  try {
    const page = await app.firstWindow({ timeout: 15000 })
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.getByText('新建项目').first().waitFor()
    await page.getByText('实验任务', { exact: true }).first().click()
    const found = await page.evaluate(
      async ({ id, root }) => window.evident.request('flow', { id, op: 'discoverRoot', root }),
      { id: await page.evaluate(() => window.evident.request('state').then((s) => s.project.id)), root: project },
    )
    assert.ok(found.added.length >= 3, '应自动发现一级和二级实验目录')
    await page.reload()
    await page.getByText('实验任务', { exact: true }).first().click()
    await page.getByText('A01').first().waitFor()
    await page.getByText('B02').first().waitFor()
    await page.getByText('C03').first().waitFor()
    await page.getByText('A01').first().click()
    await page.getByText('待运行').first().waitFor()
    await page.getByText('数据 1').click()
    await page.getByRole('button', { name: '导入 runs.csv 到分析' }).click()
    await page.getByText('确认导入').click()
    await page.getByText('消融实验').first().waitFor()
    await page.getByText('生成 Markdown 报告').click()
    await page.waitForTimeout(400)
    const reports = fs.readdirSync(path.join(a, 'analysis')).filter((n) => n.endsWith('.md'))
    assert.ok(reports.length >= 1, '分析报告应写入实验目录')
    await page.getByText('实验任务', { exact: true }).first().click()
    await page.getByText('B02').first().click()
    await page.getByText('数据 1').click()
    await page.getByRole('button', { name: '导入 runs.csv 到分析' }).click()
    await page.getByText('确认导入').click()
    const state = await page.evaluate(() => window.evident.request('state'))
    const active = state.project.runs.filter((r) => !r.excluded)
    const fullA = active.filter((r) => r.method === 'Full' && r.dataset === 'Cora' && r.seed === '1')
    assert.ok(fullA.length >= 2, '不同任务的相同 dataset/method/seed 应同时保留')
    fs.writeFileSync(
      path.join(a, 'results', 'extra.csv'),
      'dataset,method,seed,ACC\nCora,Full,3,0.81\n',
    )
    await page.getByText('实验任务', { exact: true }).first().click()
    await page.getByText('A01').first().click()
    await page.getByText('2 个数据文件').first().waitFor({ timeout: 8000 })
    await page.getByText('科研绘图', { exact: true }).first().click()
    await page.getByText('散点图').waitFor({ timeout: 3000 }).catch(() => {})
    assert.deepEqual(errors, [])
    console.log('OK v050', work, reports)
  } catch (e) {
    const p = app.windows()[0]
    if (p) {
      console.log((await p.locator('body').innerText()).slice(-1200))
      await p.screenshot({ path: '.local/v050-error.png', timeout: 3000 }).catch(() => {})
    }
    throw e
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
