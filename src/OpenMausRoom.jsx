import { useEffect, useRef, useState } from 'react'
import { invoke } from './ui'
import './openmaus-room.css'

export function OpenMausRoom() {
  const mount = useRef(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const el = mount.current
    const id = crypto.randomUUID()
    let disposed = false
    let frame = 0
    const send = op => invoke('openmausWorkspace', { id, op, bounds: el.getBoundingClientRect().toJSON() })
    const resize = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { if (!disposed) void send('resize').catch(() => {}) })
    }
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    window.addEventListener('resize',resize)
    window.addEventListener('scroll',resize,true)
    const unsubscribe = window.evident.onOpenMausStopped(() => setError('本地聊天室服务已停止。'))
    setError('')
    setReady(false)
    send('show').then(() => { if (!disposed) setReady(true) })
      .catch(err => { if (!disposed) setError(err.message) })
    return () => {
      disposed = true
      unsubscribe()
      observer.disconnect()
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll',resize,true)
      window.removeEventListener('resize',resize)
      void send('hide').catch(() => {})
    }
  }, [attempt])
  return (
    <section className="openmaus-room" aria-label="OpenMaus 聊天室">
      <header className="openmaus-room-bar">
        <div><h2>OpenMaus 聊天室</h2><p>独立工作区 · 所有项目共用，旧会话保留在原聊天室</p></div>
        <button type="button" className="openmaus-rollback" onClick={() => {
          localStorage.setItem('evidentChatRoom','legacy')
          location.reload()
        }}>查看旧版聊天室</button>
      </header>
      <div className="openmaus-room-mount" ref={mount} role="status">
        {error ? <div>{error} <button onClick={() => setAttempt(n => n+1)}>重试</button></div>
          : !ready && '正在启动本地 OpenMaus 服务…'}
      </div>
    </section>
  )
}
