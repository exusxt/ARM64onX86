import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

/**
 * Windows hypervisor platform (WHPX), the Windows optional feature QEMU needs for
 * '-accel whpx'. Enabling it needs elevation, so the app offers it explicitly
 * instead of pretending it is a first-run step.
 *
 * Even when the feature is enabled, Windows only exposes the API while the
 * hypervisor runs: nested inside another hypervisor (Hyper-V, Virtual Machine
 * Platform, VBS / Memory Integrity) the DLLs are present but the platform
 * refuses to start. Both facts are therefore reported separately.
 */

const FEATURE = 'HypervisorPlatform'
const SYSTEM32 = 'C:\\Windows\\System32'
const DLLS = ['WinHvPlatform.dll', 'WinHvEmulation.dll']

export interface WhpxState {
  /** The optional feature is enabled (or Windows reports no opinion). */
  featureEnabled: boolean
  /** True when the report comes from Windows itself, not from a fallback. */
  managed: boolean
  /** WinHvPlatform.dll and WinHvEmulation.dll exist. */
  dllsPresent: boolean
  /** This process can change the feature (it runs elevated). */
  elevated: boolean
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

/** Reads the feature state. Never throws and never prompts. */
export async function getWhpxState(): Promise<WhpxState> {
  const dllsPresent = DLLS.every((d) => existsSync(SYSTEM32 + '\\' + d))
  const elevated = await isElevated()
  if (process.platform !== 'win32') {
    return { featureEnabled: false, managed: false, dllsPresent, elevated, note: 'WHPX exists on Windows only.' }
  }
  // DISM refuses to answer without elevation, and the enabled feature writes no
  // registry key of its own, so an unelevated app reports the inferred state:
  // Windows serves the API DLLs only from the side-by-side store while the
  // feature is enabled. Turning it off deliberately still gets caught later:
  // QEMU cannot start with '-accel whpx' and the app says why.
  if (!elevated) {
    return {
      featureEnabled: dllsPresent,
      managed: false,
      dllsPresent,
      elevated,
      note: 'Approximate: Windows reports the exact state once the app runs as administrator.'
    }
  }
  const info = await exec('dism.exe', ['/online', '/get-featureinfo', '/featurename:' + FEATURE], 120000)
  if (info.code !== 0) {
    return { featureEnabled: dllsPresent, managed: false, dllsPresent, elevated, note: 'DISM could not be queried.' }
  }
  const enabled = /State\s*:\s*(Enabled|Aktiviert)/i.test(info.out)
  return { featureEnabled: enabled, managed: true, dllsPresent, elevated }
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
  // '/source windows' keeps DISM off the internet; /norestart leaves the reboot
  // to the user, /quiet avoids a console window.
  const res = await exec(
    'dism.exe',
    ['/online', flag, '/featurename:' + FEATURE, '/all', '/norestart'],
    900000
  )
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
    message:
      'Windows hypervisor platform ' + (enabled ? 'enabled' : 'disabled') + '. Restart Windows so the change takes effect.',
    rebootRequired: true
  }
}