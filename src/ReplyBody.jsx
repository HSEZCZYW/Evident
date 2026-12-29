import { useState } from 'react'
import { Button } from './ui'
import { MarkdownMessage } from './agent/MarkdownMessage'
import { foldReplyText } from './reply-view.mjs'

export function ReplyBody({ text, truncated = false }) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState('')
  const full = String(text ?? '')
  const view = foldReplyText(full, expanded)

  async function copy() {
    try {
      await navigator.clipboard.writeText(full)
      setCopied('已复制')
    } catch {
      setCopied('复制失败')
    }
  }

  return (
    <div className="reply-body">
      <MarkdownMessage text={view.text} />
      {view.folded && (
        <small className="reply-fold-note">
          {truncated
            ? '已折叠显示；内容已截断，仅保留部分。'
            : `已折叠显示，全文完整保留（共 ${view.fullLength} 字）。`}
        </small>
      )}
      <div className="reply-actions">
        {view.foldable && (
          <Button type="button" tone="bare" onClick={() => setExpanded((value) => !value)}>
            {expanded ? '收起' : '展开全文'}
          </Button>
        )}
        <Button type="button" tone="bare" onClick={copy}>
          {truncated ? '复制已保留内容' : '复制全文'}
        </Button>
        {copied && <small role="status">{copied}</small>}
      </div>
    </div>
  )
}
