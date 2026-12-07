/**
 * Minimal RFB (VNC) client for the embedded VM Viewer.
 *
 * QEMU's `-display vnc=...` hosts the guest framebuffer as a raw-format RFB
 * server on a loopback socket. This module connects to that socket, negotiates
 * a 32bpp true-colour raw framebuffer, accumulates dirty rectangles into a
 * BGRA surface, and hands throttled whole-frame updates (as dirty rectangles)
 * to a callback so the renderer can paint them onto a <canvas>. It also
 * forwards pointer and key input from the renderer back through RFB input
 * messages.
 *
 * Only the raw encoding is negotiated, which every RFB server supports, so no
 * zlib/tight decoding is needed. QEMU sends dirty regions only, so loopback
 * bandwidth stays low.
 *
 * Framebuffer bytes are B,G,R,X (blue shift 0). The renderer converts them to
 * the canvas's RGBA order.
 */

import net from 'node:net'
import type { VncFrame, VncInput, VncStatus } from '../shared/types'
import { packRects } from '../shared/frameCodec'

const ENCODING_RAW = 0
/** Pseudo-encoding QEMU sends when the guest resolution changes. */
const ENCODING_DESKTOP_SIZE = -223
const MAX_NAME_LEN = 4096

/** A single client connection; one per running (vnc-display) VM. */
export class VncSession {
  private sock: net.Socket | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private stage = 'version'
  private width = 0
  private height = 0
  private stridePixels = 0
  private surface: Buffer | null = null
  private dirty: Array<{ x: number; y: number; w: number; h: number }> = []
  /** RGBA conversion buffers handed to the renderer, pooled per rectangle size. */
  private readonly pool = new Map<string, Buffer>()
  private pushTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private readonly PUSH_MS = 33 // up to ~30 fps; frames are compressed, not raw
  private attempts = 0
  private readonly MAX_ATTEMPTS = 60
  private disposed = false

  onStatus: ((status: VncStatus) => void) | null = null
  onFrame: ((frame: VncFrame) => void) | null = null

  constructor(
    private readonly vmId: string,
    private readonly port: number
  ) {}

  connect(): void {
    this.teardown()
    this.disposed = false
    this.attempts = 0
    this.openSocket()
  }

  private openSocket(): void {
    if (this.disposed) return
    const s = net.connect({ port: this.port, host: '127.0.0.1' })
    this.sock = s
    this.buffer = Buffer.alloc(0)
    this.stage = 'version'
    s.setNoDelay(true)
    this.pushStatus({ connected: false, width: 0, height: 0, message: 'Connecting…' })
    s.on('data', (d) => this.onData(d))
    s.on('error', (err) => {
      if (this.sock === s) this.sock = null
      // QEMU under TCG takes a moment to start listening; retry for a while.
      if (this.attempts < this.MAX_ATTEMPTS && (err as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
        this.scheduleRetry()
      } else {
        this.pushStatus({ connected: false, width: this.width, height: this.height, message: 'VNC connection failed.' })
      }
    })
    s.on('close', () => {
      if (this.sock === s) this.sock = null
      this.disposeTimers()
      if (!this.disposed && this.attempts < this.MAX_ATTEMPTS) {
        this.scheduleRetry()
      } else {
        this.pushStatus({ connected: false, width: this.width, height: this.height, message: 'VNC disconnected.' })
      }
    })
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.disposed) return
    this.attempts++
    const delay = Math.min(2000, 400 * this.attempts)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.openSocket()
    }, delay)
  }

  /** Sends an input event to the running guest. */
  sendInput(input: VncInput): void {
    const s = this.sock
    if (!s || s.destroyed || this.stage !== 'update') return
    if (input.type === 'pointer') {
      const x = Math.max(0, Math.min(Math.max(0, this.width - 1), Math.round((input.x ?? 0) * this.width)))
      const y = Math.max(0, Math.min(Math.max(0, this.height - 1), Math.round((input.y ?? 0) * this.height)))
      const msg = Buffer.alloc(6)
      msg[0] = 5 // PointerEvent
      msg[1] = input.buttons ?? 0
      msg.writeUInt16BE(x, 2)
      msg.writeUInt16BE(y, 4)
      s.write(msg)
    } else if (input.type === 'key') {
      const msg = Buffer.alloc(8)
      msg[0] = 4 // KeyEvent
      msg[1] = input.down ? 1 : 0
      msg.writeUInt16BE(0, 2)
      msg.writeUInt32BE(input.keysym ?? 0, 4)
      s.write(msg)
    }
  }

  private disposeTimers(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer)
      this.pushTimer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  /** Internal teardown that does not touch the `disposed` flag. */
  private teardown(): void {
    this.disposeTimers()
    if (this.sock) {
      this.sock.destroy()
      this.sock = null
    }
    this.surface = null
    this.dirty = []
  }

  /** Stops the session permanently (viewer closed or VM stopped). */
  dispose(): void {
    this.disposed = true
    this.teardown()
  }

  private pushStatus(partial: Omit<VncStatus, 'vmId'>): void {
    this.onStatus?.({ vmId: this.vmId, ...partial })
  }

  // ---- data handling -------------------------------------------------------

  /** True when at least `n` bytes are buffered. Never consumes. */
  private have(n: number): boolean {
    return this.buffer.length >= n
  }

  /** Drops the first `n` bytes. Only call once `have(n)` returned true. */
  private consume(n: number): void {
    this.buffer = n >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(n)
  }

  /** Reports a protocol problem and tears the session down for good. */
  private fail(message: string): void {
    this.pushStatus({ connected: false, width: this.width, height: this.height, message })
    this.dispose()
  }

  private onData(d: Buffer): void {
    if (this.disposed) return
    this.buffer = this.buffer.length === 0 ? d : Buffer.concat([this.buffer, d])
    try {
      this.drain()
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e))
    }
  }

  /** Processes as many complete messages as are buffered. */
  private drain(): void {
    while (this.sock && !this.disposed) {
      const keepGoing = this.process()
      if (!keepGoing) return
    }
  }

  /** Handles one protocol step. Returns false when more data is needed. */
  private process(): boolean {
    switch (this.stage) {
      case 'version':
        return this.processVersion()
      case 'security':
        return this.processSecurity()
      case 'result':
        return this.processResult()
      case 'serverinit':
        return this.processServerInit()
      case 'update':
        return this.processFramebufferUpdate()
      default:
        return false
    }
  }

  private processVersion(): boolean {
    if (!this.have(12)) return false
    const version = this.buffer.subarray(0, 12).toString('ascii')
    this.consume(12)
    if (!/^RFB 00[3-9]/.test(version)) {
      this.fail(`Unsupported VNC protocol version (${version.trim()}).`)
      return false
    }
    this.write('RFB 003.008\n')
    this.stage = 'security'
    return true
  }

  private write(data: string | Buffer): void {
    const s = this.sock
    if (s && !s.destroyed) s.write(data)
  }

  private processSecurity(): boolean {
    // RFB 3.8: server sends a count byte then that many security-type bytes.
    if (!this.have(1)) return false
    const count = this.buffer[0]
    if (count === 0) {
      // Connection failed; a reason string follows (4-byte length + text).
      if (!this.have(5)) return false
      const len = Math.min(MAX_NAME_LEN, this.buffer.readUInt32BE(1))
      if (!this.have(5 + len)) return false
      const reason = this.buffer.subarray(5, 5 + len).toString('utf-8')
      this.consume(5 + len)
      this.fail(`VNC refused the connection: ${reason || 'unknown reason'}`)
      return false
    }
    if (!this.have(1 + count)) return false
    const types = this.buffer.subarray(1, 1 + count)
    this.consume(1 + count)
    if (!types.includes(1)) {
      this.fail('VNC requires authentication, which QEMU should not do on loopback.')
      return false
    }
    this.write(Buffer.from([1])) // choose SecurityType None
    this.stage = 'result'
    return true
  }

  private processResult(): boolean {
    if (!this.have(4)) return false
    const ok = this.buffer.readInt32BE(0) === 0
    this.consume(4)
    if (!ok) {
      this.fail('VNC authentication was rejected.')
      return false
    }
    // ClientInit: shared flag (1)
    this.write(Buffer.from([1]))
    this.stage = 'serverinit'
    return true
  }

  private processServerInit(): boolean {
    // ServerInit: width(2) height(2) pixelformat(16) name-length(4) name
    if (!this.have(24)) return false
    const width = this.buffer.readUInt16BE(0)
    const height = this.buffer.readUInt16BE(2)
    const nameLen = this.buffer.readUInt32BE(20)
    if (nameLen > MAX_NAME_LEN) {
      this.fail('VNC server sent an implausible desktop name.')
      return false
    }
    // Do not consume the header until the whole message (including its name)
    // is buffered — otherwise a split packet corrupts the stream.
    if (!this.have(24 + nameLen)) return false
    this.consume(24 + nameLen)

    if (width <= 0 || height <= 0) {
      this.fail('The guest framebuffer has no size yet.')
      return false
    }

    this.setSurface(width, height)

    // No SetPixelFormat: QEMU's VNC server already announces 32bpp BGRX in
    // ServerInit (red shift 16, green 8, blue 0, little-endian), which is what
    // the renderer expects. Sending a client pixel format makes QEMU 9+/11 stop
    // sending framebuffer updates entirely and answer requests with a colour
    // map instead, which used to leave the embedded console permanently blank.

    // SetEncodings: raw plus desktop-size so resolution changes are announced.
    const enc = Buffer.alloc(12)
    enc.writeUInt8(2, 0)
    enc.writeUInt8(0, 1)
    enc.writeUInt16BE(2, 2)
    enc.writeInt32BE(ENCODING_RAW, 4)
    enc.writeInt32BE(ENCODING_DESKTOP_SIZE, 8)
    this.write(enc)

    // Initial full FramebufferUpdateRequest (non-incremental).
    this.sendFbuRequest(false)

    this.stage = 'update'
    this.pushStatus({ connected: true, width: this.width, height: this.height })
    return true
  }

  /** (Re)allocates the pixel surface after ServerInit or a resolution change. */
  private setSurface(width: number, height: number): void {
    this.width = width
    this.height = height
    this.stridePixels = width
    this.surface = Buffer.alloc(width * height * 4)
    this.dirty = [{ x: 0, y: 0, w: width, h: height }]
  }

  private sendFbuRequest(incremental: boolean): void {
    if (!this.sock) return
    const msg = Buffer.alloc(10)
    msg[0] = 3
    msg[1] = incremental ? 1 : 0
    msg.writeUInt16BE(0, 2)
    msg.writeUInt16BE(0, 4)
    msg.writeUInt16BE(this.width, 6)
    msg.writeUInt16BE(this.height, 8)
    this.write(msg)
  }

  /**
   * Parses one server message. Nothing is consumed until the complete message
   * (including all rectangle pixel payloads) is buffered: a multi-megabyte raw
   * rectangle always arrives split across TCP reads, and consuming a partial
   * rectangle used to desynchronise the whole stream.
   */
  private processFramebufferUpdate(): boolean {
    if (!this.have(1)) return false
    const type = this.buffer[0]

    if (type === 0) {
      if (!this.have(4)) return false
      const numRects = this.buffer.readUInt16BE(2)
      let off = 4
      const rects: Array<{ x: number; y: number; w: number; h: number; data: Buffer }> = []
      let resize: { w: number; h: number } | null = null

      for (let i = 0; i < numRects; i++) {
        if (!this.have(off + 12)) return false
        const x = this.buffer.readUInt16BE(off)
        const y = this.buffer.readUInt16BE(off + 2)
        const w = this.buffer.readUInt16BE(off + 4)
        const h = this.buffer.readUInt16BE(off + 6)
        const encoding = this.buffer.readInt32BE(off + 8)
        off += 12

        if (encoding === ENCODING_RAW) {
          const bytes = w * h * 4
          if (!this.have(off + bytes)) return false
          rects.push({ x, y, w, h, data: this.buffer.subarray(off, off + bytes) })
          off += bytes
        } else if (encoding === ENCODING_DESKTOP_SIZE) {
          resize = { w, h }
        } else {
          this.fail(`Unsupported VNC rectangle encoding ${encoding}.`)
          return false
        }
      }

      // Hold a reference to the pixels before the buffer is compacted.
      const copy = rects.map((r) => ({ ...r, data: Buffer.from(r.data) }))
      this.consume(off)

      if (resize && resize.w > 0 && resize.h > 0 && (resize.w !== this.width || resize.h !== this.height)) {
        this.setSurface(resize.w, resize.h)
        this.pushStatus({ connected: true, width: this.width, height: this.height })
        this.sendFbuRequest(false)
        this.schedulePush()
        return true
      }

      for (const r of copy) {
        if (r.x + r.w > this.width || r.y + r.h > this.height) continue
        this.blit(r.x, r.y, r.w, r.h, r.data)
      }
      this.sendFbuRequest(true)
      this.schedulePush()
      return true
    }

    if (type === 2) {
      // Bell (1 byte).
      this.consume(1)
      return true
    }

    if (type === 3) {
      // ServerCutText: pad(3) text-length(4) text
      if (!this.have(8)) return false
      const len = this.buffer.readUInt32BE(4)
      if (len > 8 * 1024 * 1024) {
        this.fail('VNC clipboard payload was unexpectedly large.')
        return false
      }
      if (!this.have(8 + len)) return false
      this.consume(8 + len)
      return true
    }

    if (type === 1) {
      // SetColourMapEntries: pad(1) first-colour(2) count(2) colours(6*count)
      if (!this.have(6)) return false
      const count = this.buffer.readUInt16BE(4)
      if (!this.have(6 + count * 6)) return false
      this.consume(6 + count * 6)
      return true
    }

    this.fail(`Unexpected VNC server message type ${type}.`)
    return false
  }

  private blit(x: number, y: number, w: number, h: number, px: Buffer): void {
    if (!this.surface) return
    let src = 0
    for (let yy = 0; yy < h; yy++) {
      const off = (y + yy) * this.stridePixels * 4 + x * 4
      px.copy(this.surface, off, src, src + w * 4)
      src += w * 4
    }
    this.dirty.push({ x, y, w, h })
  }

  private schedulePush(): void {
    if (this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      this.pushFrame()
    }, this.PUSH_MS)
  }

  /**
   * Converts the dirty rectangles to RGBA and hands them to the renderer.
   *
   * QEMU sends B,G,R,X. The colour conversion used to happen per pixel in the
   * renderer; it is cheaper here, on native buffers, and the canvas then only
   * copies scanlines. Neighbouring rectangles are merged first, so a repaint
   * arriving as dozens of thin blits travels as a few boxes.
   */
  private pushFrame(): void {
    if (!this.surface || !this.dirty.length || !this.onFrame) return
    const merged = mergeRects(this.dirty, this.width, this.height)
    this.dirty = []
    const rects = packRects(merged.map((r) => ({ ...r, rgba: this.rgbaFrom(r) })))
    this.onFrame({ vmId: this.vmId, width: this.width, height: this.height, stride: this.stridePixels, rects })
  }

  /** Copies one rectangle out of the BGRX surface, reordered to RGBA. */
  private rgbaFrom(r: { x: number; y: number; w: number; h: number }): Buffer {
    const key = r.w * 100000 + r.h
    let out = this.pool.get(String(key))
    if (!out) {
      out = Buffer.alloc(r.w * r.h * 4, 255)
      this.pool.set(String(key), out)
    }
    const surface = this.surface!
    let dst = 0
    for (let yy = 0; yy < r.h; yy++) {
      let src = (r.y + yy) * this.stridePixels * 4 + r.x * 4
      const endRow = src + r.w * 4
      while (src < endRow) {
        out[dst] = surface[src + 2]
        out[dst + 1] = surface[src + 1]
        out[dst + 2] = surface[src]
        dst += 4
        src += 4
      }
    }
    return out
  }
}

/** Pixels of slack added around each rectangle before merging. */
const PAD = 2

/**
 * Coalesces dirty rectangles before they are compressed.
 *
 * A repaint usually arrives as many narrow rectangles (text lines, a window rim,
 * caret and cursor blits), and every rectangle costs its own compressed payload.
 * Rectangles are therefore padded a little so neighbours touch, and touching
 * boxes are unioned while the merged area stays close to the sum of the parts.
 * When the result barely saves anything, the frame's bounding box is cheaper:
 * zlib spends almost nothing on pixels that did not change.
 */
export function mergeRects(
  rects: Array<{ x: number; y: number; w: number; h: number }>,
  maxWidth: number,
  maxHeight: number,
  /** How much larger a merge may become than the parts it replaces. */
  slack = 8
): Array<{ x: number; y: number; w: number; h: number }> {
  type Rect = { x: number; y: number; w: number; h: number }
  const area = (r: Rect): number => r.w * r.h
  // Text-mode repaints arrive line by line, far apart: expanding every box by a
  // couple of pixels lets neighbours touch, which is what makes merging work for
  // tall frames in the first place.
  const work: Rect[] = rects
    .filter((r) => r.w > 0 && r.h > 0)
    .map((r) => ({
      x: Math.max(0, r.x - PAD),
      y: Math.max(0, r.y - PAD),
      w: r.w + PAD * 2,
      h: r.h + PAD * 2
    }))
    .sort((a, b) => area(b) - area(a))
  const kept: Rect[] = []
  for (const r of work) {
    let target: Rect | null = null
    for (const m of kept) {
      const near = !(r.x > m.x + m.w || r.x + r.w < m.x || r.y > m.y + m.h || r.y + r.h < m.y)
      if (!near) continue
      const x = Math.min(r.x, m.x)
      const y = Math.min(r.y, m.y)
      const w = Math.min(maxWidth, Math.max(r.x + r.w, m.x + m.w)) - x
      const h = Math.min(maxHeight, Math.max(r.y + r.h, m.y + m.h)) - y
      if (w * h <= (area(r) + area(m)) * slack) {
        m.x = x
        m.y = y
        m.w = w
        m.h = h
        target = m
        break
      }
    }
    if (!target) kept.push(r)
  }

  // The padded boxes always consume more area than the pixels that changed.
  // When that is a lot, send the frame's bounding box instead: zlib costs almost
  // nothing for pixels that did not change and repeating a colour, while dozens
  // of padded, compressed rectangles were measurably the same size or larger.
  if (kept.length > 1) {
    const total = kept.reduce((a, r) => a + area(r), 0)
    const union = unionOf(kept, maxWidth, maxHeight)
    if (total > area(union) * 0.6) return [union]
  }
  // Undo the padding and clamp to the frame.
  return kept
    .map((r) => {
      const x = Math.min(r.x, maxWidth - 1)
      const y = Math.min(r.y, maxHeight - 1)
      const x2 = Math.min(r.x + r.w, maxWidth)
      const y2 = Math.min(r.y + r.h, maxHeight)
      return { x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y) }
    })
    .filter((r) => r.w > 0 && r.h > 0)
}

/** Smallest box that covers all rectangles. */
function unionOf(
  rects: Array<{ x: number; y: number; w: number; h: number }>,
  maxWidth: number,
  maxHeight: number
): { x: number; y: number; w: number; h: number } {
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  const x2 = Math.min(maxWidth, Math.max(...rects.map((r) => r.x + r.w)))
  const y2 = Math.min(maxHeight, Math.max(...rects.map((r) => r.y + r.h)))
  return { x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y) }
}