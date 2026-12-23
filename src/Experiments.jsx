import { useState, useEffect } from 'react'
import {
  Play,
  FileUp,
  FlaskConical,
  FolderOpen,
  ChevronRight,
  RotateCw,
  Square,
  Download,
} from 'lucide-react'
import {
  Button,
  Field,
  Modal,
  Submit,
  Empty,
  Head,
  Tabs,
  Code,
  Select,
  date,
  invoke,
  useApp,
} from './ui'
import { exportRuns, unique } from '../desktop/domain.mjs'

const statuses = {
  running: '运行中',
  pending: '排队中',
  cancelled: '已取消',
  interrupted: '已中断',
  done: '已完成',
  failed: '失败',
}
function Devices() {
  const [devices, set] = useState([])
  useEffect(() => {
    let timer,
      closed = false
    async function read() {
      const data = await invoke('gpu')
      if (closed) return
      set(data)
      if (data.length) timer = setTimeout(read, 5000)
    }
    read()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [])
  return devices.map(([name, usage, used, total, temp], i) => (
    <section key={i} className="box between wrap" style={{ marginBottom: 16 }}>
      <b>{name}</b>
      <small>GPU {usage}%</small>
      <small>
        显存 {used} / {total} MiB
      </small>
      <small>{temp} °C</small>
    </section>
  ))
}
export function Experiments() {
  const { p, runs, open, jobs, go } = useApp()
  const [tab, setTab] = useState(jobs.length ? 'queue' : 'records')
  useEffect(() => {
    if (jobs.length) setTab('queue')
  }, [jobs.length])
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(60)
  const history = tab === 'records'
  const visible = (history ? p.runs.slice().reverse() : jobs).filter((r) =>
    [r.dataset, r.method, r.seed, r.source, r.script].join(' ').toLowerCase().includes(q.toLowerCase()),
  )
  const active = new Set(runs.map((r) => r.id))
  return (
    <>
      <Head
        title="实验中心"
        subtitle={
          runs.length +
          ' 条有效记录 · ' +
          jobs.filter((j) => j.status === 'pending').length +
          ' 个任务排队中'
        }
      >
        <Button onClick={() => go('study')}>实验方案</Button>
        <Button icon={FileUp} onClick={() => open('import')}>
          导入结果
        </Button>
        <Button icon={Play} tone="primary" onClick={() => open('launch')}>
          启动实验
        </Button>
      </Head>
      <Devices />
      <section className="box">
        <div className="between wrap">
          <Tabs
            items={[
              ['records', '实验记录'],
              ['queue', '任务队列'],
            ]}
            value={tab}
            onChange={setTab}
          />
          <div className="row">
            <input
              value={q}
              placeholder="搜索方法、数据集或种子"
              onChange={(e) => setQ(e.target.value)}
            />
            {history && !!runs.length && (
              <Button
                icon={Download}
                title="导出全部有效记录"
                onClick={() => invoke('export', { name: 'runs.csv', text: exportRuns(runs) })}
              />
            )}
          </div>
        </div>
        {!visible.length ? (
          <Empty
            icon={FlaskConical}
            title={q ? '无匹配记录' : history ? '还没有实验记录' : '队列为空'}
            detail="可导入实验文件，或使用本地 Python 环境批量运行脚本。"
          >
            {!q && (
              <>
                <Button icon={Play} tone="primary" onClick={() => open('launch')}>
                  启动实验
                </Button>
                <Button icon={FileUp} onClick={() => open('import')}>
                  导入结果
                </Button>
              </>
            )}
          </Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>实验方法</th>
                  <th>数据集</th>
                  <th>Seed</th>
                  <th>状态</th>
                  <th>{history ? '指标' : '脚本'}</th>
                  <th>时间</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visible.slice(0, limit).map((x) => {
                  const status = history
                    ? x.excluded
                      ? '已排除'
                      : active.has(x.id)
                        ? '有效'
                        : '历史版本'
                    : statuses[x.status]
                  return (
                    <tr className="click" key={x.id} onClick={() => open(history ? 'run' : 'job', x)}>
                      <td>
                        <b>{x.method}</b>
                      </td>
                      <td>{x.dataset}</td>
                      <td>{x.seed}</td>
                      <td>
                        <em
                          className={
                            ['有效', '已完成'].includes(status) ? 'good' : status === '失败' ? 'bad' : ''
                          }
                        >
                          {status}
                        </em>
                      </td>
                      <td className="truncate">
                        {history
                          ? Object.keys(x.metrics).join(' · ')
                          : x.script?.split(/[\\/]/).pop() || '内置实验'}
                      </td>
                      <td>{date(x.at)}</td>
                      <td>
                        <ChevronRight size={15} />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {visible.length > limit && <Button onClick={() => setLimit(limit + 100)}>加载更多</Button>}
      </section>
    </>
  )
}
function combinations(text) {
  const params = JSON.parse(text || '{}')
  if (!params || Array.isArray(params) || typeof params !== 'object') throw Error('请输入参数对象')
  let grid = [{}]
  for (const [k, v] of Object.entries(params)) {
    const values = Array.isArray(v) ? unique(v) : [v]
    if (
      !/^[a-zA-Z][\w-]*$/.test(k) ||
      k === 'seed' ||
      !values.length ||
      values.some((x) => !['number', 'string', 'boolean'].includes(typeof x))
    )
      throw Error('请核对参数名与取值，seed 通过种子字段传入')
    if (values.length * grid.length > 100) throw Error('参数组合过多')
    grid = grid.flatMap((row) => values.map((value) => ({ ...row, [k]: value })))
  }
  return grid
}
export function Launch({ data }) {
  const { p, go, methods, datasets, toast, taskId } = useApp()
  const builtin = data?.builtin
  const [script, setScript] = useState(data?.script || '')
  const [method, setMethod] = useState(data?.method || '')
  const [dataset, setData] = useState(data?.dataset || '')
  const [seeds, setSeeds] = useState(data?.seed || '1, 2, 3')
  const [params, setParams] = useState(JSON.stringify(data?.params || {}))
  const [issue, setIssue] = useState('')
  const [boundTask, bindTask] = useState(data ? data.taskId || '' : taskId || '')
  async function run() {
    setIssue('')
    try {
      const inputs = unique(
        seeds
          .trim()
          .split(/[，,\s]+/)
          .map((x) => {
            if (!/^\d{1,9}$/.test(x)) throw Error('种子须为非负整数')
            return String(Number(x))
          }),
      )
      const grid = builtin ? [{}] : combinations(params)
      if (inputs.length * grid.length > 100) throw Error('每批最多 100 次运行')
      const items = grid.flatMap((settings) =>
        inputs.map((seed) => ({
          dataset: dataset.trim(),
          method: method.trim() + (grid.length > 1 ? ' ' + JSON.stringify(settings) : ''),
          script,
          builtin,
          seed,
          params: settings,
          taskId: boundTask || '',
        })),
      )
      if (await invoke('enqueue', { id: p.id, items })) {
        go('experiments')
        toast('已提交 ' + items.length + ' 个任务')
      }
    } catch (e) {
      setIssue(e.message)
    }
  }
  return (
    <Modal title={data ? '重新运行实验' : '启动实验'} wide>
      <div className="stack">
        {!builtin && (
          <>
            <Button
              icon={FolderOpen}
              onClick={async () => {
                const file = await invoke('script')
                if (file) setScript(file)
              }}
            >
              {script || '选择 Python 脚本'}
            </Button>
            <p>
              使用系统 python，工作目录为脚本所在目录。方法和数据集用于标记记录，脚本接收 --seed
              和下方参数。标准输出最后一行须为指标 JSON。
            </p>
          </>
        )}
        <div className="cols">
          <Field label="方法名称">
            {builtin ? (
              <Select items={methods} value={method} onChange={(e) => setMethod(e.target.value)} />
            ) : (
              <input
                value={method}
                onChange={(e) => setMethod(e.target.value)}
                placeholder="如 Baseline"
              />
            )}
          </Field>
          <Field label="数据集">
            {builtin ? (
              <Select items={datasets} value={dataset} onChange={(e) => setData(e.target.value)} />
            ) : (
              <input value={dataset} onChange={(e) => setData(e.target.value)} placeholder="如 Cora" />
            )}
          </Field>
        </div>
        <Field label="随机种子（逗号分隔）">
          <input value={seeds} onChange={(e) => setSeeds(e.target.value)} />
        </Field>
        <Field label="关联实验任务">
          <Select
            value={boundTask}
            items={[
              ['', '不关联'],
              ...(p.tasks || []).map((t) => [t.id, t.title]),
            ]}
            onChange={(e) => bindTask(e.target.value)}
          />
        </Field>
        {!builtin && (
          <>
            <Field
              label="脚本参数（JSON）"
              hint={'如 {"lr":[0.01,0.1],"epochs":50}。数组生成独立组合，每组自动附加到方法名。'}
            >
              <textarea
                className="mono"
                value={params}
                onChange={(e) => setParams(e.target.value)}
                rows={3}
              />
            </Field>
            <details>
              <summary>查看脚本输出示例</summary>
              <Code>{'import json\nprint(json.dumps({"ACC": 0.83, "NMI": 0.65}))'}</Code>
            </details>
          </>
        )}
        <small>同一数据集、方法和种子再次运行后，统计将使用最新的有效结果。</small>
        {issue && <div className="error">{issue}</div>}
      </div>
      <Submit
        label="加入队列"
        onClick={run}
        disabled={(!builtin && !script) || !dataset.trim() || !method.trim() || !seeds.trim()}
      />
    </Modal>
  )
}
export function JobDetails({ data }) {
  const { jobs, open, p, close } = useApp()
  const job = jobs.find((j) => j.id === data.id) || data
  const result = p.runs.find((r) => r.jobId === job.id)
  const linked = (p.tasks || []).find((t) => t.id === job.taskId)
  return (
    <Modal title="任务详情" wide>
      <div className="stack">
        <h3>
          {job.method} / {job.dataset} / Seed {job.seed} · {statuses[job.status]}
        </h3>
        <p>
          {job.script || '内置实验'} · {date(job.at)}
        </p>
        <small>关联任务：{linked ? linked.title : '未关联'}</small>
        <Code>{JSON.stringify(job.params, null, 2)}</Code>
        {job.error && <div className="error">{job.error}</div>}
        <Code>{job.log || '暂无控制台输出'}</Code>
        <div className="row">
          {['running', 'pending'].includes(job.status) ? (
            <Button
              icon={Square}
              onClick={async () => {
                await invoke('cancel', { job: job.id })
                close()
              }}
            >
              停止任务
            </Button>
          ) : (
            <Button icon={RotateCw} onClick={() => open('launch', job)}>
              重新运行
            </Button>
          )}
          {result && (
            <Button tone="primary" onClick={() => open('run', result)}>
              查看结果
            </Button>
          )}
        </div>
      </div>
    </Modal>
  )
}
