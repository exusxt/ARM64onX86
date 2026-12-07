/**
 * Persistent VM library: stores every VM definition in a single JSON file
 * under userData, so definitions survive restarts and re-installs.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AppConfig, OpResult, OsPreset, VmConfig } from '../shared/types'
import { APP_SETTINGS_FILE, VM_LIBRARY_FILE, VARS_DIR } from './qemuConsts'

export class Store {
  private userData: string

  constructor(userData: string) {
    this.userData = userData
    mkdirSync(userData, { recursive: true })
  }

  private settingsPath(): string {
    return join(this.userData, APP_SETTINGS_FILE)
  }

  private libraryPath(): string {
    return join(this.userData, VM_LIBRARY_FILE)
  }

  loadConfig(): AppConfig {
    try {
      const raw = JSON.parse(readFileSync(this.settingsPath(), 'utf-8')) as Partial<AppConfig>
      return {
        qemuPath: typeof raw.qemuPath === 'string' ? raw.qemuPath : null,
        defaultVmDir: typeof raw.defaultVmDir === 'string' && raw.defaultVmDir ? raw.defaultVmDir : join(this.userData, 'vms'),
        qemuAutoDetected: raw.qemuAutoDetected !== false,
        win11IsoPath: typeof raw.win11IsoPath === 'string' ? raw.win11IsoPath : null,
        downloadPaths: raw.downloadPaths && typeof raw.downloadPaths === 'object' ? (raw.downloadPaths as AppConfig['downloadPaths']) : {},
        qemuBuild: typeof raw.qemuBuild === 'string' ? raw.qemuBuild : null,
        whpxEnabled: raw.whpxEnabled === true,
        whpxBuild: typeof raw.whpxBuild === 'string' ? raw.whpxBuild : null,
        qemuWhpxUnsupported: typeof raw.qemuWhpxUnsupported === 'string' ? raw.qemuWhpxUnsupported : null
      }
    } catch {
      return {
        qemuPath: null,
        defaultVmDir: join(this.userData, 'vms'),
        qemuAutoDetected: true,
        win11IsoPath: null,
        downloadPaths: {},
        qemuBuild: null,
        whpxEnabled: false,
        whpxBuild: null,
        qemuWhpxUnsupported: null
      }
    }
  }

  saveConfig(config: AppConfig): void {
    mkdirSync(dirOf(this.settingsPath()), { recursive: true })
    writeFileSync(this.settingsPath(), JSON.stringify(config, null, 2), 'utf-8')
  }

  listVms(): VmConfig[] {
    try {
      const raw = JSON.parse(readFileSync(this.libraryPath(), 'utf-8')) as Partial<VmConfig>[]
      return Array.isArray(raw) ? raw.map((v) => normalizeVm(v)) : []
    } catch {
      return []
    }
  }

  getVm(id: string): VmConfig | null {
    const vm = this.listVms().find((v) => v.id === id)
    return vm ? normalizeVm(vm) : null
  }

  saveVm(vm: VmConfig): OpResult {
    const list = this.listVms()
    const idx = list.findIndex((v) => v.id === vm.id)
    if (idx >= 0) list[idx] = vm
    else list.push(vm)
    mkdirSync(dirOf(this.libraryPath()), { recursive: true })
    writeFileSync(this.libraryPath(), JSON.stringify(list, null, 2), 'utf-8')
    return { ok: true, message: idx >= 0 ? 'VM updated.' : 'VM created.' }
  }

  /** Applies a partial update to one stored VM (e.g. the installed flag). */
  updateVm(id: string, patch: Partial<VmConfig>): VmConfig | null {
    const list = this.listVms()
    const idx = list.findIndex((v) => v.id === id)
    if (idx < 0) return null
    list[idx] = { ...list[idx], ...patch }
    mkdirSync(dirOf(this.libraryPath()), { recursive: true })
    writeFileSync(this.libraryPath(), JSON.stringify(list, null, 2), 'utf-8')
    return list[idx]
  }

  deleteVm(id: string): OpResult {
    const list = this.listVms().filter((v) => v.id !== id)
    mkdirSync(dirOf(this.libraryPath()), { recursive: true })
    writeFileSync(this.libraryPath(), JSON.stringify(list, null, 2), 'utf-8')
    return { ok: true, message: 'VM deleted.' }
  }

  /** Per-VM UEFI variable store path (a writable copy of the firmware). */
  varsPath(vm: VmConfig): string {
    return join(this.userData, VARS_DIR, `${vm.id}-vars.fd`)
  }
}

/** A freshly minted VM definition with sensible ARM64 defaults. */
/** Generates a random local-account password for the unattended install. */
export function randomPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#'
  let out = ''
  const rnd = new Uint32Array(12)
  ;(globalThis.crypto as Crypto).getRandomValues(rnd)
  for (const v of rnd) out += alphabet[v % alphabet.length]
  return out
}

export function defaultVm(config: AppConfig, name: string, os: OsPreset): VmConfig {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const id = randomUUID()
  const windows11 = os === 'windows11-arm64'
  return {
    id,
    name,
    os,
    ramMb: 4096,
    cpus: 4,
    diskPath: join(config.defaultVmDir, `${name.replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'vm'}-${stamp}.qcow2`),
    diskSizeGb: 64,
    diskCreated: false,
    isoPath: null,
    vhdxPath: null,
    vhdxInterface: 'virtio',
    firmwarePath: null,
    display: 'vnc',
    network: 'user',
    accel: 'auto',
    diskInterface: 'usb',
    extraArgs: '',
    unattended: windows11,
    unattendUser: 'a64user',
    unattendPassword: randomPassword(),
    createdAt: new Date().toISOString()
  }
}

/**
 * Guarantees that an unattended VM has credentials. The renderer creates VMs
 * with an empty password field; without this the answer file would set a blank
 * password and the logon details shown to the user would be empty.
 */
export function ensureCredentials(vm: VmConfig): VmConfig {
  if (!vm.unattended) return vm
  return {
    ...vm,
    unattendUser: vm.unattendUser?.trim() ? vm.unattendUser.trim() : 'a64user',
    unattendPassword: vm.unattendPassword ? vm.unattendPassword : randomPassword()
  }
}

/** Fills defaults for fields added after a VM was first saved. */
function normalizeVm(v: Partial<VmConfig>): VmConfig {
  return {
    id: v.id ?? '',
    name: v.name ?? 'Unnamed VM',
    os: v.os ?? 'windows11-arm64',
    ramMb: v.ramMb ?? 4096,
    cpus: v.cpus ?? 4,
    diskPath: v.diskPath ?? '',
    diskSizeGb: v.diskSizeGb ?? 64,
    diskCreated: v.diskCreated ?? false,
    isoPath: v.isoPath ?? null,
    vhdxPath: v.vhdxPath ?? null,
    vhdxInterface: v.vhdxInterface ?? 'virtio',
    firmwarePath: v.firmwarePath ?? null,
    display: v.display ?? 'vnc',
    network: v.network ?? 'user',
    accel: v.accel ?? 'auto',
    diskInterface: v.diskInterface ?? 'usb',
    extraArgs: v.extraArgs ?? '',
    unattended: v.unattended ?? (v.os ?? 'windows11-arm64') === 'windows11-arm64',
    unattendUser: v.unattendUser ?? 'a64user',
    unattendPassword: v.unattendPassword ? v.unattendPassword : randomPassword(),
    installed: v.installed === true,
    createdAt: v.createdAt ?? new Date().toISOString()
  }
}

function dirOf(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return idx >= 0 ? path.slice(0, idx) : path
}

/** True when a file exists on disk. */
export function fileExists(path: string): boolean {
  return existsSync(path)
}
