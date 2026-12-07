import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Windows hypervisor platform (WHPX), the Windows optional feature QEMU needs for
 * '-accel whpx'. Enabling it needs elevation, so the app offers it explicitly
 * instead of pretending it is a first-run step.
 *
 * Two independent things have to be right before QEMU can accelerate:
 *   1. the Windows feature - every PC ships WinHvPlatform.dll, so the DLLs say
 *      nothing about it, and only DISM (elevated) reports the real state;
 *   2. the QEMU binary must be built WITH WHPX - the official Windows
 *      installers are, a hand-built one may not be, and
 *      'qemu-system-aarch64 -accel help' prints the accelerators the binary
 *      really has, unelevated and instantly. A binary that cannot start (Qt
 *      DLLs missing) still answers, so the strings inside it are the fallback
 *      evidence: a WHPX build mentions the WinHvPlatform shim it links.
 */

const FEATURE = 'HypervisorPlatform'
const SYSTEM32 = 'C:\\Windows\\System32'
const DLLS = ['WinHvPlatform.dll', 'WinHvEmulation.dll']
/** Marks a binary compiled with WHPX support (Whitequark's shim name). */
const WHPX_MARKER = 'WinHvPlatform'
/** Remembers the verdict for one installed QEMU build. */
const INSTALL_MEMO = 'whpx-install.json'

export interface WhpxState {
  /** The optional feature is enabled. Only DISM can tell; see 'managed'. */
  featureEnabled: boolean
  /** True when the report comes from Windows itself, not from a fallback. */
  managed: boolean
  /** WinHvPlatform.dll and WinHvEmulation.dll exist (they always do). */
  dllsPresent: boolean
  /** This process can change the feature (it runs elevated). */
  elevated: boolean
  /** The installed QEMU binary was built with WHPX support. */
  qemuSupportsWhpx: boolean
  /** An installer of a WHPX build is already downloaded. */
  whpxBuildDownloaded: boolean
  /** Why the state is approximate, when it is. */
  note?: string
}

export interface WhpxResult {
  ok: boolean
  message: string
  /** Windows has to restart before the platform is usable. */
  rebootRequired: boolean
}

interface ExecResult {
  code: number
  out: string
}

function exec(command: string, args: string[], timeoutMs = 240000): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const raw = err && typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code?: unknown }).code) : err ? 1 : 0
        resolve({ code: raw, out: String(stdout) + String(stderr) })
      }
    )
  })
}

/** 'net session' only answers for administrators; cheap, no PowerShell needed. */
export async function isElevated(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  const res = await exec('net', ['session'], 15000)
  return res.code === 0
}

/**
 * True when the given QEMU binary was built with WHPX: either it lists 'whpx'
 * among its accelerators, or (when it cannot start, e.g. outside its folder)
 * its strings carry the hypervisor shim.
 */
export async function whpxBuildCheck(qemuPath: string | null): Promise<boolean> {
  if (process.platform !== 'win32') return false
  if (!qemuPath || !existsSync(qemuPath)) return false
  const res = await exec(qemuPath, ['-accel', 'help'], 20000)
  // 'Accelerators supported in QEMU binary: tcg whpx'
  if (/^\s*whpx\s*$/im.test(res.out)) return true
  // It answered and did not list whpx: that verdict is final.
  if (/accelerators|beschleuniger/i.test(res.out)) return false
  return isWhpxBuildFile(qemuPath)
}
/** Small JSON side-car files next to the downloaded files: verdicts, not data. */
function readMemo(file: string): Record<string, any> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeMemo(file: string, value: Record<string, any>): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
  } catch {
    // A read-only folder only costs a re-check later.
  }
}

/** True when the file carries a QEMU compiled with WHPX. */
export function isWhpxBuildFile(file: string): boolean {
  try {
    // The installer holds the binaries too, so the same marker works for both.
    return readFileSync(file, 'latin1').includes(WHPX_MARKER)
  } catch {
    return false
  }
}

export interface WhpxBuildState {
  /** Path of an installer whose package contains a WHPX-enabled QEMU. */
  path: string | null
  /** Its file name, for the UI. */
  fileName: string | null
}

/**
 * Looks for an installer that carries a WHPX-enabled QEMU (the official ones
 * are all built with it, but a hand-built one may not be). Candidates are the
 * installers of the download folder plus anything named '*whpx*' next to a
 * QEMU. Answers are memoised per file (path, size, mtime) because the check
 * reads whole installers and would otherwise run on every host refresh.
 */
export function findWhpxBuild(dirs: string[], memoFile: string | null = null): WhpxBuildState {
  const memo = memoFile ? readMemo(memoFile) : {}
  let dirty = false
  for (const dir of dirs) {
    if (!dir) continue
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!/\.exe$/i.test(name)) continue
      if (!/whpx/i.test(name) && !/^qemu-w64-setup-/i.test(name)) continue
      const file = dir + '\\' + name
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(file)
      } catch {
        continue
      }
      if (st.size < 20 * 1024 * 1024) continue
      const key = file + '|' + st.size + '|' + Math.floor(st.mtimeMs)
      let verdict = memo[key]
      if (verdict === undefined) {
        verdict = isWhpxBuildFile(file)
        memo[key] = verdict
        dirty = true
      }
      if (verdict) {
        if (dirty && memoFile) writeMemo(memoFile, memo)
        return { path: file, fileName: name }
      }
    }
  }
  if (dirty && memoFile) writeMemo(memoFile, memo)
  return { path: null, fileName: null }
}

/** Stores that the installed QEMU was checked for WHPX support. */
export function writeInstallMemo(dir: string | null, fingerprint: string | null, supported: boolean): void {
  if (!dir || !fingerprint) return
  try {
    const file = dir + '\\' + INSTALL_MEMO
    const memo = readMemo(file)
    memo[fingerprint] = { supported, at: Date.now() }
    writeMemo(file, memo)
  } catch {
    // A read-only install folder only costs a re-check later.
  }
}

export function installFingerprint(dir: string): string | null {
  try {
    const file = dir + '\\qemu-system-aarch64.exe'
    const st = statSync(file)
    return createHash('sha1').update(file + '|' + st.size + '|' + st.mtimeMs).digest('hex')
  } catch {
    return null
  }
}/** Reads the feature state. Never throws and never prompts. */
export async function getWhpxState(qemuPath: string | null, whpxBuildPath: string | null): Promise<WhpxState> {
  const dllsPresent = DLLS.every((d) => existsSync(SYSTEM32 + '\\' + d))
  const elevated = await isElevated()
  const qemuSupportsWhpx = await whpxBuildCheck(qemuPath)
  const whpxBuildDownloaded = Boolean(whpxBuildPath)
  const base = { dllsPresent, elevated, qemuSupportsWhpx, whpxBuildDownloaded }
  if (process.platform !== 'win32') {
    return { ...base, featureEnabled: false, managed: false, note: 'WHPX exists on Windows only.' }
  }
  // Every Windows install carries these DLLs, so an unelevated app reports that
  // it does not know instead of guessing - guessing 'enabled' is what made the
  // Dashboard offer an uninstall for a feature nobody had installed.
  if (!elevated) {
    return {
      ...base,
      featureEnabled: false,
      managed: false,
      note: 'Unknown: Windows only reports this to an administrator. Restart ARM64onX86 as administrator to see and change it.'
    }
  }
  const info = await exec('dism.exe', ['/online', '/get-featureinfo', '/featurename:' + FEATURE], 120000)
  if (info.code !== 0) {
    return { ...base, featureEnabled: false, managed: false, note: 'DISM could not be queried.' }
  }
  const enabled = /State\s*:\s*(Enabled|Aktiviert)/i.test(info.out)
  return { ...base, featureEnabled: enabled, managed: true }
}

/** Enables or disables the feature. Needs an elevated process. */
export async function setWhpxEnabled(enabled: boolean): Promise<WhpxResult> {
  if (process.platform !== 'win32') {
    return { ok: false, message: 'WHPX is a Windows feature.', rebootRequired: false }
  }
  if (!(await isElevated())) {
    return {
      ok: false,
      message: 'Changing WHPX needs administrator rights. Restart ARM64onX86 as administrator, or enable the Windows feature yourself.',
      rebootRequired: false
    }
  }
  const flag = enabled ? '/enable-feature' : '/disable-feature'
  // '/norestart' leaves the reboot to the user, and no console window opens.
  const res = await exec('dism.exe', ['/online', flag, '/featurename:' + FEATURE, '/all', '/norestart'], 900000)
  if (res.code !== 0) {
    const lines = res.out
      .split(/\r?\n/)
      .filter((l) => /error|fehler|0x[0-9a-f]{8}/i.test(l))
      .slice(0, 3)
      .join(' ')
    return {
      ok: false,
      message: 'Windows could not change the WHPX feature (exit code ' + res.code + ').' + (lines ? ' ' + lines.slice(0, 300) : ''),
      rebootRequired: false
    }
  }
  return {
    ok: true,
    message: 'Windows hypervisor platform ' + (enabled ? 'enabled' : 'disabled') + '. Restart Windows so the change takes effect.',
    rebootRequired: true
  }
}