import { useMemo, useState } from 'react'
import { Button } from './ui'
import { buildHandoff } from '../desktop/continuity.mjs'

export function RoomHandoff({ project, jobs, value, onChange, disabled }) {
  const [selected, setSelected] = useState('')
  const studies = project.studies || []
  const study = studies.find((item) => item.id === (value?.studyId || selected))
  const { card, error } = useMemo(() => {
    if (!study) return {}
    try {
      return { card: buildHandoff(project, jobs, { taskId: study.taskId, studyId: study.id }) }
    } catch (e) {
      return { error: e.message }
    }
  }, [project, jobs, study])
  const changed = value && value.signature !== card?.attachmentSignature
  return (
    <details className="room-handoff">
      <summary>
        {changed ? '交接卡已变化，请重新附加' : value ? '已附加交接卡 · ' + study?.title : '附加实验交接卡'}
      </summary>
      <div className="row wrap">
        <select aria-label="交接方案" value={study?.id || ''} disabled={disabled || !!value}
          onChange={(e) => setSelected(e.target.value)}>
          <option value="">选择实验方案</option>
          {studies.map((s) => <option key={s.id} value={s.id}>
            {project.tasks?.find((t) => t.id === s.taskId)?.title || '已移除任务'} · {s.title}
          </option>)}
        </select>
        {value ? (
          <Button type="button" disabled={disabled} onClick={() => onChange(null)}>移除交接卡</Button>
        ) : (
          <Button type="button" disabled={disabled || !card?.canShare} onClick={() => onChange({
            studyId: card.studyId, taskId: card.taskId, signature: card.attachmentSignature,
          })}>附加到本次消息</Button>
        )}
      </div>
      <small>发送时会将下方内容交给所选模型，不附带工作目录或写入授权。</small>
      {error && <div role="alert">{error}</div>}
      {card && !card.canShare && <div role="alert">当前记忆规则禁止分享此交接卡。</div>}
      {card?.canShare && <pre>{card.markdown}</pre>}
    </details>
  )
}
