/**
 * Download engine: resolves and streams the three things the app needs from
 * the network — the QEMU for Windows installer, Microsoft's official
 * Windows 11 ARM64 ISO, and (optionally) the virtio-win drivers ISO.
 *
 * The Windows 11 ARM64 link is resolved through Microsoft's public
 * software-download connector — the same flow the official web page uses —
 * so the app always points at a current, signed download URL instead of a
 * stale hardcoded link.
 */
import { EventEmitter } from 'node:events'
import { createWriteStream, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import { basename, join } from 'node:path'
import type { ComponentCheck, DownloadEvent, DownloadInfo, DownloadJobId, DownloadPhase, OpResult } from '../shared/types'
import { getAnubisSession, headUrl } from './anubis'
import { inspectBootArch } from './qemu'

const QEMU_LISTING = 'https://qemu.weilnetz.de/w64/'

/** The daily listing also carries the WHPX-enabled builds ('...-whpx.exe'). */
export const QEMU_WHPX_LISTING = 'https://qemu.weilnetz.de/w64/2026/'
const QEMU_SETUP_RE = /href="(qemu-w64-setup-(\d{8})\.exe)"/g
const VIRTIO_WIN_ISO = 'https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso'
/** Local file name of the QEMU guest tools installer. */
export const GUEST_TOOLS_EXE = 'virtio-win-guest-tools.exe'
const GUEST_TOOLS = 'https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win-guest-tools.exe'

// Microsoft software-download connector credentials (public constants).
const MSFT_ORG_ID = 'y6jn8c31'
const MSFT_PROFILE = '606624d44113'
const MSFT_INSTANCE = '560dc9f3-1aa5-4a2f-b63c-9e18f8d0e175'
const MSFT_REFERER = 'https://www.microsoft.com/software-download/windows11'
// Windows 11 25H2 Home/Pro/Edu: the second id of each pair is the ARM64 build.
const WINDOWS_11_EDITION_IDS = [3321, 3324]

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers } })
  if (!res.ok) throw new Error(`Request to ${url} failed (HTTP ${res.status}).`)
  return await res.text()
}

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers } })
  if (!res.ok) throw new Error(`Request to ${url} failed (HTTP ${res.status}).`)
  return (await res.json()) as Record<string, unknown>
}

/** Best-effort Content-Length for a URL; null when the server hides it. */
async function headContentLength(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA } })
    const len = Number(res.headers.get('content-length'))
    if (Number.isFinite(len) && len > 1) return len
    return await rangeContentLength(url)
  } catch {
    return null
  }
}

/** Some CDNs answer HEAD without a length (or reject it); one ranged byte
 *  makes them report the full size in Content-Range instead. */
async function rangeContentLength(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Range: 'bytes=0-0' } })
    const total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0)
    await res.body?.cancel()
    if (Number.isFinite(total) && total > 0) return total
    const len = Number(res.headers.get('content-length'))
    return Number.isFinite(len) && len > 1 ? len : null
  } catch {
    return null
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Microsoft whitelists a browser session before its connector APIs answer.
 * This mirrors what the official download page does in the background.
 * Small pauses between the steps keep Microsoft's bot protection happy.
 */
async function initMicrosoftSession(sessionId: string): Promise<void> {
  await fetchText(`https://vlscppe.microsoft.com/tags?org_id=${MSFT_ORG_ID}&session_id=${sessionId}`)
  await sleep(700)
  const mdt = await fetchText(
    `https://ov-df.microsoft.com/mdt.js?instanceId=${MSFT_INSTANCE}&PageId=si&session_id=${sessionId}`
  )
  const w = mdt.match(/[?&]w=([A-Fa-f0-9]+)/)?.[1]
  const rticks = mdt.match(/rticks="\+?(\d+)/)?.[1]
  if (!w || !rticks) throw new Error('Could not initialize a download session with Microsoft.')
  await sleep(700)
  await fetchText(
    `https://ov-df.microsoft.com/?session_id=${sessionId}&CustomerId=${MSFT_INSTANCE}&PageId=si&w=${w}&mdt=${Date.now()}&rticks=${rticks}`
  )
}

interface MsftSku {
  Id: string
  Language: string
  LocalizedLanguage: string
  /** Which WINDOWS_11_EDITION_IDS entry this SKU belongs to. */
  edition: number
}

interface MsftLink {
  DownloadType: number
  Uri: string
}

/** Language display names Microsoft uses for the most common locales. */
const LANG_DISPLAY: Record<string, string> = {
  en: 'English',
  'en-gb': 'English International',
  ar: 'Arabic',
  'pt-br': 'Brazilian Portuguese',
  bg: 'Bulgarian',
  'zh-cn': 'Chinese (Simplified)',
  'zh-tw': 'Chinese (Traditional)',
  hr: 'Croatian',
  cs: 'Czech',
  da: 'Danish',
  nl: 'Dutch',
  et: 'Estonian',
  fi: 'Finnish',
  fr: 'French',
  de: 'German',
  el: 'Greek',
  he: 'Hebrew',
  hu: 'Hungarian',
  id: 'Indonesian',
  it: 'Italian',
  ja: 'Japanese',
  kk: 'Kazakh',
  ko: 'Korean',
  lv: 'Latvian',
  lt: 'Lithuanian',
  ms: 'Malay',
  nb: 'Norwegian',
  pl: 'Polish',
  pt: 'Portuguese',
  ro: 'Romanian',
  ru: 'Russian',
  sr: 'Serbian Latin',
  sk: 'Slovak',
  sl: 'Slovenian',
  es: 'Spanish',
  sv: 'Swedish',
  th: 'Thai',
  tr: 'Turkish',
  uk: 'Ukrainian',
  vi: 'Vietnamese'
}

/** True when a SKU matches a locale like "en-us" or "de-de". */
function skuMatchesLocale(sku: MsftSku, locale: string): boolean {
  const lang = locale.split('-')[0].toLowerCase()
  const want = LANG_DISPLAY[lang] ?? LANG_DISPLAY[locale.toLowerCase()] ?? ''
  if (!want) return false
  if (locale.toLowerCase() === 'en-us' && sku.Language === 'English') return true
  if (sku.Language === want) return true
  if (sku.LocalizedLanguage === want) return true
  return sku.LocalizedLanguage.toLowerCase().includes(want.toLowerCase())
}

async function getSkus(sessionId: string, editionId: number, locale: string): Promise<MsftSku[]> {
  const url =
    `https://www.microsoft.com/software-download-connector/api/getskuinformationbyproductedition` +
    `?profile=${MSFT_PROFILE}&productEditionId=${editionId}&SKU=undefined&friendlyFileName=undefined&Locale=${locale}&sessionID=${sessionId}`
  const data = await fetchJson(url, { Referer: MSFT_REFERER, Accept: 'application/json, text/plain, */*' })
  const errors = data.Errors as Array<{ Value: string }> | undefined
  if (errors?.length) throw new Error(errors[0].Value)
  const skus = (data.Skus as MsftSku[]) ?? []
  if (skus.length === 0) {
    throw new Error(`Microsoft returned no SKUs for edition ${editionId} (response keys: ${Object.keys(data).join(', ') || 'none'}).`)
  }
  return skus.map((s) => ({ ...s, edition: editionId }))
}

async function getDownloadLinks(sessionId: string, skuId: string, locale: string): Promise<MsftLink[]> {
  const url =
    `https://www.microsoft.com/software-download-connector/api/GetProductDownloadLinksBySku` +
    `?profile=${MSFT_PROFILE}&productEditionId=undefined&SKU=${skuId}&friendlyFileName=undefined&Locale=${locale}&sessionID=${sessionId}`
  const data = await fetchJson(url, { Referer: MSFT_REFERER })
  const errors = data.Errors as Array<{ Value: string }> | undefined
  if (errors?.length) throw new Error(errors[0].Value)
  return (data.ProductDownloadOptions as MsftLink[]) ?? []
}

/** Mirrors how Fido (the reference tool) retries: fresh attempts, 2s apart. */
const MS_RETRY_DELAY_MS = 2000

/**
 * Microsoft's bot protection refuses requests from some networks for a while.
 * Turn its opaque error into something the user can act on.
 */
function friendlyMsError(raw: string): string {
  if (/sentinel/i.test(raw)) {
    return (
      "Microsoft's bot protection turned down the request from this network. " +
      'Wait a few minutes and retry, or grab the ISO manually in your browser from the official page.'
    )
  }
  return raw
}

/**
 * Resolves a current, signed download URL for the Windows 11 ARM64 ISO.
 * Microsoft intermittently returns an empty SKU list or rejects a session, so
 * the whole flow is retried with a fresh session per attempt — first in the
 * user's locale, then in en-US (like Fido falls back to).
 */
export async function resolveWindows11Iso(locale: string): Promise<{ url: string; fileName: string }> {
  const locales = [...new Set([locale.toLowerCase(), 'en-us'])]
  let lastError = ''
  for (const loc of locales) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await resolveWindows11IsoOnce(loc)
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        const isLast = loc === locales[locales.length - 1] && attempt === 2
        if (!isLast) await sleep(MS_RETRY_DELAY_MS)
      }
    }
  }
  throw new Error(friendlyMsError(lastError))
}

/**
 * Microsoft ties each download session to the SKUs retrieved with it — a fresh
 * session per edition, exactly like the official page and Fido do.
 */
async function resolveWindows11IsoOnce(locale: string): Promise<{ url: string; fileName: string }> {
  const sessionForEdition = new Map<number, string>()
  for (const editionId of WINDOWS_11_EDITION_IDS) {
    const sessionId = randomUUID()
    await initMicrosoftSession(sessionId)
    sessionForEdition.set(editionId, sessionId)
  }

  const skus: MsftSku[] = []
  for (const editionId of WINDOWS_11_EDITION_IDS) {
    skus.push(...(await getSkus(sessionForEdition.get(editionId)!, editionId, locale)))
  }
  if (skus.length === 0) {
    throw new Error('Microsoft did not list any Windows 11 ARM64 downloads.')
  }

  // Prefer a language match on the ARM64 edition, then any language match,
  // then any SKU at all. The DownloadType field decides what is truly ARM64.
  const langMatch = (e: MsftSku): boolean => skuMatchesLocale(e, locale)
  const armEdition = (e: MsftSku): boolean => e.edition === WINDOWS_11_EDITION_IDS[1]
  const armLang = skus.filter((s) => armEdition(s) && langMatch(s))
  const anyLang = skus.filter(langMatch)
  const candidates = [...armLang, ...skus.filter(armEdition), ...anyLang]
  const seen = new Set<string>()
  for (const sku of candidates) {
    if (seen.has(sku.Id)) continue
    seen.add(sku.Id)
    const links = await getDownloadLinks(sessionForEdition.get(sku.edition)!, sku.Id, locale)
    const arm64 = links.find((l) => l.DownloadType === 2)
    if (arm64) {
      const fileName = basename(new URL(arm64.Uri).pathname) || 'Windows11_arm64.iso'
      return { url: arm64.Uri, fileName }
    }
  }
  throw new Error('No ARM64 image was offered for the selected language.')
}

/** Newest installer known to produce a working QEMU (11.0.93, v11.1.0-rc3).
 *  Later builds on the mirror are development releases: 12.0.0-rc3 (20261205)
 *  installs without the OpenSSL DLLs that its own libspice-server/libssh
 *  import, so qemu-system-aarch64.exe dies with 0xC0000135 on a fresh machine.
 *  Bump this only after checking that a newer build starts. */
const QEMU_KNOWN_GOOD_BUILD = '20260805'

/** Resolves a QEMU installer that is known to run, preferring the newest build
 *  at or below QEMU_KNOWN_GOOD_BUILD. Older installers live in year folders. */
export async function resolveQemuInstaller(): Promise<{ url: string; fileName: string; sizeBytes: number | null }> {
  const candidates: Array<{ name: string; date: string; base: string }> = []
  for (const base of [QEMU_LISTING, `${QEMU_LISTING}2026/`]) {
    try {
      const html = await fetchText(base)
      for (const match of html.matchAll(QEMU_SETUP_RE)) {
        candidates.push({ name: match[1], date: match[2], base })
      }
    } catch {
      // One mirror layout being unreachable must not lose the other.
    }
  }
  if (candidates.length === 0) throw new Error('Could not determine the latest QEMU installer version.')
  const usable = candidates.filter((c) => c.date <= QEMU_KNOWN_GOOD_BUILD)
  const pool = usable.length > 0 ? usable : candidates
  pool.sort((a, b) => (a.date < b.date ? 1 : -1))
  const url = `${pool[0].base}${pool[0].name}`
  return { url, fileName: pool[0].name, sizeBytes: await headContentLength(url) }
}

export interface ResolveResult {
  ok: boolean
  message: string
  info?: DownloadInfo
}

/** Is a downloaded file still what the vendor publishes? */
export interface DownloadProbe {
  id: DownloadJobId
  status: 'current' | 'outdated' | 'missing'
  /** Human-readable verdict, e.g. "A newer version is available (7.1 MB)." */
  message: string
  /** File already on disk for this job, if any. */
  localPath: string | null
  localSize: number
  /** File the vendor offers today, if it could be read. */
  remoteName: string | null
  remoteSize: number | null
}

export interface EnsureResult {
  ok: boolean
  /** True when something was actually downloaded/installed. */
  changed: boolean
  message: string
  probe: DownloadProbe
}

interface JobInfo {
  id: DownloadJobId
  title: string
  info: DownloadInfo | null
  phase: DownloadPhase
  received: number
  total: number
  cancelled: boolean
  message?: string
}

const JOB_TITLES: Record<DownloadJobId, string> = {
  qemu: 'QEMU for Windows',
  win11: 'Windows 11 ARM64 ISO',
  virtio: 'virtio-win drivers ISO',
  'guest-tools': 'QEMU guest tools'
}

/** What the app knows about the host's QEMU install, for update checks. */
export interface QemuFacts {
  installed: boolean
  path: string | null
  version: string | null
  /** Build date (YYYYMMDD) recorded when the app last installed QEMU. */
  build: string | null
}

/** Build date (YYYYMMDD) encoded in the official installer's file name. */
export function qemuBuildFromName(name: string): string | null {
  return /qemu-w64-setup-(\d{8})\.exe/i.exec(name)?.[1] ?? null
}

/** YYYYMMDD of a file's modification time (QEMU build dates are UTC). */
function fileBuildDate(path: string): string | null {
  try {
    return new Date(statSync(path).mtimeMs).toISOString().slice(0, 10).replace(/-/g, '')
  } catch {
    return null
  }
}

/**
 * Resolves download links, streams files to the app's downloads folder with
 * progress, resumes interrupted downloads when the server supports ranges,
 * and (for QEMU) runs the silent installer afterwards.
 */
export class DownloadManager extends EventEmitter {
  private readonly dir: string
  /** Installer URL the user chose instead of the official listing (WHPX build). */
  qemuInstallerOverride: string | null = null
  private readonly jobs: Record<DownloadJobId, JobInfo> = {
    qemu: { id: 'qemu', title: JOB_TITLES.qemu, info: null, phase: 'idle', received: 0, total: 0, cancelled: false },
    win11: { id: 'win11', title: JOB_TITLES.win11, info: null, phase: 'idle', received: 0, total: 0, cancelled: false },
    virtio: { id: 'virtio', title: JOB_TITLES.virtio, info: null, phase: 'idle', received: 0, total: 0, cancelled: false },
    'guest-tools': { id: 'guest-tools', title: JOB_TITLES['guest-tools'], info: null, phase: 'idle', received: 0, total: 0, cancelled: false }
  }
  /** Anubis auth cookies earned per job for fedorapeople.org downloads. */
  private readonly anubis = new Map<DownloadJobId, string>()
  private activeStreams = new Map<DownloadJobId, string>()

  constructor(userData: string, private readonly isQemuInstalled: () => Promise<boolean>) {
    super()
    this.dir = join(userData, 'downloads')
    mkdirSync(this.dir, { recursive: true })
  }

  /** Forgets a resolved installer so the next resolve uses the current choice. */
  setQemuInstaller(url: string | null): void {
    this.qemuInstallerOverride = url
    const job = this.jobs.qemu
    if (job.phase !== 'downloading' && job.phase !== 'installing') job.info = null
  }

  downloadsDir(): string {
    return this.dir
  }

  /** Marks jobs as downloaded/installed when their file already exists on
   *  disk (e.g. after an app restart). QEMU only counts as "done" when the
   *  binary is actually installed; the Windows ISO only counts as done when it
   *  really is a bootable ARM64 image (a partial download is not one). */
  async primeExisting(paths: Partial<Record<DownloadJobId, string>>, qemuInstalled: boolean): Promise<void> {
    for (const id of Object.keys(this.jobs) as DownloadJobId[]) {
      const known = paths[id]
      const p = (known && this.fileUsable(known) ? known : null) ?? this.scanExisting(id)
      if (!p) continue
      let size = 0
      try {
        size = statSync(p).size
      } catch {
        continue
      }
      if (size <= 0) continue
      const job = this.jobs[id]
      job.info = { id, title: job.title, fileName: basename(p), url: '', sizeBytes: size, destPath: p }
      job.received = size
      job.total = size
      if (id === 'qemu') {
        if (qemuInstalled) {
          job.phase = 'done'
          job.message = 'QEMU is already installed.'
        } else {
          job.phase = 'idle'
          job.message = 'Installer downloaded — click Download to install it.'
        }
      } else if (id === 'win11' && (await inspectBootArch(p)) !== 'arm64') {
        job.phase = 'idle'
        job.message = 'Existing ISO is not a bootable ARM64 Windows image — download it again.'
        this.emitJob(job, job.message)
        continue
      } else {
        job.phase = 'done'
        job.message = 'Downloaded.'
      }
    }
  }

  /** Path of the app-downloaded Windows 11 ARM64 ISO, if a bootable one is on
   *  disk. A large file that lacks the ARM64 EFI bootloader (partial download,
   *  wrong image) is deliberately NOT returned so the app never boots it. */
  async downloadedWin11Iso(): Promise<string | null> {
    const job = this.jobs.win11
    const cand =
      job.info?.destPath && this.fileUsable(job.info.destPath) ? job.info.destPath : this.scanExisting('win11')
    if (!cand) return null
    if ((await inspectBootArch(cand)) !== 'arm64') return null
    return cand
  }

  /** Path to the virtio-win drivers ISO if it was downloaded, else null. */
  downloadedVirtioIso(): string | null {
    return this.scanExisting('virtio')
  }

  /** Path to the downloaded guest-tools installer, if present. */
  downloadedGuestTools(): string | null {
    return this.scanExisting('guest-tools')
  }

  /** The resolved download info for a job (null before the first resolve). */
  jobInfo(id: DownloadJobId): DownloadInfo | null {
    return this.jobs[id].info
  }

  /**
   * Compares every downloadable component with what is installed or on disk:
   * the newest official QEMU build against the installed one, and each
   * fedorapeople file's current size against the local copy. A network failure
   * is reported per component instead of failing the whole check.
   */
  async checkAll(qemu: QemuFacts): Promise<ComponentCheck[]> {
    const [qemuCheck, win11, virtio, guestTools] = await Promise.all([
      this.checkQemu(qemu),
      this.checkWin11(),
      this.checkFedora('virtio'),
      this.checkFedora('guest-tools')
    ])
    return [qemuCheck, win11, virtio, guestTools]
  }

  private async checkQemu(facts: QemuFacts): Promise<ComponentCheck> {
    const base = { id: 'qemu' as const, title: JOB_TITLES.qemu }
    try {
      const latest = await resolveQemuInstaller()
      const latestBuild = qemuBuildFromName(latest.fileName)
      const localInstaller = this.scanExisting('qemu')
      const installerBuild = localInstaller ? qemuBuildFromName(basename(localInstaller)) : null
      // Newest of the recorded build, the downloaded installer and the
      // installed binary: a stale recorded build must not make a manually
      // updated QEMU look months out of date.
      const installedBuild =
        [facts.build, installerBuild, facts.path ? fileBuildDate(facts.path) : null]
          .filter((b): b is string => typeof b === 'string' && /^\d{8}$/.test(b))
          .sort()
          .pop() ?? null
      const latestVersion = latestBuild ? `build ${latestBuild}` : latest.fileName
      if (!facts.installed) {
        return {
          ...base,
          state: 'missing',
          localVersion: installerBuild ? `build ${installerBuild}` : null,
          latestVersion,
          sizeBytes: latest.sizeBytes,
          message:
            installerBuild && (!latestBuild || installerBuild >= latestBuild)
              ? `The newest installer${latest.sizeBytes ? ` (${formatBytes(latest.sizeBytes)})` : ''} is already downloaded — click Install.`
              : 'QEMU is not installed.'
        }
      }
      if (latestBuild && installedBuild) {
        const localVersion = `build ${installedBuild}`
        if (installedBuild < latestBuild) {
          return {
            ...base,
            state: 'outdated',
            localVersion,
            latestVersion,
            sizeBytes: latest.sizeBytes,
            message: `A newer official QEMU build (${latestBuild}) is available.`
          }
        }
        return {
          ...base,
          state: 'current',
          localVersion,
          latestVersion,
          sizeBytes: latest.sizeBytes,
          message: `QEMU${facts.version ? ` ${facts.version}` : ''} is up to date.`
        }
      }
      return {
        ...base,
        state: 'unknown',
        localVersion: facts.version,
        latestVersion,
        sizeBytes: latest.sizeBytes,
        message: 'QEMU is installed, but its build date could not be determined. Reinstall it to update.'
      }
    } catch (e) {
      return {
        ...base,
        state: 'unknown',
        localVersion: facts.version,
        latestVersion: null,
        sizeBytes: null,
        message: `Could not check for a newer QEMU build: ${e instanceof Error ? e.message : String(e)}`
      }
    }
  }

  private async checkWin11(): Promise<ComponentCheck> {
    const base = {
      id: 'win11' as const,
      title: JOB_TITLES.win11,
      latestVersion: null as string | null,
      sizeBytes: null as number | null
    }
    const local = this.scanExisting('win11')
    if (!local) {
      return {
        ...base,
        state: 'missing',
        localVersion: null,
        message: 'Not downloaded yet. The Windows 11 ARM64 image is required to install Windows.'
      }
    }
    const size = existingSize(local)
    // Deliberately no full ISO scan here: inspectBootArch reads the whole image
    // (several GB) and would stall the UI. A Windows 11 ARM64 ISO is well over
    // 2 GB, so a smaller file is an interrupted download. The real boot-loader
    // check runs in startVmById, right before QEMU is given the image.
    if (size < 2 * 1024 ** 3) {
      return {
        ...base,
        state: 'outdated',
        localVersion: formatBytes(size),
        sizeBytes: size,
        message: 'The image on disk is incomplete (it is far smaller than a Windows ISO) — download it again.'
      }
    }
    return {
      ...base,
      state: 'current',
      localVersion: formatBytes(size),
      sizeBytes: size,
      message: `The Windows image is on disk (${formatBytes(size)}). Its ARM64 boot loader is verified when the VM starts.`
    }
  }

  private async checkFedora(id: 'virtio' | 'guest-tools'): Promise<ComponentCheck> {
    const base = { id, title: JOB_TITLES[id] }
    const local = this.scanExisting(id)
    const localSize = local ? existingSize(local) : 0
    const url = id === 'guest-tools' ? GUEST_TOOLS : VIRTIO_WIN_ISO
    let remote: number | null = null
    let problem = ''
    try {
      const session = await getAnubisSession(url)
      if (session.protectedByGate && !session.cookie) {
        problem = 'the anti-bot gate refused the request'
      } else {
        remote = session.sizeBytes ?? (session.cookie ? await headUrl(url, session.cookie) : null)
      }
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e)
    }
    if (!local) {
      return {
        ...base,
        state: 'missing',
        localVersion: null,
        latestVersion: remote ? formatBytes(remote) : null,
        sizeBytes: remote,
        message: remote ? `Not downloaded (${formatBytes(remote)}).` : 'Not downloaded.'
      }
    }
    if (remote && remote !== localSize) {
      return {
        ...base,
        state: 'outdated',
        localVersion: formatBytes(localSize),
        latestVersion: formatBytes(remote),
        sizeBytes: remote,
        message: `A newer file is available (${formatBytes(remote)}; the copy on disk is ${formatBytes(localSize)}).`
      }
    }
    if (remote) {
      return {
        ...base,
        state: 'current',
        localVersion: formatBytes(localSize),
        latestVersion: formatBytes(remote),
        sizeBytes: remote,
        message: 'Up to date.'
      }
    }
    return {
      ...base,
      state: 'unknown',
      localVersion: formatBytes(localSize),
      latestVersion: null,
      sizeBytes: localSize,
      message: problem
        ? `Downloaded, but the update check failed: ${problem}`
        : 'Downloaded; the server does not report its size, so it cannot be compared.'
    }
  }

  private fileUsable(p: string): boolean {
    try {
      return statSync(p).size > 0
    } catch {
      return false
    }
  }

  /** Finds a job's file by name in the downloads folder when no path was
   *  recorded (e.g. the first run after an upgrade). */
  private scanExisting(id: DownloadJobId): string | null {
    let entries: string[]
    try {
      entries = readdirSync(this.dir)
    } catch {
      return null
    }
    if (id === 'qemu') {
      const q = entries.filter((n) => /^qemu-w64-setup-.*\.exe$/i.test(n)).sort()
      return q.length ? join(this.dir, q[q.length - 1]) : null
    }
    if (id === 'virtio') {
      return entries.some((n) => n.toLowerCase() === 'virtio-win.iso') ? join(this.dir, 'virtio-win.iso') : null
    }
    if (id === 'guest-tools') {
      return entries.some((n) => n.toLowerCase() === GUEST_TOOLS_EXE) ? join(this.dir, GUEST_TOOLS_EXE) : null
    }
    if (id === 'win11') {
      let best: string | null = null
      let bestSize = 512 * 1024 * 1024
      for (const n of entries) {
        if (!/\.iso$/i.test(n) || n.toLowerCase() === 'virtio-win.iso') continue
        try {
          const s = statSync(join(this.dir, n)).size
          if (s > bestSize) {
            bestSize = s
            best = join(this.dir, n)
          }
        } catch {
          // ignore unreadable entries
        }
      }
      return best
    }
    return null
  }

  /** Compares what is on disk with what the vendors currently publish, so the
   *  app can say whether QEMU, the Windows image, the drivers and the guest
   *  tools are up to date instead of silently reusing stale files. */
  async probe(id: DownloadJobId, locale: string): Promise<DownloadProbe> {
    const job = this.jobs[id]
    const known = job.info?.destPath && this.fileUsable(job.info.destPath) ? job.info.destPath : null
    const localPath = known ?? this.scanExisting(id)
    let localSize = 0
    if (localPath) {
      try {
        localSize = statSync(localPath).size
      } catch {
        localSize = 0
      }
    }
    let remoteName: string | null = null
    let remoteSize: number | null = null
    try {
      if (id === 'qemu') {
        const r = await resolveQemuInstaller()
        remoteName = r.fileName
        remoteSize = r.sizeBytes
      } else if (id === 'win11') {
        const r = await resolveWindows11Iso(locale)
        remoteName = r.fileName
        remoteSize = await headContentLength(r.url)
      } else {
        const url = id === 'guest-tools' ? GUEST_TOOLS : VIRTIO_WIN_ISO
        remoteName = id === 'guest-tools' ? GUEST_TOOLS_EXE : 'virtio-win.iso'
        const session = await getAnubisSession(url)
        if (session.cookie) {
          this.anubis.set(id, session.cookie)
          remoteSize = session.sizeBytes ?? (await headUrl(url, session.cookie))
        } else if (!session.protectedByGate) {
          remoteSize = session.sizeBytes
        }
      }
    } catch {
      // Offline or the vendor changed the page: fall back to what we have.
    }
    const installed = id === 'qemu' ? await this.isQemuInstalled() : false
    const recorded = localPath ? basename(localPath) : null
    let status: DownloadProbe['status'] = 'current'
    if (id === 'qemu') {
      if (!installed) status = 'missing'
      else if (remoteName && recorded && recorded !== remoteName) status = 'outdated'
    } else if (!localPath || localSize === 0) {
      status = 'missing'
    } else if (id === 'win11') {
      // Microsoft renames each new build, so the image is judged by size: a
      // file clearly smaller than what is offered today is stale or partial.
      if (remoteSize && localSize < remoteSize * 0.99) status = 'outdated'
    } else if (remoteSize && Math.abs(localSize - remoteSize) > 1) {
      status = 'outdated'
    }
    const sizeText = remoteSize ? formatBytes(remoteSize) : null
    const message =
      status === 'missing'
        ? id === 'qemu' && installed
          ? 'QEMU is installed.'
          : 'Not downloaded yet.'
        : status === 'outdated'
          ? `A newer version is available${sizeText ? ` (${sizeText})` : ''}.`
          : `Up to date${sizeText ? ` (${sizeText})` : ''}.`
    return { id, status, message, localPath, localSize, remoteName, remoteSize }
  }

  /** Probes a job and, when it is missing or stale, downloads it. Used by the
   *  automatic setup so every piece the install needs is present and current. */
  async ensureCurrent(id: DownloadJobId, locale: string): Promise<EnsureResult> {
    const before = await this.probe(id, locale)
    if (before.status === 'current') return { ok: true, changed: false, message: before.message, probe: before }
    // A stale file must go, otherwise the streamer resumes into the old bytes.
    if (before.status === 'outdated' && before.localPath) rmSync(before.localPath, { force: true })
    // Always resolve the current link: a re-download must never reuse the
    // stale URL/name of the file we just deleted.
    const resolved = await this.resolve(id, locale, true)
    if (!resolved.ok) return { ok: false, changed: false, message: resolved.message, probe: before }
    const started = await this.start(id)
    return { ok: started.ok, changed: started.ok, message: started.message, probe: before }
  }

  status(id: DownloadJobId): DownloadEvent {
    const job = this.jobs[id]
    const base: DownloadEvent = { id, phase: job.phase, receivedBytes: job.received, totalBytes: job.total }
    if (job.message) base.message = job.message
    return job.info ? { ...base, destPath: job.info.destPath } : base
  }

  private emitJob(job: JobInfo, message?: string): void {
    const ev: DownloadEvent = { id: job.id, phase: job.phase, receivedBytes: job.received, totalBytes: job.total }
    ev.message = message ?? job.message
    if (job.info) ev.destPath = job.info.destPath
    this.emit('event', ev)
  }

  /** Finds the download URL and target file name for a job. */
  async resolve(id: DownloadJobId, locale: string, fresh = false): Promise<ResolveResult> {
    const job = this.jobs[id]
    job.phase = 'resolving'
    const keepInfo = job.info
    if (fresh) job.info = null
    job.received = 0
    job.total = 0
    job.cancelled = false
    this.emitJob(job, 'Looking for the download link…')
    try {
      let url = ''
      let fileName = ''
      let sizeBytes: number | null = null
      if (id === 'qemu') {
        // A WHPX build picked by the user wins over the official listing.
        const chosen = this.qemuInstallerOverride
        if (chosen) {
          url = chosen
          fileName = chosen.split(/[\\/]/).pop() || 'qemu-setup.exe'
          sizeBytes = null
        } else {
          const r = await resolveQemuInstaller()
          url = r.url
          fileName = r.fileName
          sizeBytes = r.sizeBytes
        }
      } else if (id === 'win11') {
        const r = await resolveWindows11Iso(locale)
        url = r.url
        fileName = r.fileName
        sizeBytes = await headContentLength(url)
      } else {
        // virtio-win lives on fedorapeople.org, which sits behind an Anubis
        // proof-of-work gate; earn a session cookie before streaming. When the
        // gate is gone, download directly instead of refusing to start.
        url = id === 'guest-tools' ? GUEST_TOOLS : VIRTIO_WIN_ISO
        fileName = id === 'guest-tools' ? GUEST_TOOLS_EXE : 'virtio-win.iso'
        this.anubis.delete(id)
        const session = await getAnubisSession(url)
        if (session.cookie) this.anubis.set(id, session.cookie)
        if (session.protectedByGate && !session.cookie) {
          throw new Error(
            'fedorapeople.org refused automated access (bot protection). Please download this file manually in a browser and point the VM at it.'
          )
        }
        sizeBytes = session.sizeBytes ?? (session.cookie ? await headUrl(url, session.cookie) : null)
      }
      const info: DownloadInfo = { id, title: job.title, fileName, url, sizeBytes, destPath: join(this.dir, fileName) }
      job.info = info
      let have = existingSize(info.destPath)
      // Surface the real size right away so the card shows "Download (1.2 GB)"
      // (and a progress bar) instead of "0 B" while the file is still missing.
      job.received = have
      job.total = info.sizeBytes ?? have
      if (id !== 'win11' && info.sizeBytes && have > 0 && have !== info.sizeBytes) {
        // A different (newer) file is offered under the same name. Appending to
        // the old copy would corrupt it, so start the new download cleanly.
        rmSync(info.destPath, { force: true })
        have = 0
        job.received = 0
      }
      if (id === 'win11' && have > 0 && (await inspectBootArch(info.destPath)) !== 'arm64') {
        // A leftover partial/corrupt download would never boot and resuming it
        // would corrupt the re-download, so drop it and start fresh.
        rmSync(info.destPath, { force: true })
        job.received = 0
        job.total = 0
        job.phase = 'idle'
        this.emitJob(job, 'The old Windows ISO file was incomplete — downloading a fresh copy.')
        return { ok: true, message: 'Fresh download.', info }
      }
      if (have > 0 && (info.sizeBytes == null || have >= info.sizeBytes)) {
        // The file already exists in full (e.g. downloaded in a previous
        // session) — surface it as done instead of asking the user to
        // download again.
        job.received = have
        job.total = have
        if (id === 'qemu' && !(await this.isQemuInstalled())) {
          job.phase = 'idle'
          job.message = 'Installer downloaded — click Download to install it.'
          this.emitJob(job, job.message)
          return { ok: true, message: 'Installer already downloaded.', info }
        }
        job.phase = 'done'
        job.message = id === 'qemu' ? 'QEMU is already installed.' : 'Downloaded.'
        this.emitJob(job, job.message)
        return { ok: true, message: 'Already downloaded.', info }
      }
      job.phase = 'idle'
      this.emitJob(job, `Ready: ${fileName}${sizeBytes ? ` (${formatBytes(sizeBytes)})` : ''}`)
      return { ok: true, message: 'Resolved.', info }
    } catch (e) {
      job.phase = 'error'
      if (fresh) job.info = keepInfo
      this.emitJob(job, e instanceof Error ? e.message : String(e))
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  }

  /**
   * Streams the resolved file and, for QEMU, installs it afterwards.
   * `forceInstall` runs the QEMU installer even when a QEMU is already
   * installed — the update path for a newer official build.
   */
  async start(id: DownloadJobId, opts?: { forceInstall?: boolean }): Promise<OpResult> {
    const job = this.jobs[id]
    if (!job.info) return { ok: false, message: 'Resolve the download link first.' }
    if (job.phase === 'downloading' || job.phase === 'installing') return { ok: false, message: 'Already running.' }
    job.cancelled = false

    // QEMU is a two-part job: the installer must actually run. If the file is
    // already fully on disk (e.g. a previous attempt downloaded it) but QEMU
    // is not installed yet, install from the existing file instead of
    // claiming "done".
    if (id === 'qemu') {
      const forced = opts?.forceInstall === true
      const fileFull = job.info.sizeBytes ? existingSize(job.info.destPath) >= job.info.sizeBytes : false
      if (!forced && (await this.isQemuInstalled()) && job.info.sizeBytes === null) {
        // Installed and we cannot compare versions (vendor listing offline).
        job.phase = 'done'
        this.emitJob(job, 'QEMU is already installed.')
        return { ok: true, message: 'QEMU is already installed.' }
      }
      if (!fileFull) {
        const res = await this.stream(job)
        if (!res.ok) {
          job.phase = 'error'
          this.emitJob(job, res.message)
          return res
        }
      } else if (!forced && (await this.isQemuInstalled())) {
        job.phase = 'done'
        job.received = job.total = job.info.sizeBytes ?? 0
        this.emitJob(job, 'QEMU is already installed.')
        return { ok: true, message: 'QEMU is already installed.' }
      }

      job.phase = 'installing'
      this.emitJob(job, 'Installing QEMU… (confirm the UAC prompt if one appears)')
      const install = await installQemuSilent(job.info.destPath)
      if (!install.ok) {
        job.phase = 'error'
        this.emitJob(job, install.message)
        return install
      }
      const installed = await waitFor(() => this.isQemuInstalled(), 120_000, 2000)
      if (!installed) {
        job.phase = 'error'
        this.emitJob(job, 'QEMU was downloaded but did not finish installing. Run the installer from the downloads folder manually.')
        return { ok: false, message: 'QEMU install did not complete.' }
      }
      job.phase = 'done'
      job.total = job.received
      this.emitJob(job, 'QEMU installed.')
      return { ok: true, message: 'QEMU installed.' }
    }

    // The file may already be fully on disk (e.g. after a cancelled run).
    if (job.info.sizeBytes && existingSize(job.info.destPath) >= job.info.sizeBytes) {
      job.phase = 'done'
      job.received = job.total = job.info.sizeBytes
      this.emitJob(job, 'Already downloaded.')
      return { ok: true, message: 'Already downloaded.' }
    }

    const res = await this.stream(job)
    if (!res.ok) {
      job.phase = 'error'
      this.emitJob(job, res.message)
      return res
    }

    job.phase = 'done'
    job.total = job.received
    this.emitJob(job, 'Finished.')
    return { ok: true, message: 'Finished.' }
  }

  cancel(id: DownloadJobId): void {
    this.jobs[id].cancelled = true
  }

  private stream(job: JobInfo): Promise<OpResult> {
    const dest = job.info!.destPath
    return new Promise((resolve) => {
      const existing = existingSize(dest)
      const resumeFrom = existing > 0 ? existing : 0
      job.received = resumeFrom
      job.total = resumeFrom
      job.phase = 'downloading'
      this.emitJob(job, resumeFrom > 0 ? `Resuming from ${formatBytes(resumeFrom)}…` : 'Downloading…')

      this.activeStreams.set(job.id, job.info!.destPath)
      let finished = false
      let attempts = 0

      const fail = (message: string): void => {
        if (finished) return
        finished = true
        this.activeStreams.delete(job.id)
        resolve({ ok: false, message })
      }

      const downloadFrom = (url: string, offset: number, depth: number): void => {
        if (finished) return
        const mod = url.startsWith('https:') ? https : http
        const headers: Record<string, string> = { 'User-Agent': UA }
        const cookie = this.anubis.get(job.id)
        if (cookie) headers['Cookie'] = cookie
        if (offset > 0) headers['Range'] = `bytes=${offset}-`
        const req = mod.get(url, { headers }, (res) => {
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400 && res.headers.location && depth < 5) {
            res.resume()
            downloadFrom(res.headers.location, 0, depth + 1)
            return
          }
          if (status !== 200 && status !== 206) {
            res.resume()
            fail(`Download failed (HTTP ${status}).`)
            return
          }
          // A 200 means the server ignored the Range header; start over.
          if (status === 200 && offset > 0) {
            res.resume()
            rmSync(dest, { force: true })
            job.received = 0
            job.total = 0
            downloadFrom(url, 0, depth + 1)
            return
          }
          const total = contentLengthFromHeaders(res, offset)
          if (total > 0) job.total = total
          res.on('data', (chunk: Buffer) => {
            if (job.cancelled) {
              res.destroy()
              this.activeStreams.delete(job.id)
              resolve({ ok: false, message: 'Cancelled.' })
              return
            }
            job.received += chunk.length
            if (job.received % (1024 * 256) < 1024) this.emitJob(job)
          })
          const file = createWriteStream(dest, { flags: offset > 0 ? 'a' : 'w' })
          file.on('error', (e) => fail(`Could not write to disk: ${e.message}`))
          file.on('finish', () => {
            if (finished) return
            finished = true
            this.activeStreams.delete(job.id)
            job.total = job.received
            this.emitJob(job, 'Download complete.')
            resolve({ ok: true, message: 'Downloaded.' })
          })
          res.pipe(file, { end: false })
          res.on('end', () => {
            this.activeStreams.delete(job.id)
            file.end()
          })
          res.on('error', (e) => {
            file.destroy()
            retryOrFail(`Download interrupted: ${e.message}`)
          })
        })
        req.on('error', (e) => retryOrFail(`Network error: ${e.message}`))
      }

      /** Retry resumable network failures a few times before giving up. */
      const retryOrFail = (message: string): void => {
        if (finished) return
        attempts += 1
        if (attempts >= 4 || job.cancelled) {
          fail(message)
          return
        }
        this.activeStreams.delete(job.id)
        const at = existingSize(dest)
        job.received = at
        job.total = at
        this.emitJob(job, `Connection dropped, retrying… (${attempts})`)
        setTimeout(() => {
          if (job.cancelled || finished) return
          downloadFrom(job.info!.url, at, 0)
        }, 800)
      }

      downloadFrom(job.info!.url, resumeFrom, 0)
    })
  }
}

function existingSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Total byte count from a 200 or 206 response, if the server sent one. */
function contentLengthFromHeaders(res: http.IncomingMessage, offset: number): number {
  if (res.statusCode === 206) {
    const m = /(\d+|\*)$/.exec(res.headers['content-range'] ?? '')
    const full = m ? Number(m[1]) : 0
    if (full > 0) return full
  }
  const len = Number(res.headers['content-length'])
  return Number.isFinite(len) && len > 0 ? len + offset : 0
}

/**
 * Runs the NSIS installer silently. A non-elevated app cannot spawn an
 * installer that requests administrator rights (Windows refuses with
 * ERROR_ELEVATION_REQUIRED), so on that error the installer is relaunched
 * elevated — the UAC prompt appears and the install then proceeds.
 */
export function installQemuSilent(exePath: string): Promise<OpResult> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (r: OpResult): void => {
      if (settled) return
      settled = true
      resolve(r)
    }
    let child: ReturnType<typeof spawn> | null = null
    try {
      child = spawn(exePath, ['/S'], { windowsHide: true, stdio: 'ignore' })
    } catch (e) {
      settle({ ok: false, message: e instanceof Error ? e.message : String(e) })
      return
    }
    child.on('error', (e) => {
      // Windows reports a UAC-requiring installer as EACCES, or as "spawn
      // UNKNOWN" (ERROR_ELEVATION_REQUIRED = 740) from Node, so any of those
      // must retry through an elevated launch instead of failing.
      const code = (e as NodeJS.ErrnoException).code
      const needsElevation =
        process.platform === 'win32' &&
        (code === 'EACCES' ||
          code === 'EPERM' ||
          code === 'UNKNOWN' ||
          /elevation|\b740\b|eacces|access is denied|spawn unknown/i.test(e.message))
      if (needsElevation) {
        void installQemuElevated(exePath).then(settle)
        return
      }
      settle({ ok: false, message: `Could not launch the installer: ${e.message}` })
    })
    child.on('close', () => settle({ ok: true, message: 'Installer launched.' }))
  })
}

/** Launches the installer elevated via PowerShell; waits for it to exit. */
function installQemuElevated(exePath: string): Promise<OpResult> {
  return new Promise((resolve) => {
    const escaped = exePath.replace(/'/g, "''")
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // -PassThru + $p.ExitCode: a declined UAC prompt or a failed install
        // must not be reported as a successful launch.
        `$p = Start-Process -FilePath '${escaped}' -ArgumentList '/S' -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode`
      ],
      { windowsHide: true, stdio: 'ignore' }
    )
    child.on('error', (e) =>
      resolve({ ok: false, message: `Could not launch the elevated installer: ${e.message}` })
    )
    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        message: code === 0 ? 'Installer launched.' : 'The QEMU installer did not complete — was the elevation prompt declined?'
      })
    })
  })
}

/** Polls a predicate until it returns true or the timeout elapses. */
export async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10))
  return `${(bytes / 2 ** (10 * i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}
