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
export function Plot({ incoming }) {
  const { p, change, toast, task, go } = useApp()
  const [cfg, set] = useState(base)
  const [data, load] = useState({ columns: [], rows: [], name: '' })
  const [preview, show] = useState('')
  const [busy, wait] = useState('')
  const [request, ask] = useState('')
  const [reference, ref] = useState('')
  const [error, fail] = useState('')
  const [previous, undo] = useState(null)
  const [stale, mark] = useState(false)
  const fileRef = useRef()
  const { columns, rows, name } = data
  const isTSNE = cfg.kind === 'tsne'
  const generation = useRef(0)
  function edit(patch) {
    mark(true)
    set((c) => ({ ...c, ...patch }))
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
  function parse(text, name) {
    const res = Papa.parse(text.replace(/^\uFEFF/, ''), {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (s) => s.trim(),
    })
    const cols = res.meta.fields || []
    if (res.errors.length || res.meta.renamedHeaders || cols.length < 2 || !res.data.length)
      throw Error('请检查 CSV 列名、分隔符与数据行')
    generation.current++
    load({ columns: cols, rows: res.data, name })
    show('')
    fail('')
    undo(null)
    edit(mapping(cfg.kind, cols, res.data))
  }
  useEffect(() => {
    if (incoming)
      try {
        parse(incoming.text, incoming.name)
        if (incoming.config) edit({ ...incoming.config })
      } catch (e) {
        fail(e.message)
      }
  }, [incoming])
  async function file(f) {
    if (!f || busy) return
    if (f.size > 12 * 1024 * 1024) throw Error('单个文件上限 12 MB')
    if (f.type.startsWith('image/')) ref(await shrink(f))
    else parse(await f.text(), f.name)
  }
  async function draw(config, format = 'preview') {
    const current = generation.current
    fail('')
    wait('正在绘制…')
    try {
      const output = await invoke('plot', { rows, config, format })
      if (current !== generation.current) return
      if (format === 'preview') {
        show(output)
        mark(false)
      } else if (output) toast('图形已导出')
    } catch (e) {
      fail(e.message)
    } finally {
      wait('')
    }
  }
  async function agent() {
    const current = generation.current
    wait('正在调整样式…')
    fail('')
    try {
      const next = await invoke('style', {
        config: cfg,
        columns,
        instruction: request,
        image: reference,
      })
      if (current !== generation.current) return
      undo(cfg)
      edit(next)
      await draw(next)
    } catch (e) {
      fail(e.message)
    } finally {
      wait('')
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
        {task && (
          <Button
            disabled={!!busy || !preview}
            onClick={async () => {
              const pdf = await invoke('plot', {
                rows,
                config: cfg,
                format: 'pdf',
                raw: true,
              })
              const saved = await invoke('flow', {
                id: p.id,
                op: 'archivePlot',
                taskId: task.id,
                config: cfg,
                name: (name || 'figure').replace(/\.[^.]+$/, ''),
                png: preview,
                pdf,
              })
              toast('已归档到实验 figures：' + (saved.png || saved.config))
            }}
          >
            归档到当前实验
          </Button>
        )}
        {task && <Button onClick={() => go('tasks')}>返回 {task.title}</Button>}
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
            {error && <div className="error">{error}</div>}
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
