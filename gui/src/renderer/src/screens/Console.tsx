import type { ReactElement } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Eraser, FileDown, FolderOpen, MonitorCog, Square } from 'lucide-react'
import type { LogEntry, VmRuntimeEvent } from '../../../shared/types'
import { Card, Pill } from '../components/Ui'
import { useApp } from '../state'

interface Line {
  key: number
  time: string
  level: 'info' | 'warn' | 'error'
  text: string
}

function stamp(t?: string): string {
  const d = t ? new Date(t) : new Date()
  return d.toLocaleTimeString(undefined, { hour12: false })
}

export default function ConsoleScreen(): ReactElement {
  const { running, refreshRunning, toast } = useApp()
  const [lines, setLines] = useState<Line[]>([])
  const [autoScroll, setAutoScroll] = useState(true)
  const keyRef = useRef(0)
  const scrollRef = useRef<HTMLDivElement>(null)

  const append = useCallback((text: string, level: Line['level'], time?: string) => {
    setLines((prev) => {
      const next = [...prev, { key: ++keyRef.current, time: stamp(time), level, text }]
      return next.length > 1000 ? next.slice(next.length - 1000) : next
    })
  }, [])

  // Load persisted history, then stream live events.
  useEffect(() => {
    void window.api.logHistory().then((history: LogEntry[]) => {
      setLines([])
      history.forEach((l) => append(l.message, l.level, l.time ?? undefined))
    })
    return window.api.onQemuEvent((ev: VmRuntimeEvent) => {
      if (ev.type === 'log' && ev.message) append(ev.message, ev.level ?? 'info', ev.timestamp)
      else if (ev.type === 'started') append(`VM started — ${ev.message ?? ''}`, 'info', ev.timestamp)
      else if (ev.type === 'stopped') append(`VM stopped — ${ev.message ?? ''}`, 'warn', ev.timestamp)
      else if (ev.type === 'error') append(`ERROR — ${ev.message ?? ''}`, 'error', ev.timestamp)
    })
  }, [append])

  useEffect(() => {
    const el = scrollRef.current
    if (el && autoScroll) el.scrollTop = el.scrollHeight
  }, [lines, autoScroll])

  async function stopVm(id: string): Promise<void> {
    const r = await window.api.stopVm(id)
    toast(r.message, r.ok ? 'success' : 'error')
    await refreshRunning()
  }

  const levelColor: Record<Line['level'], string> = {
    info: 'var(--a64-muted)',
    warn: 'var(--a64-warn)',
    error: 'var(--a64-bad)'
  }

  return (
    <div className="mx-auto flex h-full max-w-5xl flex-col space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Console</h1>
          <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
            Live QEMU output for every VM, plus the rolling log on disk.
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn-secondary" onClick={() => setLines([])}>
            <Eraser size={15} /> Clear
          </button>
          <button className="btn-secondary" onClick={() => void window.api.exportLog().then((r) => toast(r.message, r.ok ? 'success' : 'error'))}>
            <FileDown size={15} /> Export log
          </button>
          <button className="btn-secondary" onClick={() => void window.api.openLogsFolder()}>
            <FolderOpen size={15} /> Logs folder
          </button>
        </div>
      </header>

      <Card
        title="Running VMs"
        action={
          <button className="btn-secondary" onClick={() => void refreshRunning()}>
            <MonitorCog size={15} /> Refresh
          </button>
        }
      >
        {running.length === 0 ? (
          <div className="py-3 text-sm" style={{ color: 'var(--a64-muted)' }}>
            No VMs are running. Start one from the Virtual Machines screen — a separate QEMU window opens and this log
            starts streaming its output.
          </div>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {running.map((r) => (
              <li key={r.id} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
                <Pill kind="good">{r.name}</Pill>
                <span style={{ color: 'var(--a64-muted)' }}>pid {r.pid}</span>
                <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => void stopVm(r.id)}>
                  <Square size={11} /> Stop
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div
        className="panel-deep flex min-h-0 flex-1 flex-col overflow-hidden"
        onWheel={() => {
          const el = scrollRef.current
          if (el) setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 40)
        }}
      >
        <div className="flex items-center justify-between border-b px-4 py-2 text-xs" style={{ borderColor: 'var(--a64-border)', color: 'var(--a64-muted)' }}>
          <span>QEMU output</span>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
            Auto-scroll
          </label>
        </div>
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3 font-mono text-[12px] leading-relaxed">
          {lines.length === 0 ? (
            <span style={{ color: 'var(--a64-muted)' }}>Waiting for QEMU output…</span>
          ) : (
            lines.map((l) => (
              <div key={l.key} className="whitespace-pre-wrap break-all">
                <span style={{ color: 'var(--a64-borderlight)' }}>[{l.time}]</span>{' '}
                <span style={{ color: levelColor[l.level] }}>{l.text}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
