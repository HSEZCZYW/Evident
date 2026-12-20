const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { scanRoot } = require('../desktop/flow.cjs')

function makeRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-nested-scan-'))
  for (const file of files) {
    const full = path.join(root, file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, '# test\n')
  }
  return root
}

test('default options only scan root and direct subdirectories', async (t) => {
  const root = makeRoot(['A01/TASK.md', 'group/ExpA/TASK.md'])
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { found } = await scanRoot(root)
  const paths = found.map((x) => x.path)
  assert.ok(paths.includes(path.join(root, 'A01')))
  assert.ok(!paths.includes(path.join(root, 'group', 'ExpA')))
  assert.ok(!paths.includes(path.join(root, 'group')))
})

test('depth 2 discovers experiments one level below direct subdirectories', async (t) => {
  const root = makeRoot(['A01/TASK.md', 'group/ExpA/TASK.md'])
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { found } = await scanRoot(root, { depth: 2 })
  const paths = found.map((x) => x.path)
  assert.ok(paths.includes(path.join(root, 'A01')))
  assert.ok(paths.includes(path.join(root, 'group', 'ExpA')))
  assert.equal(paths.filter((p) => p === path.join(root, 'A01')).length, 1)
  for (const item of found) {
    assert.deepEqual(Object.keys(item).sort(), ['name', 'path', 'reason'])
  }
})

test('depth 2 keeps skipping node_modules and dot directories', async (t) => {
  const root = makeRoot([
    'A01/TASK.md',
    'node_modules/hidden/TASK.md',
    '.git/hidden/TASK.md',
  ])
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { found } = await scanRoot(root, { depth: 2 })
  const paths = found.map((x) => x.path)
  assert.ok(paths.includes(path.join(root, 'A01')))
  assert.ok(!paths.includes(path.join(root, 'node_modules', 'hidden')))
  assert.ok(!paths.includes(path.join(root, '.git', 'hidden')))
})

test('depth 2 does not descend into an experiment directory', async (t) => {
  const root = makeRoot([
    'A01/TASK.md',
    'A01/results/TASK.md',
    'group/ExpA/TASK.md',
    'group/ExpA/results/TASK.md',
  ])
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { found } = await scanRoot(root, { depth: 2 })
  const paths = found.map((x) => x.path)
  assert.ok(paths.includes(path.join(root, 'A01')))
  assert.ok(paths.includes(path.join(root, 'group', 'ExpA')))
  assert.ok(!paths.includes(path.join(root, 'A01', 'results')))
  assert.ok(!paths.includes(path.join(root, 'group', 'ExpA', 'results')))
})
