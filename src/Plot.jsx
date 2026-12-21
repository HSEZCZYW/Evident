import { useState, useRef, useEffect } from 'react'
import Papa from 'papaparse'
import { Sparkles, FileUp, Play, Download, ImagePlus, Save } from 'lucide-react'
import { Button, Field, Select, Head, Empty, useApp, invoke } from './ui'

const types = [
  ['line', '折线图'],
  ['bar', '分组柱状图'],
  ['scatter', '散点图'],
  ['robust', '鲁棒性曲线'],
  ['tsne', 't-SNE 降维'],
]
const base = {
  kind: 'line',
  x: '',
  ys: [],
  group: '',
  colors: '#C44E52 #4C72B0 #55A868 #8172B2 #CC79A7 #8C6D31 #00A6B6 #DD8452',
  markers: 'o s ^ D v X P h',
  font: 'Times New Roman',
  size: 15,
  line: 2.4,
  markerSize: 9,
  bold: true,
  tickBold: true,
  grid: true,
  hatch: false,
  legend: true,
  band: false,
  title: '',
  xlabel: '',
  ylabel: '',
  width: 6.5,
  height: 4.8,
  perplexity: 35,
}
const presets = {
  line: base,
  bar: { ...base, colors: '#A8D8B9 #85B8CB #F3D291 #E76F51', hatch: true, width: 9 },
  robust: { ...base, colors: '#E76F51 #85B8CB #A8D8B9 #F3D291', band: true },
  scatter: { ...base, band: true },
  tsne: { ...base, width: 7, height: 7, markerSize: 6, markers: 'o', grid: false },
}
async function shrink(file) {
  const bitmap = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  const ratio = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height))
  canvas.width = bitmap.width * ratio
  canvas.height = bitmap.height * ratio
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  return canvas.toDataURL('image/png')
}
function sourceText(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}
function columnsOf(records) {
  const columns = []
  const seen = new Set()
  for (const row of records || []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key)
        columns.push(key)
      }
    }
  }
  return columns
}
export function Plot({ incoming }) {
  const { p, change, toast, task: currentTask, go } = useApp()
  const [cfg, set] = useState(base)
  const [data, load] = useState({ columns: [], rows: [], name: '' })
  const [preview, show] = useState('')
  const [busy, wait] = useState('')
  const [request, ask] = useState('')
  const [reference, ref] = useState('')
  const [error, fail] = useState('')
  const [previous, undo] = useState(null)
  const [stale, mark] = useState(false)
  const [source, setSource] = useState('')
  const [targetId, setTargetId] = useState('')
  const [archiving, setArchiving] = useState(false)
  const [archiveNote, setArchiveNote] = useState(null)
  const fileRef = useRef()
  const { columns, rows, name } = data
  const isTSNE = cfg.kind === 'tsne'
  const generation = useRef(0)
  const drawToken = useRef(0)
  const busyRef = useRef(false)
  const busyToken = useRef(0)
  const archiveRef = useRef(false)
  const committed = useRef(null)
  const fileToken = useRef(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  function beginBusy(message) {
    const token = ++busyToken.current
    busyRef.current = true
    fail('')
    if (message) wait(message)
    return token
  }
  function endBusy(token) {
    if (busyToken.current !== token) return
    busyRef.current = false
    if (alive.current) wait('')
  }
  function edit(patch) {
    generation.current++
    committed.current = null
    mark(true)
    setArchiveNote(null)
    set((c) => ({ ...c, ...patch }))
  }
  function replaceConfig(next, dirty = true) {
    generation.current++
    committed.current = null
    mark(dirty)
    setArchiveNote(null)
    set(next)
  }
  function numeric(list, records) {
    return list.filter((k) =>
      records.every((r) => String(r[k] ?? '').trim() !== '' && Number.isFinite(Number(r[k]))),
    )
  }
  function mapping(kind, cols, records) {
    const numbers = numeric(cols, records)
    const group = cols.find((c) => /^(label|class|method|model|group|类别|方法|标签)$/i.test(c)) || ''
    const x =
      cols.find((c) => /^(noise|ratio|x|epoch|std|alpha|噪声)$/i.test(c)) ||
      cols.find((c) => c !== group) ||
      cols[0]
    const ys = numbers.filter(
      (c) => c !== group && (kind === 'tsne' || c !== x) && !/^(seed|id)$/i.test(c),
    )
    return { kind, x, group, ys: kind === 'tsne' ? ys : ys.slice(0, 8) }
  }
  function resetForData(cols, records, fileName) {
    generation.current++
    committed.current = null
    load({ columns: cols, rows: records, name: fileName })
    show('')
    fail('')
    undo(null)
    mark(true)
  }
  function parse(text, fileName) {
    const res = Papa.parse(text.replace(/^\uFEFF/, ''), {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (s) => s.trim(),
    })
    const cols = res.meta.fields || []
    if (res.errors.length || res.meta.renamedHeaders || cols.length < 2 || !res.data.length)
      throw Error('请检查 CSV 列名、分隔符与数据行')
    resetForData(cols, res.data, fileName)
    set((c) => ({ ...c, ...mapping(c.kind, cols, res.data) }))
    return { columns: cols, rows: res.data }
  }
  async function renderPreview(config, records, labelName) {
    const gen = generation.current
    const token = ++drawToken.current
    try {
      const output = await invoke('plot', { rows: records, config, format: 'preview' })
      if (!alive.current) return false
      if (gen !== generation.current || token !== drawToken.current) return false
      show(output)
      mark(false)
      committed.current = { rows: records, config, name: labelName ?? name }
      return true
    } catch (e) {
      if (alive.current && gen === generation.current && token === drawToken.current) fail(e.message)
      return false
    }
  }
  async function drawIncoming(config, records, labelName) {
    const token = beginBusy('正在绘制…')
    try {
      await renderPreview(config, records, labelName)
    } finally {
      endBusy(token)
    }
  }
  useEffect(() => {
    if (!incoming) return
    try {
      const nextSource = sourceText(incoming.source)
      const nextTarget = incoming.taskId || ''
      setSource(nextSource)
      setTargetId(nextTarget)
      setArchiveNote(null)
      if (Array.isArray(incoming.rows)) {
        const records = incoming.rows
        const cols =
          Array.isArray(incoming.columns) && incoming.columns.length
            ? incoming.columns
            : columnsOf(records)
        if (!records.length || !cols.length) throw Error('绘图配置中没有可用的数据行')
        const fileName = incoming.name || ''
        resetForData(cols, records, fileName)
        const config = incoming.config || { ...base, ...mapping(cfg.kind, cols, records) }
        replaceConfig(config, true)
        drawIncoming(config, records, fileName)
      } else if (typeof incoming.text === 'string') {
        const parsed = parse(incoming.text, incoming.name || '')
        if (incoming.config) {
          replaceConfig(incoming.config, true)
          if (incoming.redraw) drawIncoming(incoming.config, parsed.rows, incoming.name || '')
        }
      } else if (incoming.config) {
        replaceConfig(incoming.config, true)
      }
    } catch (e) {
      fail(e.message)
    }
  }, [incoming])
  async function file(f) {
    if (!f || busyRef.current) return
    const token = ++fileToken.current
    try {
      if (f.size > 12 * 1024 * 1024) throw Error('单个文件上限 12 MB')
      if (f.type.startsWith('image/')) {
        const picture = await shrink(f)
        if (!alive.current || token !== fileToken.current) return
        ref(picture)
        return
      }
      const text = await f.text()
      if (!alive.current || token !== fileToken.current) return
      parse(text, f.name)
      setSource('')
      setTargetId('')
      setArchiveNote(null)
      fail('')
    } catch (e) {
      if (alive.current && token === fileToken.current) fail(e.message)
    }
  }
  async function draw(config = cfg, format = 'preview') {
    if (!rows.length) return
    if (busyRef.current) return
    const token = beginBusy('正在绘制…')
    if (format === 'preview') {
      setArchiveNote(null)
      try {
        await renderPreview(config, rows, name)
      } finally {
        endBusy(token)
      }
      return
    }
    try {
      const output = await invoke('plot', { rows, config, format })
      if (alive.current && output) toast('图形已导出')
    } catch (e) {
      if (alive.current) fail(e.message)
    } finally {
      endBusy(token)
    }
  }
  async function agent() {
    if (busyRef.current) return
    const gen = generation.current
    const token = beginBusy('正在调整样式…')
    try {
      const next = await invoke('style', {
        config: cfg,
        columns,
        instruction: request,
        image: reference,
      })
      if (!alive.current || gen !== generation.current) return
      undo(cfg)
      replaceConfig(next, true)
      await renderPreview(next, rows, name)
    } catch (e) {
      if (alive.current && gen === generation.current) fail(e.message)
    } finally {
      endBusy(token)
    }
  }
  function input(k, label, type = 'text') {
    return (
      <Field key={k} label={label}>
        <input
          type={type}
          step="any"
          value={cfg[k]}
          onChange={(e) => edit({ [k]: type === 'number' ? Number(e.target.value) : e.target.value })}
        />
      </Field>
    )
  }
  const tasks = p.tasks || []
  const boundTask = tasks.find((t) => t.id === targetId)
  const canArchive = !!boundTask && !!preview && !stale && !busy && !archiving && rows.length > 0
  async function archive() {
    if (archiveRef.current || !canArchive) return
    const snapshot = committed.current
    if (!snapshot) return
    const task = boundTask
    const png = preview
    const payloadRows = snapshot.rows
    const payloadConfig = snapshot.config
    const payloadSource = sourceText(source)
    const payloadName = (snapshot.name || name || 'figure').replace(/\.[^.]+$/, '') || 'figure'
    archiveRef.current = true
    setArchiving(true)
    setArchiveNote(null)
    try {
      const pdf = await invoke('plot', {
        rows: payloadRows,
        config: payloadConfig,
        format: 'pdf',
        raw: true,
      })
      const saved = await invoke('flow', {
        id: p.id,
        op: 'archivePlot',
        taskId: task.id,
        name: payloadName,
        rows: payloadRows,
        config: payloadConfig,
        source: payloadSource,
        png,
        pdf,
      })
      if (!alive.current) return
      const message = '已归档到实验 figures：' + (saved?.png || saved?.config || '')
      setArchiveNote({ ok: true, text: message })
      toast(message)
    } catch (e) {
      if (!alive.current) return
      setArchiveNote({ ok: false, text: '归档失败：' + (e?.message || String(e)) })
    } finally {
      archiveRef.current = false
      if (alive.current) setArchiving(false)
    }
  }
  const returnTask = boundTask || currentTask
  return (
    <div
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        file(e.dataTransfer.files[0])
      }}
    >
      <Head
        title="科研绘图"
        subtitle={
          name
            ? name + ' · ' + rows.length + ' 行 · ' + columns.length + ' 列'
            : '将 CSV 拖到这里，或从实验目录打开数据'
        }
      >
        <input
          type="file"
          hidden
          ref={fileRef}
          accept=".csv,.tsv"
          onChange={(e) => {
            file(e.target.files[0])
            e.target.value = ''
          }}
        />
        <Button icon={FileUp} onClick={() => fileRef.current.click()}>
          选择 CSV
        </Button>
        <Button
          tone="primary"
          icon={Play}
          disabled={!!busy || !rows.length || !cfg.ys.length}
          onClick={() => draw(cfg)}
        >
          绘制图形
        </Button>
        {(tasks.length > 0 || targetId) && (
          <Button disabled={!canArchive} onClick={archive}>
            归档到当前实验
          </Button>
        )}
        {returnTask && <Button onClick={() => go('tasks')}>返回 {returnTask.title}</Button>}
      </Head>
      <div className="plotstudio">
        <div className="stack">
          <div className="box">
            <div className="between wrap">
              <h3>画布 {preview && stale && <em>设置已变更</em>}</h3>
              <div className="row">
                {['png', 'pdf', 'svg'].map((t) => (
                  <Button
                    key={t}
                    disabled={!rows.length || !!busy}
                    icon={Download}
                    onClick={() => draw(cfg, t)}
                  >
                    {t.toUpperCase()}
                  </Button>
                ))}
              </div>
            </div>
            <div className="between wrap">
              <small>
                任务：{boundTask ? boundTask.title : '未绑定'}
                {boundTask ? (boundTask.remote ? ' · SSH' : ' · 本机') : ''}
                {' · '}来源文件：{source || (name ? '手动导入 ' + name : '未载入')}
                {' · '}有效行数：{rows.length}
              </small>
              {(tasks.length > 0 || targetId) && (
                <Field label="归档任务">
                  <Select
                    disabled={archiving || !!busy}
                    items={[
                      ['', '选择任务'],
                      ...tasks.map((t) => [t.id, t.title]),
                    ]}
                    value={boundTask ? targetId : ''}
                    onChange={(e) => {
                      setTargetId(e.target.value)
                      setArchiveNote(null)
                    }}
                  />
                </Field>
              )}
            </div>
            {error && <div className="error">{error}</div>}
            {archiveNote &&
              (archiveNote.ok ? (
                <p>{archiveNote.text}</p>
              ) : (
                <div className="error">{archiveNote.text}</div>
              ))}
            {archiving && <p>正在归档…</p>}
            {preview ? (
              <img className="preview" src={preview} />
            ) : (
              <Empty
                icon={FileUp}
                title={name ? '已载入 ' + name : '拖入 CSV / TSV'}
                detail={name ? '检查数据列后点击绘制图形' : '支持宽表、多方法长表及带类别标签的特征矩阵'}
              >
                <Button onClick={() => fileRef.current.click()}>浏览文件</Button>
              </Empty>
            )}
            {busy && <p>{busy}</p>}
          </div>
          <div className="box stack">
            <h3>DeepSeek 绘图助手</h3>
            <textarea
              rows={3}
              value={request}
              onChange={(e) => ask(e.target.value)}
              placeholder="例如：第一条曲线用实心三角，第二条用方块，字号 18，刻度加粗，参考图中的配色。"
            />
            {reference && (
              <div className="row">
                <img src={reference} width="110" />
                <Button onClick={() => ref('')}>移除参考图</Button>
              </div>
            )}
            <div className="row wrap">
              <label className="btn">
                <ImagePlus size={15} />
                参考图
                <input
                  hidden
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(e) => file(e.target.files[0])}
                />
              </label>
              {previous && (
                <Button
                  onClick={() => {
                    edit(previous)
                    undo(null)
                  }}
                >
                  还原设置
                </Button>
              )}
              <Button
                icon={Sparkles}
                tone="primary"
                disabled={!!busy || !rows.length || (!request && !reference)}
                onClick={agent}
              >
                调整并绘制
              </Button>
            </div>
            <small>向 DeepSeek 发送要求、列名、绘图设置和所选参考图。数据行由本机 Python 绘制。</small>
          </div>
        </div>
        <fieldset className="box stack" disabled={!!busy}>
          <div className="between">
            <h3>绘图设置</h3>
            <Button
              icon={Save}
              tone="bare"
              onClick={async () => {
                await change('styles', { ...p.styles, [cfg.kind]: cfg })
                toast('已保存当前图型样式')
              }}
            >
              保存样式
            </Button>
          </div>
          <Select
            items={types}
            value={cfg.kind}
            onChange={(e) => {
              const kind = e.target.value
              edit({ ...presets[kind], ...mapping(kind, columns, rows) })
            }}
          />
          <div className="row">
            <Button
              onClick={() =>
                edit({ ...presets[cfg.kind], kind: cfg.kind, x: cfg.x, ys: cfg.ys, group: cfg.group })
              }
            >
              HGSC 预设
            </Button>
            <Button
              disabled={!p.styles?.[cfg.kind]}
              onClick={() => edit({ ...p.styles[cfg.kind], x: cfg.x, ys: cfg.ys, group: cfg.group })}
            >
              我的样式
            </Button>
          </div>
          {!!columns.length && (
            <>
              {!isTSNE && (
                <Field label="横轴">
                  <Select
                    items={columns}
                    value={cfg.x}
                    onChange={(e) =>
                      edit({ x: e.target.value, ys: cfg.ys.filter((y) => y !== e.target.value) })
                    }
                  />
                </Field>
              )}
              <Field label={isTSNE ? '类别标签' : '分组列'}>
                <Select
                  items={[['', '无分组'], ...columns]}
                  value={cfg.group}
                  onChange={(e) =>
                    edit({ group: e.target.value, ys: cfg.ys.filter((y) => y !== e.target.value) })
                  }
                />
              </Field>
              <b>{isTSNE ? '特征列' : '纵轴指标'}</b>
              <div className="choices">
                {columns
                  .filter((c) => c !== cfg.group && (isTSNE || c !== cfg.x))
                  .map((c) => (
                    <label key={c}>
                      <input
                        type="checkbox"
                        checked={cfg.ys.includes(c)}
                        onChange={(e) =>
                          edit({ ys: e.target.checked ? [...cfg.ys, c] : cfg.ys.filter((y) => y !== c) })
                        }
                      />
                      {c}
                    </label>
                  ))}
              </div>
            </>
          )}
          {isTSNE && input('perplexity', 'Perplexity（种子 42）', 'number')}
          {cfg.kind === 'robust' && <small>相同横轴与分组的重复观测绘制均值及 ±1 样本标准差。</small>}
          {input('title', '标题')}
          <div className="cols">
            {input('xlabel', '横轴标签')}
            {input('ylabel', '纵轴标签')}
          </div>
          {input('colors', '颜色（空格分隔）')}
          {input('markers', '标记（o s ^ D v * X P）')}
          {input('font', '字体')}
          <div className="cols">
            {[
              ['size', '字号'],
              ['line', '线宽'],
              ['markerSize', '标记大小'],
              ['width', '宽度 / in'],
              ['height', '高度 / in'],
            ].map(([k, t]) => input(k, t, 'number'))}
          </div>
          <div className="choices">
            {[
              ['bold', '标签加粗'],
              ['tickBold', '数字加粗'],
              ['legend', '图例'],
              ['grid', '网格'],
              ['band', '误差范围'],
              ['hatch', '柱体纹理'],
            ].map(([k, t]) => (
              <label key={k}>
                <input
                  type="checkbox"
                  checked={cfg[k]}
                  onChange={(e) => edit({ [k]: e.target.checked })}
                />
                {t}
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </div>
  )
}
