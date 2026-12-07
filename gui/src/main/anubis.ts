/**
 * Minimal solver for Anubis (https://github.com/TecharoHQ/anubis), the
 * proof-of-work anti-bot that now fronts fedorapeople.org — the official
 * distribution point for the virtio-win drivers ISO and guest tools.
 *
 * The challenge is a SHA-256 puzzle: find a nonce `t` such that
 * sha256(randomData + t) starts with `difficulty` zero hex digits, then
 * redeem it for a long-lived auth cookie. Solving it locally keeps official
 * downloads working with no user interaction; it costs a few tens of
 * milliseconds of CPU on any modern machine.
 *
 * The protocol is version-pinned by the strings embedded in the challenge
 * page; if the server changes it, getAnubisSession() reports a gated host
 * without a cookie and the
 * downloader falls back to a clear "manual download" error instead of
 * silently writing HTML into the target file.
 */
import { createHash } from 'node:crypto'
import { get as httpGet, request as httpRequest } from 'node:http'
import { get as httpsGet, request as httpsRequest } from 'node:https'
import type { IncomingHttpHeaders } from 'node:http'

export const ANUBIS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const CHALLENGE_RE = /id="anubis_challenge"[^>]*>([\s\S]*?)<\/script>/
const PREFIX_RE = /id="anubis_base_prefix"[^>]*>([\s\S]*?)<\/script>/

interface RawResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

/** Single GET without following redirects; body is capped at maxBytes. */
function rawGet(url: string, headers: Record<string, string> = {}, maxBytes: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const doGet = url.startsWith('https:') ? httpsGet : httpGet
    const req = doGet(url, { headers: { 'User-Agent': ANUBIS_UA, ...headers } }, (res) => {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (c: Buffer) => {
        if (total + c.length > maxBytes) {
          const keep = c.subarray(0, Math.max(0, maxBytes - total))
          if (keep.length > 0) chunks.push(keep)
          res.destroy()
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
          return
        }
        chunks.push(c)
        total += c.length
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
  })
}

/** GET asking for a single byte: some origins answer HEAD with 405/403 or no
 *  Content-Length, but do report the full size in Content-Range. */
function rawRangeProbe(url: string, cookie: string | null): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const doReq = url.startsWith('https:') ? httpsRequest : httpRequest
    const headers: Record<string, string> = {
      'User-Agent': ANUBIS_UA,
      Connection: 'close',
      Range: 'bytes=0-0'
    }
    if (cookie) headers['Cookie'] = cookie
    const req = doReq(url, { method: 'GET', headers }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.alloc(0) }))
    })
    req.on('error', reject)
  })
}

/** HEAD request without following redirects; `Connection: close` avoids
 *  keep-alive socket reuse that some Anubis-protected origins drop. */
function rawHead(url: string, cookie: string | null): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const doReq = url.startsWith('https:') ? httpsRequest : httpRequest
    const headers: Record<string, string> = { 'User-Agent': ANUBIS_UA, Connection: 'close' }
    if (cookie) headers['Cookie'] = cookie
    const req = doReq(url, { method: 'HEAD', headers }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.alloc(0) }))
    })
    req.on('error', reject)
  })
}

/**
 * Best-effort total byte count for a URL, following redirects and carrying
 * the optional Anubis cookie. Returns null when the length is unknown or a
 * transient network error occurred (the length is only used for progress).
 */
export async function headUrl(url: string, cookie: string | null): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await headUrlOnce(url, cookie)
    } catch {
      // Anubis-protected origins occasionally reset a HEAD connection; retry.
    }
  }
  return null
}

/** Total size from a `Content-Range: bytes 0-0/12345` header, if present. */
function totalFromContentRange(value: string | null | undefined): number | null {
  if (!value) return null
  const m = /\/(\d+)\s*$/.exec(value)
  const total = m ? Number(m[1]) : 0
  return Number.isFinite(total) && total > 0 ? total : null
}

async function headUrlOnce(url: string, cookie: string | null): Promise<number | null> {
  for (let depth = 0; depth < 5; depth++) {
    const res = await rawHead(url, cookie)
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      url = new URL(res.headers.location, url).toString()
      continue
    }
    if (res.status === 200 || res.status === 206) {
      const fromRange = totalFromContentRange(res.headers['content-range'])
      if (fromRange) return fromRange
      const len = Number(res.headers['content-length'])
      if (Number.isFinite(len) && len > 1) return len
      // HEAD answered without a usable length: ask for one byte instead,
      // which makes the origin report the whole size in Content-Range.
      const probe = await rawRangeProbe(url, cookie)
      if (probe.status === 200 || probe.status === 206) {
        const ranged = totalFromContentRange(probe.headers['content-range'])
        if (ranged) return ranged
        const probed = Number(probe.headers['content-length'])
        return Number.isFinite(probed) && probed > 1 ? probed : null
      }
      return null
    }
    return null
  }
  return null
}

/** "name=value; name2=value2" for every cookie the server actually set. */
function jarFrom(headers: IncomingHttpHeaders): string {
  const parts: string[] = []
  for (const c of headers['set-cookie'] ?? []) {
    const pair = c.split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0 && pair.slice(eq + 1).length > 0) parts.push(pair)
  }
  return parts.join('; ')
}

/** The JWT auth cookie from a pass-challenge response, as "name=value". */
function authCookieFrom(headers: IncomingHttpHeaders): string | null {
  for (const c of headers['set-cookie'] ?? []) {
    const pair = c.split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0 && pair.slice(eq + 1).startsWith('eyJ')) return pair
  }
  return null
}

function solve(randomData: string, difficulty: number): { response: string; nonce: number } {
  const prefix = '0'.repeat(difficulty)
  const hasher = createHash('sha256')
  for (let t = 0; ; t++) {
    const hex = hasher.copy().update(randomData + String(t), 'utf8').digest('hex')
    if (hex.startsWith(prefix)) return { response: hex, nonce: t }
  }
}

/** Total size from a probe response (Content-Length, or Content-Range total). */
function sizeFromResponse(res: RawResponse): number | null {
  if (res.status === 206) {
    const m = /(\d+|\*)$/.exec(res.headers['content-range'] ?? '')
    const full = m ? Number(m[1]) : 0
    if (full > 0) return full
  }
  const len = Number(res.headers['content-length'])
  return Number.isFinite(len) && len > 0 ? len : null
}

/** What the initial probe learned about a (possibly gated) download URL. */
export interface AnubisSession {
  /** True when the host answered with an Anubis proof-of-work page. */
  protectedByGate: boolean
  /** "name=value" auth cookie to attach to real requests, if one was earned. */
  cookie: string | null
  /** Size of the real file, when the first probe already returned it. */
  sizeBytes: number | null
}

/**
 * Probes `targetUrl`: when it is Anubis-protected, solves the proof-of-work
 * challenge and returns the auth cookie; when it is not protected it returns
 * the straight response's size. Never throws on protocol drift — a gated host
 * with an unparseable challenge yields `{ protectedByGate: true, cookie: null }`
 * so the caller can show a clear error instead of writing HTML into a file.
 */
export async function getAnubisSession(targetUrl: string): Promise<AnubisSession> {
  const origin = new URL(targetUrl).origin
  const probe = await rawGet(targetUrl, { Range: 'bytes=0-131071' }, 131072)
  if (probe.status !== 200 && probe.status !== 206) {
    return { protectedByGate: false, cookie: null, sizeBytes: null }
  }
  const html = probe.body.toString('utf8')
  if (!html.includes('anubis_challenge')) {
    // Not gated: either the file itself (206) or a plain download page.
    return { protectedByGate: false, cookie: null, sizeBytes: sizeFromResponse(probe) }
  }

  const m = html.match(CHALLENGE_RE)
  if (!m) return { protectedByGate: true, cookie: null, sizeBytes: null }
  let challenge: { rules: { difficulty: number }; challenge: { id: string; randomData: string } }
  try {
    challenge = JSON.parse(m[1])
  } catch {
    return { protectedByGate: true, cookie: null, sizeBytes: null }
  }
  const difficulty = challenge.rules?.difficulty
  const id = challenge.challenge?.id
  const randomData = challenge.challenge?.randomData
  if (!Number.isFinite(difficulty) || !id || !randomData) {
    return { protectedByGate: true, cookie: null, sizeBytes: null }
  }

  const { response, nonce } = solve(randomData, difficulty)

  const base = (() => {
    try {
      return JSON.parse(html.match(PREFIX_RE)?.[1] ?? '""')
    } catch {
      return ''
    }
  })()

  const params = new URLSearchParams({ id, response, nonce: String(nonce), redir: targetUrl, elapsedTime: String(nonce) })
  const passUrl = new URL(`${base}/.within.website/x/cmd/anubis/api/pass-challenge?${params}`, origin).toString()
  const pass = await rawGet(passUrl, { Cookie: jarFrom(probe.headers) }, 8192)
  return { protectedByGate: true, cookie: authCookieFrom(pass.headers), sizeBytes: null }
}
