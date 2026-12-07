import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Maximize2, Minimize2, Monitor, Square } from 'lucide-react'
import type { RunningVm, VncStatus } from '../../../shared/types'
import { Card, Pill } from '../components/Ui'
import { useApp } from '../state'

interface CanvasState {
  width: number
  height: number
  stride: number
  image: ImageData
}

/** Maps an X11 keysym (subset useful for a Windows guest). */
function keysymFor(code: string): number | null {
  const map: Record<string, number> = {
    Enter: 0xff0d,
    Backspace: 0xff08,
    Tab: 0xff09,
    Escape: 0xff1b,
    Space: 0x0020,
    Minus: 0x002d,
    Equal: 0x003d,
    BracketLeft: 0x005b,
    BracketRight: 0x005d,
    Backslash: 0x005c,
    Semicolon: 0x003b,
    Quote: 0x0027,
    Backquote: 0x0060,
    Comma: 0x002c,
    Period: 0x002e,
    Slash: 0x002f,
    ArrowUp: 0xff52,
    ArrowDown: 0xff54,
    ArrowLeft: 0xff51,
    ArrowRight: 0xff53,
    Home: 0xff50,
    End: 0xff57,
    PageUp: 0xff55,
    PageDown: 0xff56,
    Delete: 0xffff,
    Insert: 0xff63,
    CapsLock: 0xffe5,
    ShiftLeft: 0xffe1,
    ShiftRight: 0xffe2,
    ControlLeft: 0xffe3,
    ControlRight: 0xffe4,
    AltLeft: 0xffe9,
    AltRight: 0xffea,
    MetaLeft: 0xffeb,
    MetaRight: 0xffec,
    F1: 0xffbe,
    F2: 0xffbf,
    F3: 0xffc0,
    F4: 0xffc1,
    F5: 0xffc2,
    F6: 0xffc3,
    F7: 0xffc4,
    F8: 0xffc5,
    F9: 0xffc6,
    F10: 0xffc7,
    F11: 0xffc8,
    F12: 0xffc9
  }
  if (map[code] !== undefined) return map[code]
  if (/^Digit(\d)$/.test(code)) return 0x0030 + Number(RegExp.$1)
  if (/^Key([A-Z])$/.test(code)) return 0x0061 + (code.charCodeAt(3) - 0x41)
  if (/^F(\d{1,2})$/.test(code)) {
    const n = Number(RegExp.$1)
    if (n >= 1 && n <= 12) return 0xffbe + n - 1
  }
  return null
}

/**
 * Translates DOM pointer buttons into the RFB button mask. The values are not
 * interchangeable: DOM uses 1=left, 2=right, 4=middle while RFB expects
 * 1=left, 2=middle, 4=right.
 */
function rfbButtons(domButtons: number): number {
  let mask = 0
  if (domButtons & 1) mask |= 1
  if (domButtons & 2) mask |= 4
  if (domButtons & 4) mask |= 2
  return mask
}

/**
 * Paints the BGRA dirty rectangles received from the main process onto a
 * <canvas> and forwards pointer/keyboard input back to QEMU. Coordinates are
 * handled in the canvas's natural pixel space and scaled for display with CSS,
 * so the framebuffer rects map 1:1 to source pixels.
 */
function VncCanvas({ vmId }: { vmId: string }): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const stateRef = useRef<CanvasState | null>(null)
  const [status, setStatus] = useState<VncStatus>({ vmId, connected: false, width: 0, height: 0 })
  const [fullscreen, setFullscreen] = useState(false)

  useEffect(() => {
    const onChange = (): void => setFullscreen(document.fullscreenElement === frameRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  /** Enters/leaves real fullscreen; Esc and the on-screen button leave it. */
  async function toggleFullscreen(): Promise<void> {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (frameRef.current) await frameRef.current.requestFullscreen()
    } catch {
      // Fullscreen can be refused by the window manager; keep the app usable.
    }
  }

  useEffect(() => {
    const offFrame = window.api.onVncFrame((frame) => {
      if (frame.vmId !== vmId) return
      const canvas = canvasRef.current
      if (!canvas) return
      let st = stateRef.current
      // (Re)create the backing store when the framebuffer size changes, but
      // still paint this very frame — the old code skipped it and left the
      // canvas blank until the next (possibly much later) rectangle arrived.
      if (!st || st.width !== frame.width || st.height !== frame.height) {
        st = { width: frame.width, height: frame.height, stride: frame.width, image: new ImageData(frame.width, frame.height) }
        stateRef.current = st
        canvas.width = frame.width
        canvas.height = frame.height
        setStatus((s) => (s.width === frame.width && s.height === frame.height ? s : { ...s, width: frame.width, height: frame.height }))
      }
      const data = st.image.data
      for (const r of frame.rects) {
        const src = r.data
        for (let yy = 0; yy < r.h; yy++) {
          let dst = ((r.y + yy) * st.width + r.x) * 4
          let s = yy * r.w * 4
          const end = s + r.w * 4
          // The guest sends B,G,R,X; a canvas ImageData is R,G,B,A.
          while (s < end) {
            data[dst] = src[s + 2]
            data[dst + 1] = src[s + 1]
            data[dst + 2] = src[s]
            data[dst + 3] = 255
            dst += 4
            s += 4
          }
        }
      }
      const ctx = canvas.getContext('2d')
      if (ctx) ctx.putImageData(st.image, 0, 0)
    })
    const offStatus = window.api.onVncStatus((st) => {
      if (st.vmId === vmId) setStatus(st)
    })
    void window.api.vncOpen(vmId)
    return () => {
      offFrame()
      offStatus()
      void window.api.vncClose(vmId)
    }
  }, [vmId])

  function pointer(ev: React.PointerEvent<HTMLCanvasElement>): void {
    const el = ev.currentTarget
    // preventDefault below suppresses the browser's implicit focus, so move
    // focus manually or the canvas never receives key events.
    if (ev.type === 'pointerdown' && document.activeElement !== el) el.focus()
    const rect = el.getBoundingClientRect()
    // In fullscreen the canvas box fills the screen and the framebuffer is
    // letterboxed inside it, so map onto the drawn area, not the element box.
    let left = rect.left
    let top = rect.top
    let drawW = rect.width
    let drawH = rect.height
    if (fullscreen && status.width > 0 && status.height > 0) {
      const scale = Math.min(rect.width / status.width, rect.height / status.height)
      drawW = status.width * scale
      drawH = status.height * scale
      left = rect.left + (rect.width - drawW) / 2
      top = rect.top + (rect.height - drawH) / 2
    }
    const x = Math.min(1, Math.max(0, (ev.clientX - left) / drawW))
    const y = Math.min(1, Math.max(0, (ev.clientY - top) / drawH))
    void window.api.vncInput({ vmId, type: 'pointer', x, y, buttons: rfbButtons(ev.buttons) })
    ev.preventDefault()
  }

  function key(ev: React.KeyboardEvent<HTMLCanvasElement>, down: boolean): void {
    // Esc leaves fullscreen instead of being forwarded to the guest, so the
    // console can never trap the user on a full screen.
    if (ev.key === 'Escape' && document.fullscreenElement) {
      ev.preventDefault()
      if (down) void document.exitFullscreen()
      return
    }
    if (ev.key === 'Tab' || ev.key === 'Escape') ev.preventDefault()
    const keysym = keysymFor(ev.code)
    if (keysym === null) return
    void window.api.vncInput({ vmId, type: 'key', keysym, down })
  }

  return (
    <div className="relative">
      <div className="flex items-center justify-between gap-2 px-1 pb-2">
        <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--a64-muted)' }}>
          <Monitor size={14} />
          <span>{status.connected ? `${status.width} × ${status.height}` : status.message ?? 'No feed'}</span>
        </div>
        {status.connected && (
          <button className="btn-ghost !px-2 !py-1 text-xs" onClick={() => void toggleFullscreen()}>
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            {fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          </button>
        )}
      </div>
      <div
        ref={frameRef}
        className={fullscreen ? 'relative flex h-screen w-screen items-center justify-center bg-black' : 'relative'}
      >
        <canvas
          ref={canvasRef}
          className={fullscreen ? 'border-0' : `w-full rounded-lg border ${status.connected ? '' : 'hidden'}`}
          style={
            fullscreen
              ? {
                  width: '100vw',
                  height: '100vh',
                  objectFit: 'contain',
                  background: '#000',
                  imageRendering: 'pixelated',
                  cursor: 'none',
                  touchAction: 'none',
                  display: status.connected ? 'block' : 'none'
                }
              : {
                  borderColor: 'var(--a64-border)',
                  background: '#000',
                  aspectRatio: status.width && status.height ? `${status.width} / ${status.height}` : '16 / 9',
                  imageRendering: 'pixelated',
                  cursor: 'crosshair',
                  touchAction: 'none'
                }
          }
          onPointerDown={pointer}
          onPointerMove={pointer}
          onPointerUp={pointer}
          onKeyDown={(e) => key(e, true)}
          onKeyUp={(e) => key(e, false)}
          tabIndex={0}
          onContextMenu={(e) => e.preventDefault()}
        />
        {fullscreen && (
          <button
            className="btn-secondary absolute right-4 top-4 z-10 opacity-80 hover:opacity-100"
            onClick={() => void document.exitFullscreen().catch(() => undefined)}
          >
            <Minimize2 size={15} /> Exit fullscreen <span className="opacity-60">(Esc)</span>
          </button>
        )}
        {fullscreen && (
          <p className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded bg-black/60 px-3 py-1 text-xs text-white/70">
            Press Esc or the button to leave fullscreen
          </p>
        )}
        {!status.connected && (
          <div className={fullscreen ? 'flex items-center justify-center' : 'flex items-center justify-center rounded-lg border py-16'} style={fullscreen ? undefined : { borderColor: 'var(--a64-border)', background: 'var(--a64-deep)' }}>
            <div className="text-center" style={{ color: fullscreen ? '#94a3b8' : 'var(--a64-muted)' }}>
              <Monitor size={32} className="mx-auto mb-3 opacity-40" />
              <p className="text-sm">{status.message ?? 'Connecting to the embedded console…'}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default function Viewer(): ReactElement {
  const { running, refreshRunning, toast } = useApp()

  async function stop(vm: RunningVm): Promise<void> {
    const r = await window.api.stopVm(vm.id)
    toast(r.message, r.ok ? 'success' : 'error')
    await refreshRunning()
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <header>
        <h1 className="text-2xl font-bold">VM Viewer</h1>
        <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
          See and interact with running VMs that use the Embedded (VNC) display.
        </p>
      </header>

      {running.length === 0 ? (
        <Card>
          <div className="py-14 text-center">
            <Monitor size={40} className="mx-auto mb-4 opacity-30" />
            <p className="text-lg font-semibold">Nothing is running</p>
            <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
              Start a VM from the Virtual Machines screen; set its display to Embedded (VNC) to view it here.
            </p>
          </div>
        </Card>
      ) : (
        <div className="space-y-4">
          {running.map((vm) => (
            <section key={vm.id} className="panel p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold">{vm.name}</span>
                  <Pill kind="good">running</Pill>
                </div>
                <button className="btn-danger" onClick={() => void stop(vm)}>
                  <Square size={13} /> Stop
                </button>
              </div>
              <VncCanvas vmId={vm.id} />
              <p className="mt-2 text-xs" style={{ color: 'var(--a64-muted)' }}>
                Click inside the canvas to give it keyboard focus, then type normally. Use{' '}
                <strong style={{ color: 'var(--a64-text)' }}>Fullscreen</strong> for the whole screen; press Esc or the
                Exit button to come back.
              </p>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
