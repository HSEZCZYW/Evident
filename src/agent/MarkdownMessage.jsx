import ReactMarkdown from 'react-markdown'
import gfm from 'remark-gfm'
import katex from 'katex'
import 'katex/dist/katex.min.css'

function renderMath(text) {
  const parts = []
  const source = String(text || '')
  const pattern = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g
  let last = 0
  let match
  while ((match = pattern.exec(source))) {
    if (match.index > last) parts.push({ type: 'text', value: source.slice(last, match.index) })
    const expr = match[1] || match[2]
    try {
      parts.push({
        type: 'html',
        value: katex.renderToString(expr, { throwOnError: false, displayMode: Boolean(match[1]) }),
      })
    } catch {
      parts.push({ type: 'text', value: match[0] })
    }
    last = match.index + match[0].length
  }
  if (last < source.length) parts.push({ type: 'text', value: source.slice(last) })
  return parts
}

function MathText({ text }) {
  return renderMath(text).map((part, i) =>
    part.type === 'html' ? (
      <span key={i} dangerouslySetInnerHTML={{ __html: part.value }} />
    ) : (
      <span key={i}>{part.value}</span>
    ),
  )
}

export function MarkdownMessage({ text }) {
  return (
    <div className="agent-markdown">
      <ReactMarkdown
        remarkPlugins={[gfm]}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ children }) => <span>{children}</span>,
          p: ({ children }) => (
            <p>
              {Array.isArray(children)
                ? children.map((child, i) => (typeof child === 'string' ? <MathText key={i} text={child} /> : child))
                : typeof children === 'string'
                  ? <MathText text={children} />
                  : children}
            </p>
          ),
          code: ({ className, children }) => {
            const value = String(children || '').replace(/\n$/, '')
            const block = Boolean(className) || value.includes('\n')
            if (!block) return <code>{value}</code>
            return (
              <div className="agent-code">
                <button
                  type="button"
                  className="btn bare"
                  title="复制代码"
                  onClick={() => navigator.clipboard.writeText(value)}
                >
                  复制
                </button>
                <pre>
                  <code className={className}>{value}</code>
                </pre>
              </div>
            )
          },
          table: ({ children }) => (
            <div className="agent-table">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {text || ''}
      </ReactMarkdown>
    </div>
  )
}
