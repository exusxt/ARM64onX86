import type { ReactElement } from 'react'
import { useEffect, useState } from 'react'
import { Maximize2, Minimize2, Square, X } from 'lucide-react'

export default function TitleBar(): ReactElement {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    void window.api.windowIsMaximized().then(setMaximized)
    return window.api.onWindowMaximized(setMaximized)
  }, [])

  return (
    <div
      className="titlebar flex h-10 shrink-0 items-center justify-between border-b pl-4"
      style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-deep)' }}
      onDoubleClick={() => void window.api.windowToggleMaximize()}
    >
      <div className="flex items-center gap-2 text-sm font-semibold">
        <span
          className="inline-block h-2.5 w-2.5 rounded-full"
          style={{ background: 'var(--a64-accent)', boxShadow: 'var(--a64-glow)' }}
        />
        <span className="tracking-wide">ARM64onX86</span>
        <span className="ml-1 rounded bg-a64-panel2 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-widest" style={{ color: 'var(--a64-muted)' }}>
          Beta
        </span>
      </div>
      <div className="titlebar-controls flex h-full">
        <button
          className="flex h-full w-11 items-center justify-center text-a64-muted transition-colors hover:bg-a64-panel2 hover:text-a64-text"
          onClick={() => void window.api.windowMinimize()}
          aria-label="Minimize"
        >
          <Minimize2 size={15} />
        </button>
        <button
          className="flex h-full w-11 items-center justify-center text-a64-muted transition-colors hover:bg-a64-panel2 hover:text-a64-text"
          onClick={() => void window.api.windowToggleMaximize().then(setMaximized)}
          aria-label={maximized ? 'Restore' : 'Maximize'}
        >
          {maximized ? <Square size={13} /> : <Maximize2 size={14} />}
        </button>
        <button
          className="flex h-full w-11 items-center justify-center text-a64-muted transition-colors hover:bg-red-500 hover:text-white"
          onClick={() => void window.api.windowClose()}
          aria-label="Close"
        >
          <X size={16} />
        </button>
      </div>
    </div>
  )
}
