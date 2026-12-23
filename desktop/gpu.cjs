'use strict'

const GPU_QUERY = '--query-gpu=index,name,uuid,memory.used,memory.total,utilization.gpu,temperature.gpu'
const PROCESS_QUERY = '--query-compute-apps=gpu_uuid,pid,process_name,used_memory'
const FORMAT = '--format=csv,noheader,nounits'

function num(value) {
  const number = Number.parseFloat(String(value).trim())
  return Number.isFinite(number) ? number : null
}

function parseGpuCsv(text) {
  const gpus = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.split(',').map((item) => item.trim())
    if (parts.length < 7 || !/^\d+$/.test(parts[0])) continue
    gpus.push({
      index: Number(parts[0]), name: parts[1], uuid: parts[2],
      memUsed: num(parts[3]), memTotal: num(parts[4]), util: num(parts[5]), temp: num(parts[6]),
      processes: [],
    })
  }
  return gpus
}

function attachProcesses(gpus, text) {
  const byUuid = new Map(gpus.map((gpu) => [gpu.uuid, gpu]))
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.split(',').map((item) => item.trim())
    if (parts.length < 4 || !/^\d+$/.test(parts[1])) continue
    const gpu = byUuid.get(parts[0])
    if (!gpu) continue
    gpu.processes.push({
      pid: Number(parts[1]), name: parts.slice(2, -1).join(','),
      memUsed: num(parts.at(-1)), user: '', elapsed: '',
    })
  }
}

function gpuPids(gpus) {
  return [...new Set(gpus.flatMap((gpu) => gpu.processes.map((proc) => proc.pid)))]
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0).slice(0, 256)
}

function attachOwners(gpus, text) {
  const owners = new Map()
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/)
    if (match) owners.set(Number(match[1]), { user: match[2], elapsed: match[3], command: match[4] })
  }
  for (const proc of gpus.flatMap((gpu) => gpu.processes)) {
    if (owners.has(proc.pid)) Object.assign(proc, owners.get(proc.pid))
  }
}

// Collect only PIDs returned by nvidia-smi. Avoid full command arguments, which may contain secrets.
function remoteGpuCommand() {
  return [
    'if ! command -v nvidia-smi >/dev/null 2>&1; then printf "__EVR_NO_SMI__\\n"; exit 0; fi',
    `nvidia-smi ${GPU_QUERY} ${FORMAT} 2>/dev/null || printf '__EVR_SMI_FAIL__\\n'`,
    "printf '__EVR_SPLIT__\\n'",
    `processes=$(nvidia-smi ${PROCESS_QUERY} ${FORMAT} 2>/dev/null || true)`,
    'printf "%s\\n" "$processes"',
    "printf '__EVR_OWNERS__\\n'",
    "pids=$(printf '%s\\n' \"$processes\" | awk -F, '$2 ~ /^[[:space:]]*[0-9]+[[:space:]]*$/ { gsub(/[[:space:]]/, \"\", $2); print $2 }' | sort -u | head -n 256 | paste -sd , -)",
    'if [ -n "$pids" ]; then LC_ALL=C ps -p "$pids" -o pid= -o user:40= -o etime= -o comm= 2>/dev/null || true; fi',
  ].join('\n')
}

function parseRemoteGpu(text) {
  const lines = String(text || '').split(/\r?\n/)
  if (lines.includes('__EVR_NO_SMI__')) return { available: false, gpus: [], reason: '远端未检测到 nvidia-smi（可能未安装 NVIDIA 驱动）' }
  if (lines.includes('__EVR_SMI_FAIL__')) return { available: false, gpus: [], reason: '远端 nvidia-smi 执行失败（驱动或权限问题）' }
  const first = lines.indexOf('__EVR_SPLIT__')
  const second = lines.indexOf('__EVR_OWNERS__', first + 1)
  const gpus = parseGpuCsv(lines.slice(0, first < 0 ? lines.length : first).join('\n'))
  if (!gpus.length) return { available: false, gpus: [], reason: '远端 nvidia-smi 未返回 GPU 信息' }
  if (first >= 0) attachProcesses(gpus, lines.slice(first + 1, second < 0 ? lines.length : second).join('\n'))
  if (second >= 0) attachOwners(gpus, lines.slice(second + 1).join('\n'))
  return { available: true, gpus }
}

module.exports = { GPU_QUERY, PROCESS_QUERY, FORMAT, parseGpuCsv, attachProcesses, attachOwners, gpuPids, remoteGpuCommand, parseRemoteGpu }
