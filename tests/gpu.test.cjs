const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { parseRemoteGpu, gpuPids, remoteGpuCommand } = require('../desktop/gpu.cjs')

test('GPU 进程按 UUID 和 PID 匹配用户名与持续时间，缺失所有者时保留未知', () => {
  const data = parseRemoteGpu([
    '0, Demo GPU, GPU-a, 100, 200, 70, 45',
    '1, Demo GPU, GPU-b, 120, 200, 5, 41',
    '__EVR_SPLIT__',
    'GPU-a, 123, /demo/python, 100',
    'GPU-b, 123, /demo/python, 30',
    'GPU-b, 456, train,name, N/A',
    'GPU-b, 12-invalid, unknown, 20',
    '__EVR_OWNERS__',
    '  123  alice  01-03:20:10 python',
  ].join('\n'))
  assert.equal(data.available, true)
  assert.deepEqual(gpuPids(data.gpus), [123, 456])
  assert.equal(data.gpus[0].processes[0].user, 'alice')
  assert.equal(data.gpus[1].processes[0].elapsed, '01-03:20:10')
  assert.equal(data.gpus[1].processes[1].name, 'train,name')
  assert.equal(data.gpus[1].processes[1].memUsed, null)
  assert.equal(data.gpus[1].processes[1].user, '')
  assert.equal(parseRemoteGpu('__EVR_NO_SMI__\n').available, false)
})

test('本机模拟远程命令只查询 GPU PID，不读取其他进程参数', (t) => {
  let shell = 'bash'
  if (process.platform === 'win32') {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
    if (git.status !== 0) return t.skip('Git Bash unavailable')
    shell = path.resolve(git.stdout.trim(), '..', '..', '..', 'bin', 'bash.exe')
    if (!fs.existsSync(shell)) return t.skip('Git Bash unavailable')
  }
  const fake = [
    'nvidia-smi() {',
    ' if [[ "$1" == --query-gpu=* ]]; then',
    "   printf '%s\\n' '0, Demo GPU, GPU-a, 100, 200, 70, 45'",
    ' else',
    "   printf '%s\\n' 'GPU-a, 123, /demo/train, 100' 'GPU-a, 456, /other/train, 20' 'GPU-a, invalid, /fake, 1'",
    ' fi',
    '}',
    'ps() {',
    ' [ "$1" = "-p" ] && [ "$2" = "123,456" ] || return 99',
    " printf '%s\\n' '123 alice 01:30 python' '456 bob 03:12 python'",
    '}',
  ].join('\n')
  const result = spawnSync(shell, ['-c', fake + '\n' + remoteGpuCommand()], { encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
  const info = parseRemoteGpu(result.stdout)
  assert.equal(info.available, true)
  assert.deepEqual(info.gpus[0].processes.map((proc) => proc.user), ['alice', 'bob'])
})
