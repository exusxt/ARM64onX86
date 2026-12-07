import type { ReactElement, ReactNode } from 'react'
import { CheckCircle2, XCircle, Info } from 'lucide-react'
import { useApp } from '../state'

export function Card({ title, action, children, className = '' }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }): ReactElement {
  return (
    <section className={`panel p-4 ${className}`}>
      {(title || action) && (
        <header className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{title}</h2>
          {action}
        </header>
      )}
      {children}
    </section>
  )
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }): ReactElement {
  return (
    <div className="panel min-w-0 p-4">
      <div className="text-[11px] font-medium uppercase tracking-wider" style={{ color: 'var(--a64-muted)' }}>
        {label}
      </div>
      <div className="mt-1 min-w-0 break-words text-lg font-semibold leading-snug">{value}</div>
      {sub && (
        <div className="mt-0.5 truncate text-xs" style={{ color: 'var(--a64-muted)' }}>
          {sub}
        </div>
      )}
    </div>
  )
}

export function ProgressBar({ received, total }: { received: number; total: number }): ReactElement {
  const pct = total > 0 ? Math.min(100, (received / total) * 100) : 0
  return (
    <div className="h-2 w-full overflow-hidden rounded-full" style={{ background: 'var(--a64-panel2)' }}>
      <div
        className="h-full rounded-full transition-[width] duration-200"
        style={{ width: `${pct}%`, background: 'linear-gradient(90deg, var(--a64-accent), var(--a64-accent2))' }}
      />
    </div>
  )
}

export function Spinner({ size = 16 }: { size?: number }): ReactElement {
  return (
    <span
      className="inline-block animate-spin rounded-full"
      style={{ width: size, height: size, border: `2px solid var(--a64-borderlight)`, borderTopColor: 'var(--a64-accent)' }}
    />
  )
}

export function Pill({ kind, children }: { kind: 'good' | 'bad' | 'warn' | 'accent' | 'muted'; children: ReactNode }): ReactElement {
  const colors: Record<string, string> = {
    good: 'var(--a64-good)',
    bad: 'var(--a64-bad)',
    warn: 'var(--a64-warn)',
    accent: 'var(--a64-accent)',
    muted: 'var(--a64-muted)'
  }
  return (
    <span
      className="chip"
      style={{ background: `color-mix(in srgb, ${colors[kind]} 14%, transparent)`, color: colors[kind] }}
    >
      {children}
    </span>
  )
}

export function Modal({ title, onClose, children, footer, width = 720 }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number }): ReactElement {
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-6" onClick={onClose}>
      <div
        className="panel-deep flex max-h-full w-full flex-col overflow-hidden"
        style={{ maxWidth: width, background: 'var(--a64-panel)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between border-b px-5 py-3" style={{ borderColor: 'var(--a64-border)' }}>
          <h2 className="text-sm font-semibold">{title}</h2>
          <button className="btn-ghost h-8 w-8 !p-0" onClick={onClose} aria-label="Close">
            <XIcon />
          </button>
        </header>
        <div className="overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <footer className="flex justify-end gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--a64-border)' }}>
            {footer}
          </footer>
        )}
      </div>
    </div>
  )
}

function XIcon(): ReactElement {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6 6 18M6 6l12 12" /></svg>
}

export function Toasts(): ReactElement {
  const { toasts } = useApp()
  return (
    <div className="pointer-events-none fixed right-4 top-12 z-50 flex w-80 flex-col gap-2">
      {toasts.map((t) => {
        const color = t.kind === 'error' ? 'var(--a64-bad)' : t.kind === 'success' ? 'var(--a64-good)' : 'var(--a64-accent)'
        const Icon = t.kind === 'error' ? XCircle : t.kind === 'success' ? CheckCircle2 : Info
        return (
          <div
            key={t.id}
            className="flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm shadow-lg"
            style={{ background: 'var(--a64-panel2)', borderColor: color }}
          >
            <Icon size={16} className="mt-0.5 shrink-0" style={{ color }} />
            <span className="break-words">{t.message}</span>
          </div>
        )
      })}
    </div>
  )
}
