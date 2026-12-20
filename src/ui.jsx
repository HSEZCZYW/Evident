import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { X, ChevronDown, Inbox } from 'lucide-react'
export const Context = createContext(null)
export const useApp = () => useContext(Context)
export const invoke = (action, data) => window.evident.request(action, data)
export const item = (data) => ({ ...data, id: crypto.randomUUID(), at: new Date().toISOString() })
export const date = (value) =>
  new Date(value).toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
export function Button({ icon: Icon, children, tone = '', ...props }) {
  return (
    <button className={'btn ' + tone} aria-label={children ? undefined : props.title} {...props}>
      {Icon && <Icon size={16} />}
      {children}
    </button>
  )
}
export function Field({ label, children, hint }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}
export function Select({ items, ...props }) {
  return (
    <div className="select">
      <select {...props}>
        {items.map((x) => {
          const [value, label] = Array.isArray(x) ? x : [x, x]
          return (
            <option key={value} value={value}>
              {label}
            </option>
          )
        })}
      </select>
      <ChevronDown size={14} />
    </div>
  )
}
export function Head({ title, subtitle, children }) {
  return (
    <header className="pagehead">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      <div className="row wrap">{children}</div>
    </header>
  )
}
export function Empty({ icon: Icon = Inbox, title, detail, children }) {
  return (
    <div className="empty">
      <Icon size={28} strokeWidth={1.5} />
      <h3>{title}</h3>
      {detail && <p>{detail}</p>}
      <div className="row">{children}</div>
    </div>
  )
}
export function Modal({ title, children, wide = false, close }) {
  const app = useApp()
  const ref = useRef()
  const dismiss = close || app.close
  useEffect(() => {
    const el = ref.current
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      aria-label={typeof title === 'string' ? title : undefined}
      className={wide ? 'wide' : ''}
      ref={ref}
      onCancel={dismiss}
      onClick={(e) => {
        if (e.target === ref.current) dismiss()
      }}
    >
      <section>
        <div className="between modalhead">
          <h2>{title}</h2>
          <Button icon={X} onClick={dismiss} title="关闭" tone="bare" />
        </div>
        <div className="modalbody">
          <ErrorLine text={app.problem} />
          {children}
        </div>
      </section>
    </dialog>
  )
}
export function Submit({ label = '保存', onClick, disabled }) {
  const [pending, setPending] = useState(false)
  const { close } = useApp()
  return (
    <div className="actions">
      <Button onClick={close}>取消</Button>
      <Button
        tone="primary"
        disabled={disabled || pending}
        onClick={async () => {
          setPending(true)
          try {
            await onClick()
          } finally {
            setPending(false)
          }
        }}
      >
        {pending ? '处理中…' : label}
      </Button>
    </div>
  )
}
export function Tabs({ items, value, onChange }) {
  return (
    <div className="tabs">
      {items.map(([id, label]) => (
        <button
          key={id}
          aria-pressed={value === id}
          className={value === id ? 'on' : ''}
          onClick={() => onChange(id)}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
export function Code({ children }) {
  return <pre className="code">{children}</pre>
}
export function ErrorLine({ text }) {
  return text ? <div className="error">{text}</div> : null
}
export function Logo() {
  return (
    <div className="logo">
      <i />
      <i />
      <i />
    </div>
  )
}
