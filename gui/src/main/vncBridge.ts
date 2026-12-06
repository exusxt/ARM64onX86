/**
 * Owns the VncSession per running (embedded-display) VM and pushes decoded
 * framebuffer frames and status to the main renderer window over IPC.
 */

import type { BrowserWindow } from 'electron'
import type { VncInput, VncStatus } from '../shared/types'
import { VncSession } from './vnc'

export class VncBridge {
  private sessions = new Map<string, VncSession>()
  private window: BrowserWindow | null = null

  attachWindow(win: BrowserWindow | null): void {
    this.window = win
  }

  /** Opens the embedded console for a VM, connecting its VNC session. */
  open(vmId: string, port: number): void {
    if (this.sessions.has(vmId)) return
    const session = new VncSession(vmId, port)
    session.onStatus = (status) => this.emitStatus(status)
    session.onFrame = (frame) => this.window?.webContents.send('vnc:frame', frame)
    this.sessions.set(vmId, session)
    session.connect()
  }

  /** Forwards an input event to the VM's live session. */
  input(input: VncInput): void {
    if (!input || typeof input.vmId !== 'string') return
    const session = this.sessions.get(input.vmId)
    if (session) session.sendInput(input)
  }

  /** Tears down a session (viewer closed or VM stopped). */
  close(vmId: string): void {
    const session = this.sessions.get(vmId)
    if (session) {
      session.dispose()
      this.sessions.delete(vmId)
    }
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
  }

  private emitStatus(status: VncStatus): void {
    this.window?.webContents.send('vnc:status', status)
  }
}
