/**
 * Framebuffer pixels between the main process and the renderer.
 *
 * QEMU speaks BGRA and the canvas wants RGBA, so the main process converts the
 * colours once, while copying out of its native Buffers, and the renderer only
 * copies ready-made scanlines into its canvas. Doing that conversion per pixel
 * in JavaScript for every update was the expensive part of the console.
 */

export interface PixelRect {
  x: number
  y: number
  w: number
  h: number
  /** w * h * 4 bytes, R,G,B,A order. */
  rgba: Buffer
}

/** Copies a frame's rectangles into plain Uint8Arrays for IPC transfer. */
export function packRects(
  rects: PixelRect[]
): Array<{ x: number; y: number; w: number; h: number; data: Uint8Array }> {
  return rects.map((r) => ({
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    data: new Uint8Array(r.rgba.buffer, r.rgba.byteOffset, r.rgba.byteLength)
  }))
}
