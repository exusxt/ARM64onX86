/**
 * QEMU detection and VM process management. Detects the qemu-system-aarch64
 * binary on PATH or in common install folders, reports host capabilities, and
 * owns the child processes for every running VM.
 */
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, copyFileSync, statSync, openSync, readSync, closeSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { cpus, totalmem } from 'node:os'
import net from 'node:net'
import type { AppConfig, HostInfo, RunningVm, StartResult, VmConfig, VmRuntimeEvent } from '../shared/types'
import { ACCEL_ARG, EDK2_FIRMWARE, GPU_XRES, GPU_YRES, QEMU_BINARY, QEMU_IMG } from './qemuConsts'

export interface QemuDetection {
  qemuPath: string | null
  qemuImgPath: string | null
  qemuVersion: string | null
  firmwarePath: string | null
}

/** True when a path is an existing, non-empty file. */
function isNonEmptyFile(path: string): boolean {
  try {
    return statSync(path).size > 0
  } catch {
    return false
  }
}

/** Common places the official QEMU for Windows installer puts its binaries. */
function candidateQemuDirs(): string[] {
  const env = process.env as Record<string, string | undefined>
  const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files'
  const programW6432 = env['ProgramW6432'] ?? programFiles
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = env['LOCALAPPDATA'] ?? ''
  const userProfile = env['USERPROFILE'] ?? ''
  const list = [
    join(programFiles, 'qemu'),
    join(programW6432, 'qemu'),
    join(programFilesX86, 'qemu'),
    'C:\\qemu',
    join(localAppData, 'qemu'),
    join(localAppData, 'Programs', 'qemu'),
    join(userProfile, 'qemu')
  ]
  return list
}

/** Paths to probe, in priority order, for qemu-system-aarch64.exe.
 *  Standard install folders come before PATH: a QEMU copy on PATH (MSYS2, an
 *  old winget package) often has no ARM64 firmware next to it, and it must not
 *  hide the complete install that can actually boot Windows. */
export function qemuSearchPaths(custom: string | null): string[] {
  const out: string[] = []
  if (custom && custom.trim()) out.push(custom.trim())
  for (const dir of candidateQemuDirs()) out.push(dir)
  for (const dir of (process.env['PATH'] ?? '').split(';')) {
    if (dir.trim()) out.push(dir.trim())
  }
  // De-duplicate (Windows paths are case-insensitive) while keeping order.
  const seen = new Set<string>()
  return out.filter((p) => {
    const key = p.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Resolves the full path to a tool inside a QEMU install directory. */
function toolPath(dir: string, tool: string): string | null {
  const candidate = join(dir, tool)
  if (isNonEmptyFile(candidate)) return candidate
  // Try the bare file name for anything already reachable via PATH entries.
  return isNonEmptyFile(dir) && basename(dir).toLowerCase() === tool.toLowerCase() ? dir : null
}

/** Resolves a search entry to the QEMU binary it points at, if any. */
function candidateBinary(entry: string): string | null {
  if (entry.toLowerCase().endsWith('.exe')) {
    return basename(entry).toLowerCase() === QEMU_BINARY.toLowerCase() && isNonEmptyFile(entry) ? entry : null
  }
  return toolPath(entry, QEMU_BINARY)
}

/** Runs a command and returns its stdout. Returns null on any failure, unless
 *  `anyExit` is set: some of QEMU's help probes ("-vnc help") print what is
 *  wanted and still exit with status 1. */
async function runForOutput(exe: string, args: string[], timeoutMs = 4000, anyExit = false): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn(exe, args, { windowsHide: true })
      let out = ''
      let done = false
      const finish = (code: number | null): void => {
        if (done) return
        done = true
        resolve(code === 0 || (anyExit && out.trim().length > 0) ? out : null)
      }
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString()
      })
      child.stderr.on('data', (d: Buffer) => {
        out += d.toString()
      })
      child.on('error', () => finish(1))
      child.on('close', (code) => finish(code))
      setTimeout(() => finish(1), timeoutMs)
    } catch {
      resolve(null)
    }
  })
}

/** Asks a QEMU binary for its version. The first launch of a freshly written
 *  executable can be slow while the antivirus scans it, so a timeout is
 *  retried once instead of being reported as "QEMU is not installed". */
async function probeVersion(exe: string): Promise<string | null> {
  for (const timeoutMs of [6000, 15000]) {
    const out = await runForOutput(exe, ['--version'], timeoutMs)
    const line = (out ?? '').split('\n')[0].trim()
    if (line) return line
  }
  return null
}

/** True when the binary actually starts and prints its version. A complete
 *  install can be accepted from its firmware alone, so this is checked before a
 *  VM is handed to a binary that never answered at detection time. It keeps the
 *  Windows exit code, which is the only clue when the loader kills the process
 *  before it can print anything. */
export interface QemuRun {
  ok: boolean
  /** Exit code when the process ran and failed; null when it could not launch. */
  code: number | null
  output: string
}

export async function runQemuVersion(qemuPath: string): Promise<QemuRun> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (code: number | null): void => {
      if (done) return
      done = true
      resolve({ ok: code === 0 && out.trim().length > 0, code, output: out })
    }
    try {
      const child = spawn(qemuPath, ['--version'], { windowsHide: true })
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString()
      })
      child.stderr.on('data', (d: Buffer) => {
        out += d.toString()
      })
      child.on('error', () => finish(null))
      child.on('close', (code) => finish(code))
      setTimeout(() => {
        try {
          child.kill()
        } catch {
          // already gone
        }
        finish(null)
      }, 15_000)
    } catch {
      resolve({ ok: false, code: null, output: '' })
    }
  })
}

/** Finds the ARM64 UEFI firmware for a QEMU binary, looking in the binary's
 *  folder, its share/pc-bios folders and every standard QEMU install. */
function findFirmware(qemuPath: string): string | null {
  const dir = dirname(qemuPath)
  const roots = [dir, join(dir, '..'), ...candidateQemuDirs()]
  const relatives = [
    EDK2_FIRMWARE,
    join('share', EDK2_FIRMWARE),
    join('share', 'qemu', EDK2_FIRMWARE),
    join('pc-bios', EDK2_FIRMWARE)
  ]
  for (const root of roots) {
    for (const rel of relatives) {
      const fw = join(root, rel)
      if (isNonEmptyFile(fw)) return fw
    }
  }
  return null
}

/** Sink for detection diagnostics. index.ts points it at the app's log file,
 *  so a machine where detection fails can report why from the Console screen. */
let detectionNote: (message: string) => void = () => {}

export function setDetectionLog(fn: (message: string) => void): void {
  detectionNote = fn
}

/** Writes one line to the same log the Console screen replays. */
export function noteDetection(message: string): void {
  detectionNote(message)
}

/** Detects the QEMU binary, qemu-img and the aarch64 UEFI firmware. */
export async function detectQemu(customPath: string | null): Promise<QemuDetection> {
  const seen = new Set<string>()
  // A working binary without firmware is kept only as a last resort, so a
  // complete install further down the list can still win.
  let fallback: QemuDetection | null = null
  const entries = qemuSearchPaths(customPath)
  for (const entry of entries) {
    const qemuPath = candidateBinary(entry)
    if (!qemuPath) continue
    const key = qemuPath.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const versionLine = await probeVersion(qemuPath)
    const firmwarePath = findFirmware(qemuPath)
    // A binary that exists but cannot answer '--version' is normally a partial
    // install. A standard install that ships the ARM64 firmware is complete
    // even when that first launch timed out (the antivirus scanning a freshly
    // written executable can exceed the probe timeout), so keep it instead of
    // telling the user QEMU is missing.
    if (!versionLine && !firmwarePath) {
      detectionNote(`${qemuPath} was ignored: it did not answer --version and no ARM64 firmware was found next to it.`)
      continue
    }
    if (!versionLine) {
      detectionNote(`${qemuPath} did not answer --version, but its ARM64 firmware is present, so it is used.`)
    }

    const detection: QemuDetection = {
      qemuPath,
      qemuImgPath: toolPath(dirname(qemuPath), QEMU_IMG),
      qemuVersion: versionLine,
      firmwarePath
    }
    if (detection.firmwarePath) return detection
    if (!fallback) fallback = detection
  }
  if (!fallback) {
    detectionNote(`No QEMU install was found. Searched: ${entries.slice(0, 12).join(' | ')}`)
  }
  return fallback ?? { qemuPath: null, qemuImgPath: null, qemuVersion: null, firmwarePath: null }
}

/** Gathers host capability info shown on the Dashboard. */
export async function gatherHostInfo(config: AppConfig): Promise<HostInfo> {
  const d = await detectQemu(config.qemuPath)
  const cpuModel = cpus()[0]?.model ?? null
  const totalRamMb = Math.round(totalmem() / (1024 * 1024))
  return {
    qemuInstalled: d.qemuPath !== null,
    qemuPath: d.qemuPath,
    qemuVersion: d.qemuVersion,
    firmwarePath: d.firmwarePath,
    cpuName: cpuModel,
    cpuCount: cpus().length,
    totalRamMb
  }
}

/** The resolver path to the firmware given a detection result. */
export function effectiveFirmware(detection: QemuDetection, vm: VmConfig): string | null {
  if (vm.firmwarePath) return vm.firmwarePath
  return detection.firmwarePath
}

/** Escapes a path for use inside a QEMU option value: commas separate
 *  options, so a literal comma must be doubled. Quotes must NOT be added —
 *  QEMU on Windows treats them as part of the value. */
function q(path: string): string {
  return path.replace(/,/g, ',,')
}

/** Generates the QEMU argv for a VM. Extra args are taken line by line.
 *  `unattendIsoPath` is the answer-file ISO attached as a second CD for
 *  VMs that install Windows by themselves. `isoPath` overrides the VM's
 *  own ISO (used to boot the ISO the app downloaded). */
export function buildQemuArgs(
  vm: VmConfig,
  firmwarePath: string | null,
  varsPath: string,
  unattendIsoPath?: string | null,
  isoPath?: string | null,
  driversIsoPath?: string | null
): string[] {
  const effectiveIso = isoPath ?? vm.isoPath
  const args: string[] = [
    '-machine', 'virt',
    // pauth-impdef=on is required to boot Windows 11 ARM64 under TCG: without it
    // the guest dead-loops inside the Windows Boot Manager (cdboot.efi). This
    // matches the documented working recipe (virtio-win / Linaro; "qemu arm64 on
    // x86"). highmem=on is deliberately omitted to match that recipe.
    '-cpu', 'max,pauth-impdef=on',
    '-smp', String(vm.cpus),
    '-m', String(vm.ramMb)
  ]
  args.push('-accel', ACCEL_ARG)
  // A VM that still needs Windows installed boots the ISO first (order=dc).
  // Once Setup has rebooted - or the user marked the VM installed - the disk
  // wins (order=c), so an attached ISO can no longer restart Setup forever.
  args.push('-boot', vm.installed ? 'order=c' : 'order=dc')

  if (firmwarePath) {
    args.push('-drive', `if=pflash,format=raw,readonly=on,file=${q(firmwarePath)}`)
    args.push('-drive', `if=pflash,format=raw,file=${q(varsPath)}`)
  }

  if (vm.display !== 'none') {
    // Exactly one display adapter, because the embedded console always shows
    // display 0 - a second, driverless adapter could be the black one.
    //
    // ramfb (a simple framebuffer in guest RAM) is the adapter the documented
    // Windows-on-ARM64 QEMU recipe relies on: Windows Setup draws on it with
    // no driver at all, at whatever mode the UEFI firmware picked (1024x768).
    if (vm.gpu === 'virtio-gpu') {
      // virtio-gpu-pci with an EDID is the sharp option: it announces a
      // 1920x1080 panel, so once the virtio GPU driver from virtio-win is
      // installed Windows switches to that mode and QEMU can hand the console
      // a full 32bpp surface. Until the driver is there the guest paints
      // nothing on it, so Setup itself stays on ramfb (the default).
      args.push('-device', `virtio-gpu-pci,xres=${GPU_XRES},yres=${GPU_YRES},edid=on`)
    } else {
      args.push('-device', 'ramfb')
    }
    // For the embedded 'vnc' mode the -display value is appended later by
    // QemuManager.start (it allocates the VNC port), so skip it here.
    if (vm.display !== 'vnc') {
      args.push('-display', vm.display)
    }
  } else {
    args.push('-display', 'none')
  }

  // p2/p3 widen the xHCI root ports: a VM can carry the system disk, three
  // CDs, a keyboard and a tablet, which overflows the four default USB2 ports.
  args.push('-device', 'qemu-xhci,p2=8,p3=8')
  args.push('-device', 'usb-kbd')
  args.push('-device', 'usb-tablet')

  if (vm.diskCreated && existsSync(vm.diskPath)) {
    args.push('-drive', `file=${q(vm.diskPath)},if=none,id=hd0,format=qcow2`)
    args.push('-device', vm.diskInterface === 'usb' ? 'usb-storage,drive=hd0' : 'virtio-blk-pci,drive=hd0')
  }

  // CD-ROM wiring. With MetaData-only InstallFrom (no explicit Path) Setup
  // locates install.wim by walking the optical drives and converting each
  // drive's ARC path to an NT path
  // ("UnattendSearchSetupSourceDrive: Unable to convert ARC path
  // [MULTI(0)DISK(0)CDROM(0)] to NT path"). That conversion fails for a CD on
  // a PCI controller: the 'virt' machine has no SATA of its own, so an
  // ich9-ahci CD, or an answer ISO exposed as a "cdrom" scsi device, shows up
  // as exactly [MULTI(0)DISK(0)CDROM(0)] and WinPE cannot map it. Setup then
  // never finds the image and leaves the target disk untouched. Every CD
  // therefore stays on usb-storage — the
  // wiring the documented Windows-ARM64 QEMU recipes use — so WinPE enumerates
  // it as an ordinary removable drive with a real drive letter.
  // The answer file must be the FIRST optical drive Setup enumerates: Windows
  // only looks at the drive that holds the installation media for
  // autounattend.xml, so an answer-ISO drive after the Windows ISO is never
  // read (Setup then stops with "no device driver were found" errors such as
  // 0x80070001 - 0x40030). Order is also the USB enumeration order.
  const cdroms: Array<{ path: string; id: string }> = []
  if (unattendIsoPath && existsSync(unattendIsoPath)) cdroms.push({ path: unattendIsoPath, id: 'ud0' })
  if (effectiveIso && existsSync(effectiveIso)) cdroms.push({ path: effectiveIso, id: 'cd0' })
  // virtio-win drivers ISO, attached as a further CD so Windows Setup can load
  // the virtio-blk / virtio-net drivers during installation (the documented
  // recipe always supplies this for the installer). Setup only browses it for
  // drivers, so a removable USB copy is enough.
  if (driversIsoPath && existsSync(driversIsoPath)) cdroms.push({ path: driversIsoPath, id: 'vd0' })

  for (const cd of cdroms) {
    args.push('-drive', `file=${q(cd.path)},if=none,id=${cd.id},readonly=on,media=cdrom`)
    args.push('-device', `usb-storage,drive=${cd.id}`)
  }

  // Optional data-exchange VHDX attached as a second disk.
  if (vm.vhdxPath && existsSync(vm.vhdxPath)) {
    args.push('-drive', `file=${q(vm.vhdxPath)},if=none,id=hd1,format=vhdx`)
    args.push('-device', vm.vhdxInterface === 'usb' ? 'usb-storage,drive=hd1' : 'virtio-blk-pci,drive=hd1')
  }

  if (vm.network === 'user') {
    args.push('-nic', 'user,model=virtio-net-pci')
  }

  for (const line of vm.extraArgs.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    args.push(trimmed)
  }

  return args
}

/** The varstore image QEMU ships for the ARM firmwares. */
function findVarsTemplate(firmwarePath: string): string | null {
  const dir = dirname(firmwarePath)
  for (const name of ['edk2-arm-vars.fd', 'edk2-aarch64-vars.fd']) {
    const p = join(dir, name)
    if (isNonEmptyFile(p)) return p
  }
  return null
}

/** Creates a VM's writable pflash image. It must be a variable store, not a
 *  copy of the firmware code: the second pflash drive is where EDK2 keeps
 *  NVRAM (boot entries, boot order), and handing it firmware code corrupts it. */
export function ensureVarsFile(firmwarePath: string, varsPath: string): void {
  if (existsSync(varsPath)) return
  const dir = dirname(varsPath)
  mkdirSync(dir, { recursive: true })
  const template = findVarsTemplate(firmwarePath)
  if (template) {
    copyFileSync(template, varsPath)
    return
  }
  // No varstore template in this install: a zero-filled store of the same size
  // is what EDK2 formats into a fresh variable store on first boot.
  let size = 64 * 1024 * 1024
  try {
    size = statSync(firmwarePath).size || size
  } catch {
    // keep the default pflash size
  }
  writeFileSync(varsPath, Buffer.alloc(size))
}

/** Creates a qcow2 disk with qemu-img if the tool is available. */
export async function createDisk(qemuImgPath: string | null, diskPath: string, sizeGb: number): Promise<StartResult> {
  if (!qemuImgPath || !existsSync(qemuImgPath)) {
    return { ok: false, message: 'qemu-img.exe was not found. Install QEMU or set its path in Settings.' }
  }
  if (existsSync(diskPath)) return { ok: true, message: 'Disk already exists.' }
  mkdirSync(dirname(diskPath), { recursive: true })
  const ok = await runForOutput(qemuImgPath, ['create', '-f', 'qcow2', diskPath, `${sizeGb}G`])
  if (ok === null) return { ok: false, message: `qemu-img failed to create ${basename(diskPath)}.` }
  return { ok: true, message: `Created ${sizeGb} GB virtual disk.` }
}

/**
 * Creates a VHDX image for data exchange between the host and the Windows
 * guest. VHDX was chosen because Windows mounts it natively on both sides:
 * the guest via the mount script, the host by double-clicking the file.
 */
export async function createVhdx(qemuImgPath: string | null, path: string, sizeGb: number): Promise<StartResult> {
  if (!qemuImgPath || !existsSync(qemuImgPath)) {
    return { ok: false, message: 'qemu-img.exe was not found. Install QEMU or set its path in Settings.' }
  }
  if (existsSync(path)) return { ok: false, message: 'That VHDX file already exists.' }
  mkdirSync(dirname(path), { recursive: true })
  const ok = await runForOutput(qemuImgPath, ['create', '-f', 'vhdx', path, `${sizeGb}G`])
  if (ok === null) return { ok: false, message: `qemu-img failed to create ${basename(path)}.` }
  return { ok: true, message: `Created ${sizeGb} GB VHDX image.` }
}

const BOOT_ARCH_CACHE = new Map<string, 'arm64' | 'x64' | 'unknown'>()

/** Builds a regex that matches an EFI filename inside an ISO's directory
 *  records, tolerating the encodings real images use: plain ASCII (ISO9660 /
 *  Rock Ridge, e.g. "BOOTAA64.EFI") and UTF-16LE with a NUL byte between
 *  characters (UDF 2.50+ directory identifiers as written by Microsoft's
 *  oscdimg — "B\0O\0O\0T\0A\0A\06\04\0.\0E\0F\0I"). Optional NULs on both
 *  sides of every character also cover UTF-16BE and padded identifiers. */
function efiNameRe(name: string): RegExp {
  const src = [...name]
    .map((c) => `\\x00?${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\x00?`)
    .join('')
  return new RegExp(src, 'i')
}

/**
 * Peeks inside an ISO and reports which UEFI boot loader it ships. Windows
 * images carry efi\boot\bootaa64.efi (ARM64) or bootx64.efi (x64); matching
 * those filenames in the directory records is a reliable fingerprint. The whole
 * file is scanned (UDF Windows ISOs put their EFI records mid-image), and
 * results are cached per file so repeat boots don't re-read gigabytes.
 */
export async function inspectBootArch(isoPath: string): Promise<'arm64' | 'x64' | 'unknown'> {
  try {
    const stat = statSync(isoPath)
    const key = `${isoPath}:${stat.size}:${stat.mtimeMs}`
    const cached = BOOT_ARCH_CACHE.get(key)
    if (cached) return cached

    // Windows (UDF) ISOs store EFI directory records and boot files in the
    // middle of the image, not at the edges, so a head/tail-only scan misses
    // them. The ISO is scanned in full (results are cached per file, so this
    // only runs once per ISO on the first boot).
    const chunkBytes = 4 * 1024 * 1024
    const spans: Array<[number, number]> = [[0, stat.size]]

    const arm64Re = efiNameRe('bootaa64.efi')
    const x64Re = efiNameRe('bootx64.efi')
    let arm64 = false
    let x64 = false
    for (const [start, end] of spans) {
      const fd = openSync(isoPath, 'r')
      try {
        let leftover = Buffer.alloc(0)
        let position = start
        while (position < end && !(arm64 && x64)) {
          const len = Math.min(chunkBytes, end - position)
          const buf = Buffer.alloc(len)
          readSync(fd, buf, 0, len, position)
          const acc = Buffer.concat([leftover, buf])
          const text = acc.toString('latin1')
          if (!arm64 && arm64Re.test(text)) arm64 = true
          if (!x64 && x64Re.test(text)) x64 = true
          leftover = acc.subarray(Math.max(0, acc.length - 32))
          position += len
        }
      } finally {
        closeSync(fd)
      }
      if (arm64 && x64) break
    }

    const result: 'arm64' | 'x64' | 'unknown' = arm64 ? 'arm64' : x64 ? 'x64' : 'unknown'
    BOOT_ARCH_CACHE.set(key, result)
    return result
  } catch {
    return 'unknown'
  }
}

/** DLL names a PE image imports. Null when the file is not a usable PE image. */
function peImportNames(file: string): string[] | null {
  try {
    const b = readFileSync(file)
    if (b.length < 0x40 || b.readUInt16LE(0) !== 0x5a4d) return null
    const pe = b.readUInt32LE(0x3c)
    if (pe + 24 > b.length || b.readUInt32LE(pe) !== 0x00004550) return null
    const numSections = b.readUInt16LE(pe + 6)
    const optSize = b.readUInt16LE(pe + 20)
    const opt = pe + 24
    const dirOff = opt + (b.readUInt16LE(opt) === 0x20b ? 112 : 96)
    const importRva = b.readUInt32LE(dirOff + 8)
    if (!importRva) return []
    const sections: Array<{ va: number; rawSize: number; rawPtr: number }> = []
    const secStart = opt + optSize
    for (let i = 0; i < numSections; i++) {
      const s = secStart + i * 40
      if (s + 40 > b.length) break
      sections.push({ va: b.readUInt32LE(s + 12), rawSize: b.readUInt32LE(s + 16), rawPtr: b.readUInt32LE(s + 20) })
    }
    const toOffset = (rva: number): number => {
      for (const s of sections) {
        if (rva >= s.va && rva < s.va + Math.max(s.rawSize, 1)) return s.rawPtr + (rva - s.va)
      }
      return -1
    }
    const readName = (rva: number): string => {
      const start = toOffset(rva)
      if (start < 0) return ''
      let end = start
      while (end < b.length && b[end] !== 0) end++
      return b.toString('latin1', start, end)
    }
    const descriptor = toOffset(importRva)
    if (descriptor < 0) return []
    const names: string[] = []
    for (let d = descriptor; d + 20 <= b.length; d += 20) {
      const nameRva = b.readUInt32LE(d + 12)
      const firstThunk = b.readUInt32LE(d + 16)
      if (!nameRva && !firstThunk) break
      const name = readName(nameRva)
      if (name) names.push(name)
    }
    return names
  } catch {
    return null
  }
}

/** DLLs QEMU needs that Windows cannot find: not next to the exe and not in
 *  System32. Windows API sets (api-ms-win-*, ext-ms-*) are supplied by the OS
 *  itself and skipped. Used to turn a bare 0xC0000135 into a file name. */
export function findMissingDlls(exePath: string): string[] {
  const dir = dirname(exePath)
  const system32 = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32')
  const local = new Map<string, string>()
  try {
    for (const name of readdirSync(dir)) local.set(name.toLowerCase(), join(dir, name))
  } catch {
    // A folder that cannot be listed simply yields no candidates.
  }
  const missing = new Set<string>()
  const visited = new Set<string>()
  const queue = [exePath]
  while (queue.length > 0) {
    const file = queue.pop() as string
    const key = file.toLowerCase()
    if (visited.has(key)) continue
    visited.add(key)
    for (const name of peImportNames(file) ?? []) {
      if (/^(api|ext)-ms-win-/i.test(name)) continue
      const match = local.get(name.toLowerCase())
      if (match) {
        queue.push(match)
        continue
      }
      if (!existsSync(join(system32, name))) missing.add(name)
    }
  }
  return [...missing].sort()
}

/** Explains the Windows NTSTATUS codes a QEMU child reports when it dies
 *  before printing anything, which otherwise looks like a silent failure. */
export function describeStartupExit(raw: number | null): string | null {
  if (raw === null) return null
  switch (raw >>> 0) {
    case 0x1:
    case 0xff:
      // QEMU usage errors exit 1: usually an option this build does not know.
      return 'QEMU rejected its command line (see the message above). The option in the app that produced it has to be dropped, or QEMU updated.'
    case 0xc0000135:
      return 'Windows could not find QEMU\'s DLLs, so it never started. Reinstall QEMU from the Downloads screen, or check that antivirus did not remove files from its folder.'
    case 0xc0000142:
      return 'QEMU could not initialise its DLLs. Reinstall QEMU from the Downloads screen.'
    case 0xc000001d:
      return 'QEMU hit an instruction this CPU does not support, so it was stopped by Windows.'
    case 0xc0000005:
      return 'QEMU crashed with an access violation before it could report anything.'
    default:
      return null
  }
}

interface VmProcess {
  proc: ChildProcessWithoutNullStreams
  vm: VmConfig
  startedAt: string
  stderrTail: string
  /** VNC port the embedded VM Viewer connects to (display mode 'vnc'). */
  vncPort: number | null
  /** Install-time QMP watcher (only for a first Windows boot). */
  qmpWatch: InstallWatch | null
}

/** Where the answer file's first-logon installer keeps its log. */
const GUEST_SETUP_LOG = 'C:\\ProgramData\\ARM64onX86\\setup.log'
/** Windows Setup's own log, used when the image was never applied. */
const WINDOWS_SETUP_LOG = 'C:\\Windows\\Panther\\setupact.log'

/** Handle the install watcher hands back: stops the polling and can read a
 *  file out of the guest through the QEMU guest agent. */
export interface InstallWatch {
  stop: () => void
  fetchFile: (guestPath: string, timeoutMs: number) => Promise<Buffer | null>
}

/** Picks a free TCP port for QEMU's QMP monitor socket. */
function freeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

/**
 * Builds the `-display` value for the embedded console: QEMU runs headless and
 * serves the framebuffer over loopback VNC. `-display vnc=host:display` takes a
 * *display number* and binds 5900+display, so the real port is converted back.
 *
 * The option list is filtered against what the binary itself reports through
 * `-vnc help`: QEMU 11 removed 'lossless', and an unknown parameter makes QEMU
 * reject the entire -display value and exit, so a newer QEMU must not make the
 * app unable to start any VM at all.
 */
export function vncDisplayArg(port: number, preferred: string[], supported: string[] | null = null): string {
  const allowed = supported ? new Set(supported.map((s) => s.replace(/=.*$/, ''))) : null
  const opts = allowed ? preferred.filter((o) => allowed.has(o.replace(/=.*$/, ''))) : preferred
  return [`vnc=127.0.0.1:${port - 5900}`, ...opts].join(',')
}

/**
 * Reads the VNC option names the binary accepts (`-vnc help`), or null when it
 * cannot be asked. Runs in well under a second and never opens a window.
 */
const vncOptionCache = new Map<string, string[] | null>()

/** Cached form of probeVncOptions(): the binary is asked once per session. */
async function supportedVncOptions(qemuPath: string): Promise<string[] | null> {
  if (!vncOptionCache.has(qemuPath)) vncOptionCache.set(qemuPath, await probeVncOptions(qemuPath))
  return vncOptionCache.get(qemuPath) ?? null
}

export async function probeVncOptions(qemuPath: string): Promise<string[] | null> {
  const out = await runForOutput(qemuPath, ['-vnc', 'help'], 4000, true)
  if (!out) return null
  const lines = out.split('\n')
  const names = lines
    .map((l) => l.trim())
    .map((l) => /^([a-z0-9-]+)=/.exec(l)?.[1] ?? null)
    .filter((n): n is string => n !== null)
  return names.length > 0 ? names : null
}
/**
 * Picks a free loopback port in the conventional VNC range (5901..N) and
 * returns the actual TCP port. QEMU's `-display vnc=host:display` only accepts
 * a *display number* and binds 5900+display, so we reserve a real port first
 * and tell QEMU to use `port - 5900` as its display number.
 */
async function freeVncPort(): Promise<number> {
  const MAX_PORTS = 500 // keep the probe bounded (5901..6400)
  for (let i = 1; i <= MAX_PORTS; i++) {
    const port = 5900 + i
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer()
      srv.once('error', () => resolve(false))
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
    })
    if (free) return port
  }
  throw new Error('No free VNC port available in the 5901..6400 range.')
}

/**
 * Drives the automatic Windows install over a VM's QMP socket:
 *
 *  - presses Space during the first minutes so the install ISO's "Press any
 *    key to boot from CD" prompt is never missed;
 *  - on the first QEMU RESET (Setup restarting after applying the image) it
 *    switches the machine's boot order to the hard disk and reports it, which
 *    makes the install continue from the disk instead of re-booting the ISO;
 *  - stops pressing keys from that moment, so later reboots and the OOBE
 *    screens are never disturbed;
 *  - after the install, asks the QEMU guest agent (installed on the answer ISO)
 *    whether it is up: that is the proof the unattended guest-tools install
 *    really ran, because the user is meant to get a Windows that needs
 *    nothing else.
 *
 * QEMU's QMP socket often is not listening in the first seconds under TCG, so
 * the connection is retried. Every failure is swallowed: a busy port must never
 * prevent the VM from running, and the agent may simply be absent.
 */
function watchInstallBoot(port: number, onReboot: () => void, onAgentReady?: () => void): InstallWatch {
  const pressWindowMs = 90_000
  const pressDeadline = Date.now() + pressWindowMs
  const everyMs = 2000
  /** Do not ping the guest agent for the first while after the reboot:
   *  Windows is still applying the image and has no agent yet. */
  const agentFirstPingAt = Date.now() + 3 * 60 * 1000
  let agentReady = false
  let sock: net.Socket | null = null
  let stopped = false
  let greeting = false
  let sentCap = false
  let sawReboot = false
  let attempts = 0
  let acc = ''
  let retryTimer: NodeJS.Timeout | null = null
  /** Replies waiting for a QMP result, keyed by the id we sent. */
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  const send = (obj: unknown): void => {
    if (sock && !sock.destroyed) sock.write(JSON.stringify(obj) + '\n')
  }

  /** Asks the guest agent for a file (base64 chunked) — the proof the agent
   *  runs inside Windows and the way to read its install log. */
  const fetchFile = (guestPath: string, timeoutMs: number): Promise<Buffer | null> =>
    new Promise((resolve) => {
      if (!sock || sock.destroyed || !agentReady) {
        resolve(null)
        return
      }
      const id = 'a64-fetch'
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve(null)
      }, timeoutMs)
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          const r = v as { count?: number; buf?: string } | undefined
          if (!r || typeof r.buf !== 'string') resolve(null)
          else resolve(Buffer.from(r.buf, 'base64').subarray(0, typeof r.count === 'number' ? r.count : undefined))
        },
        reject: () => {
          clearTimeout(timer)
          resolve(null)
        }
      })
      send({ execute: 'guest-file-open', arguments: { path: guestPath, mode: 'r' }, id })
      send({ execute: 'guest-file-read', arguments: { handle: -1, count: 262144 }, id })
    })

  const handleEvent = (event: string): void => {
    if (event !== 'RESET' || sawReboot) return
    sawReboot = true
    // Setup has restarted: boot the disk from now on.
    send({ execute: 'human-monitor-command', arguments: { 'command-line': 'boot_set c' } })
    onReboot()
  }

  const connect = (): void => {
    if (stopped || sock) return
    const s = net.connect({ port, host: '127.0.0.1' })
    sock = s
    greeting = false
    sentCap = false
    acc = ''
    s.setNoDelay(true)
    s.on('data', (d: Buffer) => {
      acc += d.toString()
      // QMP speaks one JSON document per line.
      let idx = acc.indexOf('\n')
      while (idx >= 0) {
        const line = acc.slice(0, idx).trim()
        acc = acc.slice(idx + 1)
        idx = acc.indexOf('\n')
        if (!line.startsWith('{')) continue
        if (!greeting) greeting = true
        try {
          const msg = JSON.parse(line) as { event?: string; id?: string; return?: unknown; error?: unknown }
          if (msg.event) handleEvent(msg.event)
          if (msg.id && pending.has(msg.id)) {
            const waiter = pending.get(msg.id)!
            pending.delete(msg.id)
            if (msg.error) waiter.reject(new Error('QMP error'))
            else waiter.resolve(msg.return)
          }
          if (msg.id === 'a64-guest-ping' && msg.error === undefined && msg.return) {
            agentReady = true
            onAgentReady?.()
          }
        } catch {
          // Ignore anything that is not a whole JSON document.
        }
      }
    })
    s.on('error', () => {
      if (sock === s) sock = null
    })
    s.on('close', () => {
      if (sock === s) sock = null
      if (!stopped && !sawReboot && attempts < 60) {
        attempts++
        retryTimer = setTimeout(() => {
          retryTimer = null
          connect()
        }, 2000)
      }
    })
  }

  const tick = (): void => {
    if (stopped) return
    if (!sock || sock.destroyed) {
      connect()
      return
    }
    if (!greeting) return
    if (!sentCap) {
      send({ execute: 'qmp_capabilities' })
      sentCap = true
    }
    if (!sawReboot && Date.now() < pressDeadline) {
      send({ execute: 'human-monitor-command', arguments: { 'command-line': 'sendkey spc' } })
      return
    }
    if (sawReboot && onAgentReady && !agentReady && Date.now() > agentFirstPingAt) {
      // QMP answers in order, so an error here means the guest has no agent;
      // a success (also carried in the same line) means the agent is up.
      send({ execute: 'guest-ping', id: 'a64-guest-ping' })
    }
  }

  connect()
  const iv = setInterval(tick, everyMs)
  return {
    fetchFile,
    stop: () => {
      stopped = true
      clearInterval(iv)
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      for (const w of pending.values()) w.reject(new Error('watcher stopped'))
      pending.clear()
      if (sock) {
        sock.end()
        sock = null
      }
    }
  }
}

/**
 * Owns all running QEMU processes and streams their output back through an
 * EventEmitter ('runtime' events carry a VmRuntimeEvent payload).
 */
export class QemuManager extends EventEmitter {
  private processes = new Map<string, VmProcess>()
  private stopRequested = new Set<string>()

  /**
   * Once Windows is up with the guest agent running, read the installer's own
   * log and - if Setup still has not applied the image - Setup's logs, so a
   * failed unattended install names its cause in the app instead of needing a
   * manual trip into Windows.
   */
  private async collectSetupDiagnostics(vm: VmConfig): Promise<void> {
    const watch = this.processes.get(vm.id)?.qmpWatch
    if (!watch) return
    try {
      const guestLog = await watch.fetchFile(GUEST_SETUP_LOG, 60_000)
      if (guestLog && guestLog.length > 0) {
        this.emitLog(vm, `guest setup log:\n${guestLog.toString('utf8')}`, 'info')
      } else {
        this.emitLog(vm, `${GUEST_SETUP_LOG} is missing or empty: the first-logon installer did not run\n`, 'warn')
      }
      if (vm.installed) return
      // The image was never applied: Setup logged why. Only the tail is read
      // (guest-file-read returns at most a chunk) and only the error lines.
      const setupLog = await watch.fetchFile(WINDOWS_SETUP_LOG, 120_000)
      if (!setupLog || setupLog.length === 0) {
        this.emitLog(vm, `${WINDOWS_SETUP_LOG} is missing\n`, 'warn')
        return
      }
      const interesting = setupLog
        .toString('utf8')
        .split(/\r?\n/)
        .filter((l) => /error|fail|unattend|abort/i.test(l))
        .slice(-40)
        .join('\n')
      this.emitLog(vm, `Windows Setup log excerpt:\n${interesting}`, 'warn')
    } catch {
      // Diagnostics must never disturb a running VM.
    }
  }

  async start(vm: VmConfig, qemuPath: string, firmwarePath: string | null, varsPath: string, isoPath?: string | null, unattendIsoPath?: string | null, driversIsoPath?: string | null): Promise<StartResult> {
    if (this.processes.has(vm.id)) {
      return { ok: false, message: 'This VM is already running.' }
    }
    if (!existsSync(qemuPath)) {
      return { ok: false, message: 'qemu-system-aarch64.exe was not found. Install QEMU or set its path in Settings.' }
    }
    if (!firmwarePath) {
      return { ok: false, message: 'The ARM64 UEFI firmware (edk2-aarch64-code.fd) was not found next to QEMU. Reinstall QEMU with its default components.' }
    }
    ensureVarsFile(firmwarePath, varsPath)

    const args = buildQemuArgs(vm, firmwarePath, varsPath, unattendIsoPath, isoPath, driversIsoPath)
    let qmpPort: number | null = null
    if (vm.os === 'windows11-arm64' && !vm.installed) {
      // QMP socket so the install can be driven: press the boot prompt key and
      // switch the machine to disk-boot once Setup restarts. Installed VMs
      // never need it.
      try {
        qmpPort = await freeTcpPort()
        args.push('-qmp', `tcp:127.0.0.1:${qmpPort},server,nowait`)
      } catch {
        qmpPort = null
      }
    }

    // Embedded (VM Viewer) display: run QEMU headless and expose its console
    // over a loopback VNC server. buildQemuArgs leaves the -display entry the
    // user chose; override it here so 'vnc' never opens a host window. QEMU
    // binds 5900+display, so pass the display number, not the raw port.
    //
    // 'lossless' (never send lossy encodings) and 'non-adaptive' (send the
    // guest's damage map, not a heuristic diff) are the two VNC options that
    // keep dirty rectangles small, which is where most of the speed comes from:
    // a text-mode repaint then travels as a few thin regions instead of a
    // mostly-unchanged full frame. Whatever is passed has to be accepted by the
    // running binary - QEMU 11 dropped 'lossless' and rejects the whole
    // -display value, which used to abort every start.
    const VNC_OPTS = ['non-adaptive=on']
    let vncPort: number | null = null
    if (vm.display === 'vnc') {
      try {
        vncPort = await freeVncPort()
        args.push('-display', vncDisplayArg(vncPort, VNC_OPTS, await supportedVncOptions(qemuPath)))
      } catch {
        vncPort = null
      }
    }

    let proc: ChildProcessWithoutNullStreams
    try {
      noteDetection(`QEMU command: ${args.join(' ')}`)
      proc = spawn(qemuPath, args, { windowsHide: false })
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
    const startedAt = new Date().toISOString()
    const entry: VmProcess = { proc, vm, startedAt, stderrTail: '', vncPort, qmpWatch: null }
    this.processes.set(vm.id, entry)

    if (qmpPort !== null) {
      try {
        entry.qmpWatch = watchInstallBoot(
          qmpPort,
          () => {
            entry.vm = { ...entry.vm, installed: true }
            this.emit('runtime', {
              type: 'installed',
              vmId: vm.id,
              message: 'Windows Setup restarted - this VM now boots from its virtual disk.',
              timestamp: new Date().toISOString()
            } satisfies VmRuntimeEvent)
          },
          () => {
            this.emit('runtime', {
              type: 'guestAgent',
              vmId: vm.id,
              message: 'Guest tools are up: the QEMU guest agent answered inside Windows.',
              timestamp: new Date().toISOString()
            } satisfies VmRuntimeEvent)
            // Read the installer's own logs back out of Windows once it settles.
            setTimeout(() => void this.collectSetupDiagnostics(vm), 15_000)
          }
        )
      } catch {
        // never block the VM on the install watcher
      }
    }

    proc.stdout.on('data', (d: Buffer) => this.emitLog(vm, d.toString(), 'info'))
    proc.stderr.on('data', (d: Buffer) => {
      entry.stderrTail = (entry.stderrTail + d.toString()).slice(-2000)
      this.emitLog(vm, d.toString(), 'info')
    })
    proc.on('error', (err) => {
      this.emit('runtime', {
        type: 'error',
        vmId: vm.id,
        level: 'error',
        message: `QEMU could not start: ${err.message}`,
        timestamp: new Date().toISOString()
      } satisfies VmRuntimeEvent)
    })
    proc.on('close', (code) => {
      entry.qmpWatch?.stop()
      this.processes.delete(vm.id)
      const wasStopped = this.stopRequested.delete(vm.id)
      const timestamp = new Date().toISOString()
      const elapsedMs = Date.now() - Date.parse(startedAt)
      if (!wasStopped && elapsedMs < 8000) {
        const tail = entry.stderrTail.trim()
        const raw = code ?? 0
        const hex = `0x${(raw >>> 0).toString(16).toUpperCase()}`
        const cause = describeStartupExit(raw)
        const why = tail ? `:\n${tail.slice(-1200)}` : ' QEMU produced no output before exiting.'
        this.emit('runtime', {
          type: 'error',
          vmId: vm.id,
          level: 'error',
          message: `QEMU stopped during startup (code ${raw}, ${hex}).${cause ? ` ${cause}` : ''}${why}`,
          timestamp
        } satisfies VmRuntimeEvent)
      } else {
        this.emit('runtime', {
          type: 'stopped',
          vmId: vm.id,
          message: `QEMU exited with code ${code ?? 0}.`,
          timestamp
        } satisfies VmRuntimeEvent)
      }
    })

    this.emit('runtime', {
      type: 'started',
      vmId: vm.id,
      message: `Started QEMU (pid ${proc.pid}).`,
      timestamp: startedAt
    } satisfies VmRuntimeEvent)

    return { ok: true, message: 'QEMU started.', pid: proc.pid }
  }

  private emitLog(vm: VmConfig, chunk: string, level: 'info' | 'warn' | 'error'): void {
    const lines = chunk.split(/\r?\n/).filter((l) => l.trim().length > 0)
    if (lines.length === 0) return
    for (const line of lines) {
      this.emit('runtime', {
        type: 'log',
        vmId: vm.id,
        level,
        message: line,
        timestamp: new Date().toISOString()
      } satisfies VmRuntimeEvent)
    }
  }

  async stop(id: string): Promise<StartResult> {
    const entry = this.processes.get(id)
    if (!entry) return { ok: false, message: 'That VM is not running.' }
    return new Promise((resolve) => {
      const proc = entry.proc
      this.stopRequested.add(id)
      const done = (msg: string): void => {
        this.processes.delete(id)
        this.emit('runtime', {
          type: 'stopped',
          vmId: id,
          message: msg,
          timestamp: new Date().toISOString()
        } satisfies VmRuntimeEvent)
        resolve({ ok: true, message: msg })
      }
      if (process.platform === 'win32' && proc.pid) {
        const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
        killer.on('error', () => {
          try {
            proc.kill()
          } catch {
            // already gone
          }
        })
        killer.on('close', () => done('QEMU terminated.'))
      } else {
        proc.once('close', () => done('QEMU terminated.'))
        try {
          proc.kill()
        } catch {
          // already gone
        }
      }
    })
  }

  stopAll(): void {
    for (const id of [...this.processes.keys()]) {
      void this.stop(id)
    }
  }

  running(): RunningVm[] {
    return [...this.processes.values()].map((entry) => ({
      id: entry.vm.id,
      name: entry.vm.name,
      pid: entry.proc.pid ?? 0,
      startedAt: entry.startedAt,
      vncPort: entry.vncPort
    }))
  }

  isRunning(id: string): boolean {
    return this.processes.has(id)
  }

  /** Returns the VNC port a running VM listens on for embedded viewing, if any. */
  vncPortFor(id: string): number | null {
    return this.processes.get(id)?.vncPort ?? null
  }
}



