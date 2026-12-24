import { useState, useMemo } from 'react'
import {
  ArrowDownToLine,
  ArrowUp,
  ArrowDown,
  FileUp,
  FlaskConical,
  Clipboard,
  BookOpen,
  ChevronRight,
  Sparkles,
  ChartColumn,
  Play,
  FileText,
  Undo2,
  EyeOff,
  Download,
} from 'lucide-react'
import {
  useApp,
  Button,
  Field,
  Select,
  Head,
  Empty,
  Modal,
  Submit,
  Code,
  item,
  date,
  invoke,
} from './ui'
import {
  unique,
  key,
  summarize,
  best,
  format,
  lower,
  latex,
  checks,
  fingerprint,
  exportRuns,
  prepareImport,
  scopedRuns,
  tableRunIds,
  taskStatus,
  TASK_STATUSES,
} from '../desktop/domain.mjs'
import { compareSeeds, figure, ablation, analysisReport } from '../desktop/comparison.mjs'
import { studyImportRows } from '../desktop/study.mjs'
import Papa from 'papaparse'

const colors = ['#77a8fe', '#83c995', '#efa56e', '#e6c363', '#bd98f4', '#56bec4']
const dot = (i) => <i className="marker" style={{ background: colors[i % colors.length] }} />
function useTable() {
  const { runs, dataset, taskId } = useApp()
  const scoped = scopedRuns(runs, taskId)
  const names = unique(scoped.map((r) => r.dataset))
  const name = names.includes(dataset) ? dataset : names[0]
  const table = useMemo(() => summarize(scoped, name), [scoped, name])
  return { names, table, scoped }
}
export function Import({ data }) {
  const { runs, change, go, toast, select, p, taskId, focusTask } = useApp()
  const [batch, set] = useState(data || [])
  const [bind, setBind] = useState('auto')
  const current = taskId || ''
  const defaults =
    bind === 'auto' ? batch.map((r) => ({ ...r, taskId: r.taskId ?? current })) : batch
  const prepared = prepareImport(defaults, bind === 'auto' ? null : bind, runs)
  let tagged = []
  let studyError = ''
  try {
    tagged = studyImportRows(prepared.tagged, p)
  } catch (err) {
    studyError = err.message
  }
  const studyOnly = batch.length > 0 && batch.every((row) => row.studyId)
  const keys = new Set(runs.map(key))
  const overlaps = tagged.filter((x) => keys.has(key(x))).length
  const sample =
    'dataset,method,seed,ACC,NMI,param.lr\nCora,Method A,1,0.715,0.528,0.01\nCora,Method A,2,0.721,0.535,0.01'
  return (
    <Modal title="导入实验结果" wide>
      <div className="stack">
        <Button
          icon={FileUp}
          tone="drop"
          onClick={async () => {
            set([])
            setBind('auto')
            const rows = await invoke('import')
            if (rows) set(rows)
          }}
        >
          {batch[0]?.source || '选择 CSV、TSV、JSON 或 JSONL 文件'}
        </Button>
        {!batch.length ? (
          <>
            <p>
              每行对应一次实验。必填列为 dataset、method、seed，指标列填数值，参数列以 param.
              开头。可选列包括 version、command 和 params。
            </p>
            <Code>{sample}</Code>
            <Button
              icon={Download}
              onClick={() => invoke('export', { name: 'experiment-template.csv', text: sample })}
            >
              下载 CSV 模板
            </Button>
          </>
        ) : (
          <>
            <h3>
              {batch.length} 条记录 · {unique(batch.map((r) => r.dataset)).length} 个数据集
            </h3>
            {studyOnly ? <p>方案结果关联原实验任务和方案。</p> : <Field label="关联实验任务">
              <Select
                value={bind}
                items={[
                  [
                    'auto',
                    current
                      ? '默认（已有任务保留，其余关联当前任务）'
                      : '默认（已有任务保留，其余保持未关联）',
                  ],
                  ['', '全部不关联任务'],
                  ...(p.tasks || []).map((t) => [t.id, '全部关联到：' + t.title]),
                ]}
                onChange={(e) => setBind(e.target.value)}
              />
            </Field>}
            <p>
              {studyOnly ? '已导入的运行尝试保留原记录和排除状态。' :
                '统计按任务、数据集、方法和种子区分。默认保留已有任务，其余关联当前任务。'}
              {!studyError && <> 本次导入 {tagged.length} 条，其中 {overlaps} 条更新已有结果。</>}
              {!studyError && tagged.length < batch.length && <> 已导入的 {batch.length - tagged.length} 条将跳过。</>}
            </p>
            {studyError && <p className="error" role="alert">{studyError}</p>}
            {prepared.conflict && (
              <p className="error">
                重新绑定任务后存在重复的“任务 + 数据集 + 方法 + 种子”组合，已阻止导入。请调整关联任务或先在实验中心处理原记录。
              </p>
            )}
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>数据集</th>
                    <th>方法</th>
                    <th>种子</th>
                    <th>指标预览</th>
                  </tr>
                </thead>
                <tbody>
                  {batch.slice(0, 6).map((r) => (
                    <tr key={key(r)}>
                      <td>{r.dataset}</td>
                      <td>{r.method}</td>
                      <td>{r.seed}</td>
                      <td>{JSON.stringify(r.metrics)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
      <Submit
        label="确认导入"
        disabled={!tagged.length || prepared.conflict || !!studyError}
        onClick={async () => {
          if (!tagged.length || prepared.conflict || studyError) return
          const response = await change('append', tagged)
          if (!response) return
          select(tagged[0].dataset)
          focusTask(prepared.focus)
          go('results')
          toast('已导入 ' + (response.project.runs.length - p.runs.length) + ' 条实验记录')
        }}
      />
    </Modal>
  )
}

function Comparison({ rows, metric, minimize }) {
  const names = rows.filter((r) => r.cells[metric]).map((r) => r.method)
  const [a, chooseA] = useState(names[0])
  const [b, chooseB] = useState(names[1])
  if (names.length < 2) return null
  const first = names.includes(a) ? a : names[0]
  const second = names.includes(b) && b !== first ? b : names.find((x) => x !== first)
  const records = (method) => rows.find((r) => r.method === method).cells[metric].records
  const { count, wins, losses, ties, difference, p } = compareSeeds(
    records(first),
    records(second),
    metric,
    minimize,
  )
  return (
    <section className="box stack">
      <div className="between wrap">
        <h2>配对比较 · {metric}</h2>
        <div className="row wrap">
          <Select items={names} value={first} onChange={(e) => chooseA(e.target.value)} />
          <span>对比</span>
          <Select
            items={names.filter((x) => x !== first)}
            value={second}
            onChange={(e) => chooseB(e.target.value)}
          />
        </div>
      </div>
      {count ? (
        <div className="pairlist">
          <div>
            <small>相同种子</small>
            <b>{count} 对</b>
          </div>
          <div>
            <small>前者胜 / 平 / 负</small>
            <b>
              {wins} / {ties} / {losses}
            </b>
          </div>
          <div>
            <small>平均差值（前 − 后）</small>
            <b>{difference.toFixed(5)}</b>
          </div>
          <div>
            <small>双侧符号检验 p 值</small>
            <b>{p === null ? '全部持平' : p < 1e-8 ? '小于 1e-8' : Number(p.toPrecision(5))}</b>
          </div>
        </div>
      ) : (
        <p>两种方法没有共同的随机种子。</p>
      )}
      <small>按种子配对，检验时去掉平局。请确认各对独立、数据划分一致。p 值未经多重比较校正。</small>
    </section>
  )
}
export function Results() {
  const { p, runs, open, select, change, go, toast, plot, task, taskId, jobs, focusTask } = useApp()
  const { names, table, scoped } = useTable()
  const { metrics, rows, dataset } = table
  const [chosen, pick] = useState('')
  const [chosenBaseline, pickBaseline] = useState('')
  const [precision, setDigits] = useState(3)
  const metric = metrics.includes(chosen) ? chosen : metrics[0]
  const dir = (m) => p.directions[m] ?? lower(m)
  const ablationNames = rows.filter((r) => r.cells[metric]).map((r) => r.method)
  const baseline = ablationNames.includes(chosenBaseline) ? chosenBaseline : ablationNames[0]
  const tex = latex(table, p.directions, precision)
  async function insert() {
    const snapshot = item({
      taskId: taskId || task?.id || '',
      dataset,
      tex,
      precision,
      fingerprint: fingerprint(table, p.directions),
      runIds: tableRunIds(table),
    })
    await change('document', {
      snapshots: [...p.snapshots, snapshot],
      manuscript:
        p.manuscript + '\n\n% evident:' + snapshot.id + '\n' + tex + '\n% end:' + snapshot.id + '\n',
    })
    go('writing')
  }
  const values = rows.flatMap((r) => r.cells[metric]?.records.map((x) => x.metrics[metric]) || [])
  const min = Math.min(0, ...values),
    max = Math.max(0, ...values)
  const span = max - min || 1
  const pos = (v) => ((v - min) * 100) / span + '%'
  return (
    <>
      <Head
        title="结果分析"
        subtitle={
          p.example
            ? '合成数据 · 每个种子同时决定样本生成与算法初始化'
            : task
              ? '当前任务 · 按数据集和方法汇总有效记录'
              : '全项目总览 · 按方法描述性汇总全部任务与未关联记录'
        }
      >
        <Button icon={FileUp} onClick={() => open('import')}>
          导入结果
        </Button>
        {!!rows.length && (
          <Button
            icon={ChartColumn}
            onClick={() => {
              const records = scoped.filter((r) => r.dataset === dataset)
              const data = records.map((r) => ({ seed: r.seed, method: r.method, ...r.metrics }))
              const origins = unique(
                records
                  .map((r) => [r.sourcePath || r.source, r.sourceHash].filter(Boolean).join(' · '))
                  .filter(Boolean),
              )
              const ids = records.map((r) => r.id).filter(Boolean)
              const source = [
                taskId ? 'taskId=' + taskId : '全项目',
                origins.length ? 'sources=' + origins.join(' ; ') : '',
                ids.length ? 'records=' + ids.join(',') : '',
              ]
                .filter(Boolean)
                .join(' | ')
              plot({
                name: dataset + '.csv',
                text: Papa.unparse(data, { columns: ['seed', 'method', ...metrics] }),
                taskId: taskId || '',
                source,
              })
            }}
          >
            绘制数据
          </Button>
        )}
        {!!rows.length && (
          <Button tone="primary" icon={BookOpen} onClick={insert}>
            插入论文
          </Button>
        )}
      </Head>
      <div className="box between wrap" style={{ marginBottom: 16 }}>
        <span>
          {task
            ? '当前实验 · ' +
              task.title +
              ' · ' +
              TASK_STATUSES[taskStatus(task, null, jobs || [])] +
              ' · ' +
              scoped.length +
              ' 条有效记录'
            : taskId
              ? '当前任务 · ' + taskId + ' · ' + scoped.length + ' 条有效记录'
              : '全项目总览 · 描述性汇总全部任务与未关联记录（同一方法跨任务合并） · ' +
                scoped.length +
                ' 条有效记录'}
        </span>
        {(task || taskId) && (
          <div className="row">
            {task && <Button onClick={() => go('tasks')}>返回任务</Button>}
            <Button onClick={() => focusTask('')}>查看全部记录</Button>
          </div>
        )}
        <small>
          来源文件：
          {[
            ...new Set(
              scoped
                .map((r) => r.sourcePath || r.source)
                .filter(Boolean),
            ),
          ].join('、') || '尚未记录'}
        </small>
      </div>
      {!rows.length ? (
        <div className="box">
          <Empty
            icon={ChartColumn}
            title="导入结果或完成一次实验"
            detail="选择本地结果文件，或在实验中心运行脚本。"
          >
            <Button icon={FileUp} tone="primary" onClick={() => open('import')}>
              导入结果
            </Button>
            <Button onClick={() => go('tasks')}>关联实验任务</Button>
            <Button icon={FlaskConical} onClick={() => go('experiments')}>
              打开实验中心
            </Button>
          </Empty>
        </div>
      ) : (
        <div className="stack roomy">
          <div className="between wrap">
            <div className="row">
              <span className="muted">数据集</span>
              <Select
                value={dataset}
                items={names}
                onChange={(e) => {
                  select(e.target.value)
                  pick('')
                }}
              />
              <small>
                {rows.length} 种方法 · {metrics.length} 项指标
              </small>
            </div>
            <Button icon={Sparkles} title="打开研究助手 (Ctrl+L)" onClick={() => open('assistant')}>
              问研究助手
            </Button>
          </div>
          <section className="box">
            <div className="between wrap">
              <h2>指标对比</h2>
              <div className="row">
                <Select
                  value={String(precision)}
                  onChange={(e) => setDigits(Number(e.target.value))}
                  items={[2, 3, 4, 5, 6].map((n) => [n, n + ' 位小数'])}
                />
                <Button
                  icon={Clipboard}
                  onClick={async () => {
                    await navigator.clipboard.writeText(tex)
                    toast('已复制 LaTeX 表格')
                  }}
                >
                  复制 LaTeX
                </Button>
                <Button
                  icon={ArrowDownToLine}
                  onClick={() =>
                    invoke('export', {
                      name: dataset + '.csv',
                      text: exportRuns(scoped.filter((x) => x.dataset === dataset)),
                    })
                  }
                >
                  原始记录
                </Button>
              </div>
            </div>
            <div className="scroll matrix">
              <table>
                <thead>
                  <tr>
                    <th>方法</th>
                    {metrics.map((m) => (
                      <th key={m}>
                        <button
                          title="切换指标优化方向"
                          onClick={() => change('directions', { ...p.directions, [m]: !dir(m) })}
                        >
                          {m}
                          {dir(m) ? <ArrowDown size={13} /> : <ArrowUp size={13} />}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, i) => (
                    <tr key={row.method}>
                      <td>
                        <b>
                          {dot(i)}
                          {row.method}
                        </b>
                      </td>
                      {metrics.map((m) => {
                        const cell = row.cells[m]
                        return (
                          <td key={m}>
                            {cell ? (
                              <button
                                className={cell.mean === best(rows, m, dir(m)) ? 'winner' : ''}
                                onClick={() =>
                                  open('trace', { cell, metric: m, method: row.method, dataset })
                                }
                              >
                                {format(cell, precision)}
                              </button>
                            ) : (
                              '—'
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <small>均值 ± 样本标准差 · 加粗为最优均值 · 点击表头切换方向，点击数值追溯来源</small>
          </section>
          <section className="box">
            <div className="between">
              <h2>各方法的种子分布</h2>
              <div className="row">
                <Select items={metrics} value={metric} onChange={(e) => pick(e.target.value)} />
                <Button
                  icon={Download}
                  onClick={() =>
                    invoke('export', {
                      name: dataset + '-' + metric + '.svg',
                      text: figure(table, metric, colors),
                    })
                  }
                >
                  导出 SVG
                </Button>
              </div>
            </div>
            <div className="plot">
              {rows.map(({ method, cells }, i) => {
                const cell = cells[metric]
                return (
                  <div className="plotrow" key={method} style={{ '--c': colors[i % colors.length] }}>
                    <b>{method}</b>
                    <div className="track">
                      {cell && (
                        <>
                          <i
                            className="bar"
                            style={{
                              left: pos(Math.min(0, cell.mean)),
                              width: pos(Math.abs(cell.mean) + min),
                            }}
                          />
                          {cell.records.map((r) => (
                            <button
                              key={r.id}
                              title={'Seed ' + r.seed + ' · ' + r.metrics[metric]}
                              style={{ left: pos(r.metrics[metric]) }}
                              onClick={() => open('run', r)}
                            />
                          ))}
                        </>
                      )}
                    </div>
                    <span>{cell ? cell.mean.toFixed(precision) : '—'}</span>
                  </div>
                )
              })}
            </div>
            <small>
              条形表示均值，圆点表示独立运行结果。横轴范围 {min.toFixed(3)} 至 {max.toFixed(3)}。
            </small>
          </section>
          <Comparison rows={rows} metric={metric} minimize={dir(metric)} />
          <Ablation
            rows={rows}
            table={table}
            metric={metric}
            minimize={dir(metric)}
            baseline={baseline}
            onBaseline={pickBaseline}
          />
          <section className="box stack">
            <div className="between wrap">
              <h2>分析报告</h2>
              <Button
                tone="primary"
                onClick={async () => {
                  const text = analysisReport({
                    table,
                    directions: p.directions,
                    task,
                    ablationRows: baseline ? ablation(table, metric, baseline, dir(metric)) : [],
                  })
                  if (task) {
                    const file = await invoke('flow', {
                      id: p.id,
                      op: 'saveReport',
                      taskId: task.id,
                      text,
                    })
                    toast('报告已写入 ' + file)
                  } else {
                    await invoke('export', { name: dataset + '-report.md', text })
                  }
                }}
              >
                生成 Markdown 报告
              </Button>
            </div>
            <small>报告包含均值、标准差和消融对照。若已关联实验，会写入该任务的 analysis 目录且不覆盖旧文件。</small>
          </section>
        </div>
      )}
    </>
  )
}

function Ablation({ table, metric, minimize, rows, baseline, onBaseline }) {
  const names = rows.filter((r) => r.cells[metric]).map((r) => r.method)
  if (names.length < 2) return null
  const base = names.includes(baseline) ? baseline : names[0]
  const items = ablation(table, metric, base, minimize)
  return (
    <section className="box stack">
      <div className="between wrap">
        <h2>
          消融实验 · {metric}（基线：{base}）
        </h2>
        <Select items={names} value={base} onChange={(e) => onBaseline(e.target.value)} />
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>方法</th>
              <th>全记录均值差</th>
              <th>配对平均差</th>
              <th>配对</th>
              <th>胜/平/负</th>
              <th>p</th>
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr key={row.method}>
                <td>{row.method}</td>
                <td>{row.delta.toFixed(5)}</td>
                <td>{row.difference == null ? '—' : row.difference.toFixed(5)}</td>
                <td>{row.count}</td>
                <td>
                  {row.wins}/{row.ties}/{row.losses}
                </td>
                <td>{row.p === null ? '—' : Number(row.p.toPrecision(5))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <small>
        基线 {base} · 指标方向：{minimize ? '越低越好（↓）' : '越高越好（↑）'}
        。全记录均值差 = 该方法全部有效记录均值 − 基线均值；配对平均差 = 同任务、同数据集、同字符串种子的共同种子配对（该方法 − 基线）均值，正差值表示该方法数值更高。
      </small>
    </section>
  )
}
export function Trace({ data }) {
  const { open } = useApp()
  const { cell, metric, method, dataset } = data
  return (
    <Modal title="结果溯源" wide>
      <div className="stack">
        <p>
          {dataset}　/　{method}　/　{metric}
        </p>
        <div className="highlight">
          {format(cell, 5)} <small>n = {cell.n}</small>
        </div>
        <p>均值为各次运行的算术平均。标准差分母为 n − 1，单次运行仅展示实际值。</p>
        {cell.records.map((r) => (
          <button key={r.id} className="projectline" onClick={() => open('run', r)}>
            <strong>Seed {r.seed}</strong>
            <span className="grow">{r.source}</span>
            <b>{r.metrics[metric].toFixed(6)}</b>
            <ChevronRight size={16} />
          </button>
        ))}
      </div>
    </Modal>
  )
}
export function RunInfo({ data: r }) {
  const { p, jobs, change, close, open, toast } = useApp()
  const task = (p.tasks || []).find((item) => item.id === r.taskId)
  const study = (p.studies || []).find((item) => item.id === r.studyId)
  const job = jobs.find((item) => item.id === r.jobId)
  return (
    <Modal title="实验记录" wide>
      <div className="stack">
        <h2>
          {r.dataset} / {r.method} / Seed {r.seed}
        </h2>
        <p>
          {date(r.at)} · {r.source} {r.row ? ' · 第 ' + r.row + ' 条记录' : ''}
        </p>
        {r.taskId && <small>实验任务 · {task?.title || r.taskId}</small>}
        {r.studyId && <small>实验方案 · {study?.title || r.studyId}</small>}
        <div className="pairlist">
          {Object.entries(r.metrics).map(([k, v]) => (
            <div key={k}>
              <small>{k}</small>
              <b>{v}</b>
            </div>
          ))}
        </div>
        <h3>参数与复现信息</h3>
        <Code>
          {JSON.stringify(r.params || {}, null, 2)}
          {r.command && '\n\n' + r.command}
          {r.version && '\n\n版本 / SHA-256\n' + r.version}
          {r.sourceHash && '\n\n来源文件 SHA-256\n' + r.sourceHash}
          {r.attemptPath && '\n\n批量输出目录下的运行日志路径\n' + r.attemptPath}
          {r.importedAt && '\n\n导入时间\n' + r.importedAt}
          {r.environment && '\n' + r.environment}
        </Code>
        {r.raw && (
          <details>
            <summary>查看导入原文</summary>
            <Code>{typeof r.raw === 'string' ? r.raw : JSON.stringify(r.raw, null, 2)}</Code>
          </details>
        )}
        <p>排除后，相同方法、数据集与种子的上一个可用版本自动参与统计。</p>
        <div className="row wrap">
          {job && <Button onClick={() => open('job', job)}>查看运行日志</Button>}
          <Button
            icon={r.excluded ? Undo2 : EyeOff}
            onClick={async () => {
              await change('exclude', r.id)
              close()
              toast('统计范围已更新')
            }}
          >
            {r.excluded ? '恢复记录' : '从统计中排除'}
          </Button>
          {(r.builtin || r.script) && (
            <Button icon={Play} tone="primary" onClick={() => open('launch', r)}>
              重新运行
            </Button>
          )}
        </div>
      </div>
    </Modal>
  )
}

export function Assistant() {
  const { table, names } = useTable()
  const { p, select, go, change, task, toast } = useApp()
  const [key, setKey] = useState('')
  const [question, setQ] = useState('总结主要发现、局限性和建议补充的实验。')
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const notes = checks(table, p.directions).join('\n')
  const prompt = question + '\n' + notes + '\n' + latex(table, p.directions)
  const text = answer || notes
  return (
    <Modal title="研究助手" wide>
      <div className="stack">
        {!table.rows.length ? (
          <Empty icon={Sparkles} title="添加实验数据后即可检查结果">
            <Button onClick={() => go('results')}>前往结果分析</Button>
          </Empty>
        ) : (
          <>
            <div className="between">
              <h3>本地检查</h3>
              <Select
                items={names}
                value={table.dataset}
                disabled={busy}
                onChange={(e) => {
                  select(e.target.value)
                  setAnswer('')
                }}
              />
            </div>
            <Code>{notes}</Code>
            <details>
              <summary>使用 DeepSeek 深入分析</summary>
              <div className="stack">
                <Field
                  label="DeepSeek API Key"
                  hint="留空使用本机加密密钥。发送内容为问题、当前表格和检查结果。"
                >
                  <input
                    type="password"
                    value={key}
                    autoComplete="off"
                    onChange={(e) => setKey(e.target.value)}
                  />
                </Field>
                <Field label="研究问题">
                  <textarea rows={3} value={question} onChange={(e) => setQ(e.target.value)} />
                </Field>
                <Button
                  icon={Sparkles}
                  disabled={busy || !question.trim()}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      setAnswer(await invoke('assist', { key: key.trim(), prompt }))
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  {busy ? '分析中…' : '发送给 DeepSeek Flash'}
                </Button>
              </div>
            </details>
            {answer && <Code>{answer}</Code>}
            <div className="row">
              <Button icon={Clipboard} onClick={() => navigator.clipboard.writeText(text)}>
                复制要点
              </Button>
              <Button
                icon={FileText}
                tone="primary"
                onClick={async () => {
                  await change(
                    'manuscript',
                    p.manuscript +
                      '\n\n% ' +
                      table.dataset +
                      ' 研究笔记\n% ' +
                      text.replaceAll('\n', '\n% ') +
                      '\n',
                  )
                  go('writing')
                }}
              >
                加入论文注释
              </Button>
              {task && (
                <Button
                  onClick={async () => {
                    const file = await invoke('flow', {
                      id: p.id,
                      op: 'saveReport',
                      taskId: task.id,
                      text: '# DeepSeek 分析\n\n' + text,
                    })
                    toast('已写入 ' + file)
                  }}
                >
                  保存到实验分析
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}
