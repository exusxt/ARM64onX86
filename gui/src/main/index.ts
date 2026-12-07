// Electron main-process entry point: app lifecycle, the frameless window and
// the IPC surface that drives QEMU detection, the VM library and VM processes.

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { createWriteStream, existsSync, mkdirSync, statSync, type WriteStream } from 'node:fs'
import { copyFile, readFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AppConfig, ComponentCheck, DownloadEvent, DownloadJobId, HostInfo, LogEntry, OpResult, RunningVm, SetupEvent, StartResult, UpdateStatus, VmConfig, VmRuntimeEvent, VncInput, WhpxResult } from '../shared/types'
import { Store, defaultVm, ensureCredentials } from './vms'
import {
  QemuManager,
  accelArg,
  effectiveAccel,
  createDisk,
  createVhdx,
  describeStartupExit,
  detectQemu,
  findMissingDlls,
  effectiveFirmware,
  gatherHostInfo,
  inspectBootArch,
  noteDetection,
  qemuSearchPaths,
  runQemuVersion,
  setDetectionLog,
  type QemuRun
} from './qemu'
import { DownloadManager, QEMU_WHPX_LISTING, installQemuSilent, qemuBuildFromName, type ResolveResult } from './downloads'
import { checkForUpdates, currentUpdateStatus, initUpdater, installUpdate } from './updater'
import { DEFAULT_IMAGE_INDEX, GUEST_TOOLS_PORT, buildUnattendedPackage, readIsoRootFiles } from './unattend'
import { MOUNT_SCRIPT, MOUNT_SCRIPT_FILENAME, writeMountScript, GuestFileServer, writeInstallGuestToolsScript, INSTALL_GUEST_TOOLS_FILENAME, type SaveScriptResult, type GuestToolsPrepareResult } from './tools'
import { VncBridge } from './vncBridge'
import { installFingerprint, isWhpxBuildFile, setWhpxEnabled, whpxBuildCheck, writeInstallMemo } from './whpx'

let mainWindow: BrowserWindow | null = null
let store: Store | null = null
let manager: QemuManager | null = null
let downloads: DownloadManager | null = null
const vncBridge = new VncBridge()
const guestFileServer = new GuestFileServer()

/** Human-readable size for error messages (e.g. "4.6 GB"). */
function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`
  return `${bytes} B`
}

/** Returns a start failure, persisting the reason to the log so it can be
 *  copied from the Console screen. */
/** Explains why a QEMU binary that exists on disk cannot start, including the
 *  Windows exit code that is the only clue when the loader kills it silently. */
function qemuCannotRunMessage(qemuPath: string, run: QemuRun): string {
  const code = run.code !== null ? ` (code ${run.code}, 0x${(run.code >>> 0).toString(16).toUpperCase()})` : ''
  const cause = describeStartupExit(run.code) ?? 'Reinstall QEMU from the Downloads screen.'
  const printed = run.output.trim() ? ` It printed: ${run.output.trim().slice(-300)}` : ''
  // 0xC0000135 is "a DLL is missing": name the ones Windows cannot resolve.
  const missing = run.code !== null && run.code >>> 0 === 0xc0000135 ? findMissingDlls(qemuPath) : []
  const missingText = missing.length > 0 ? ` Missing: ${missing.slice(0, 8).join(', ')}.` : ''
  return `QEMU is installed at ${qemuPath} but does not start on this PC${code}. ${cause}${missingText}${printed}`
}

function fail(message: string): StartResult {
  ensureLogStream()
  logStream?.write(`[${new Date().toISOString()}] error: ${message}\n`)
  return { ok: false, message }
}

/** Rolling QEMU log: userData\logs\qemu.log, replayed in the Console screen. */
function logFile(): string {
  return join(app.getPath('userData'), 'logs', 'qemu.log')
}

let logStream: WriteStream | null = null

function ensureLogStream(): void {
  if (logStream) return
  const dir = join(app.getPath('userData'), 'logs')
  mkdirSync(dir, { recursive: true })
  logStream = createWriteStream(logFile(), { flags: 'a' })
  logStream.on('error', () => {
    // Logging is best-effort; never let a full disk take the app down.
  })
}

// Detection failures are written to the same log the Console screen replays, so
// a machine where QEMU is not found says which paths were checked and why.
setDetectionLog((message) => {
  ensureLogStream()
  logStream?.write(`[${new Date().toISOString()}] info: ${message}\n`)
})

async function readLogHistory(): Promise<LogEntry[]> {
  if (!existsSync(logFile())) return []
  try {
    const content = await readFile(logFile(), 'utf-8')
    return content
      .trimEnd()
      .split('\n')
      .slice(-500)
      .map((line): LogEntry => {
        const m = line.match(/^\[(.*?)\] (info|warn|error): (.*)$/)
        return m ? { time: m[1], level: m[2] as LogEntry['level'], message: m[3] } : { time: null, level: 'info', message: line }
      })
  } catch {
    return []
  }
}


let setupRunning = false
/** VM the current one-click setup is installing, so its progress events can be
 *  reported once Setup restarts the guest. */
let setupVmId: string | null = null
let lastSetup: SetupEvent = { phase: 'idle', message: '', progress: null, vmId: null }

/** Publishes one step of the automatic setup flow to the renderer. */
function emitSetup(ev: SetupEvent): void {
  lastSetup = ev
  mainWindow?.webContents.send('setup:event', ev)
}

function setupFailed(message: string): StartResult {
  emitSetup({ phase: 'error', message, progress: null, vmId: null, error: true })
  return { ok: false, message }
}

/** The Windows 11 ARM64 ISO the app downloaded, if any: recorded path first,
 *  then the download job's destination, then a scan of the downloads folder. */
async function currentIsoPath(cfg: AppConfig): Promise<string | null> {
  const candidates = [cfg.win11IsoPath, downloads!.status('win11').destPath, await downloads!.downloadedWin11Iso()]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return null
}

/** Resolves and runs one download job, mirroring its progress into setup events. */
async function runDownloadJob(job: DownloadJobId, opts?: { forceInstall?: boolean }): Promise<OpResult> {
  const phase = job === 'qemu' ? 'qemu' : 'iso'
  const onEvent = (ev: DownloadEvent): void => {
    if (ev.id !== job) return
    const total = ev.totalBytes ?? 0
    emitSetup({
      phase,
      message: ev.message || 'Downloading…',
      progress: total > 0 ? Math.min(1, (ev.receivedBytes ?? 0) / total) : null,
      vmId: null
    })
  }
  downloads!.on('event', onEvent)
  try {
    const locale = app.getLocale().toLowerCase() || 'en-us'
    const resolved = await downloads!.resolve(job, locale)
    if (!resolved.ok) return resolved
    const dest = resolved.info?.destPath
    if (dest) {
      const current = store!.loadConfig()
      store!.saveConfig({
        ...current,
        win11IsoPath: job === 'win11' ? dest : current.win11IsoPath,
        downloadPaths: { ...current.downloadPaths, [job]: dest }
      })
    }
    const result = await downloads!.start(job, opts)
    if (job === 'qemu' && result.ok) recordQemuBuild()
    return result
  } finally {
    downloads!.off('event', onEvent)
  }
}

/** Remembers which official QEMU build this PC has, so the next update check
 *  can tell whether a newer installer has been published. */
function recordQemuBuild(): void {
  const info = downloads?.jobInfo('qemu')
  const build = info ? qemuBuildFromName(info.fileName) : null
  if (!build) return
  store!.saveConfig({ ...store!.loadConfig(), qemuBuild: build })
}

/**
 * The one-click setup flow: make sure QEMU and a Windows 11 ARM64 image exist,
 * create (or reuse) an ARM64 VM with a virtual disk, and boot it straight into
 * the unattended installer. Every step is reported through 'setup:event', and
 * each expensive step is skipped when it is already done, so the flow can be
 * restarted safely after a failure.
 */
async function runAutomaticSetup(options?: { whpxEnabled?: boolean }): Promise<StartResult> {
  if (setupRunning) return { ok: false, message: 'Automatic setup is already running.' }
  if (!store || !manager || !downloads) return { ok: false, message: 'The app is still starting up.' }
  setupRunning = true
  setupVmId = null
  try {
    let cfg = store.loadConfig()
    // The user chose whether to use WHPX right before setup started; remember it
    // so the setting survives a restart and later VMs agree with this one.
    if (typeof options?.whpxEnabled === 'boolean' && options.whpxEnabled !== cfg.whpxEnabled) {
      cfg = { ...cfg, whpxEnabled: options.whpxEnabled }
      store.saveConfig(cfg)
      mainWindow?.webContents.send('host:changed')
    }
    emitSetup({
      phase: 'checking',
      message: 'Checking QEMU, the Windows 11 image, the guest tools and the VM library…',
      progress: null,
      vmId: null
    })

    let det = await detectQemu(cfg.qemuPath)
    let toolsCheck: ComponentCheck | null = null
    if (det.qemuPath) {
      // Everything is installed already: check it is current before reusing it.
      const checks = await downloads.checkAll({
        installed: true,
        path: det.qemuPath,
        version: det.qemuVersion,
        build: cfg.qemuBuild
      })
      toolsCheck = checks.find((c) => c.id === 'guest-tools') ?? null
      const qemuCheck = checks.find((c) => c.id === 'qemu')
      if (qemuCheck?.state === 'outdated') {
        // Never replace a working QEMU in the middle of setup: the upgrade is
        // a separate ~200 MB download that needs a UAC approval, and aborting
        // setup when it fails used to block an install that could already run.
        // The Downloads screen offers that update explicitly instead.
        emitSetup({
          phase: 'checking',
          message: `QEMU ${det.qemuVersion ?? 'is installed'} works. A newer official build (${qemuCheck.latestVersion ?? 'new build'}) is available from Downloads; continuing with the installed one.`,
          progress: null,
          vmId: null
        })
      }
    }
    if (!det.qemuPath) {
      emitSetup({ phase: 'qemu', message: 'Downloading and installing QEMU for Windows…', progress: null, vmId: null })
      const res = await runDownloadJob('qemu')
      if (!res.ok) return setupFailed(res.message)
      cfg = store.loadConfig()
      det = await detectQemu(cfg.qemuPath)
      if (!det.qemuPath) {
        return setupFailed('QEMU did not finish installing (qemu-system-aarch64.exe was not found). Install it from the Downloads screen, then run setup again.')
      }
      mainWindow?.webContents.send('host:changed')
    }

    emitSetup({ phase: 'iso', message: 'Looking for the Windows 11 ARM64 image…', progress: null, vmId: null })
    let iso = await currentIsoPath(cfg)
    if (!iso) {
      emitSetup({ phase: 'iso', message: 'Downloading the Windows 11 ARM64 ISO (several GB, this takes a while)…', progress: null, vmId: null })
      const res = await runDownloadJob('win11')
      if (!res.ok) return setupFailed(res.message)
      cfg = store.loadConfig()
      iso = await currentIsoPath(cfg)
      if (!iso) return setupFailed('The ISO download finished, but no bootable Windows 11 ARM64 image was found. Download it again from the Downloads screen.')
    }
    const arch = await inspectBootArch(iso)
    if (arch === 'x64') {
      return setupFailed(`The image at ${iso} is the x64 build. An ARM64 Windows 11 image is required.`)
    }
    if (arch === 'unknown') {
      return setupFailed(`The image at ${iso} does not contain an ARM64 UEFI bootloader. It may be incomplete - re-download it from the Downloads screen.`)
    }

    emitSetup({ phase: 'vm', message: 'Preparing the virtual machine…', progress: null, vmId: null })
    let vm = store.listVms().find((v) => v.os === 'windows11-arm64' && v.diskCreated && existsSync(v.diskPath)) ?? null
    // 'auto' means "whatever the host allows", so the VM follows the toggle the
    // user just picked; an explicit per-VM choice is left alone.
    const accel: VmConfig['accel'] = cfg.whpxEnabled ? 'whpx' : 'tcg'
    if (!vm) {
      const fresh = ensureCredentials(defaultVm(cfg, 'Windows 11 ARM64', 'windows11-arm64'))
      vm = { ...fresh, isoPath: iso, display: 'vnc', unattended: true, accel }
      const disk = await createDisk(det.qemuImgPath, vm.diskPath, vm.diskSizeGb)
      if (!disk.ok) return setupFailed(disk.message)
      vm = { ...vm, diskCreated: true }
      store.saveVm(vm)
    } else {
      // Reuse the existing VM, but make sure it can boot the image, runs the
      // unattended install (answer file + guest tools) and is embedded.
      const patched: VmConfig = {
        ...vm,
        isoPath: vm.isoPath ?? iso,
        display: 'vnc',
        unattended: vm.os === 'windows11-arm64' ? true : vm.unattended,
        accel
      }
      if (
        patched.isoPath !== vm.isoPath ||
        patched.display !== vm.display ||
        patched.unattended !== vm.unattended ||
        patched.accel !== vm.accel
      ) {
        store.saveVm(patched)
      }
      vm = patched
    }

    if (vm.installed) {
      setupVmId = null
      emitSetup({ phase: 'starting', message: 'Windows is already installed — starting the VM…', progress: null, vmId: vm.id })
      const started = manager.isRunning(vm.id)
        ? ({ ok: true, message: 'The VM is already running.' } as StartResult)
        : await startVmById(vm.id)
      if (!started.ok) return setupFailed(started.message)
      emitSetup({
        phase: 'done',
        message: `Windows is starting. Sign in as ${vm.unattendUser} with the password shown in Virtual Machines.`,
        progress: null,
        vmId: vm.id
      })
      return { ok: true, message: 'Windows is starting.' }
    }

    // The unattended install runs the guest tools (virtio drivers + QEMU guest
    // agent) from the answer ISO at first logon, so the installer has to be on
    // disk before the VM is built and started.
    emitSetup({ phase: 'tools', message: 'Preparing the guest tools and drivers…', progress: null, vmId: null })
    let toolsNote = ''
    if (!downloads.downloadedGuestTools() || toolsCheck?.state === 'outdated') {
      emitSetup({
        phase: 'tools',
        message: 'Downloading the QEMU guest tools (virtio drivers + guest agent)…',
        progress: null,
        vmId: null
      })
      const res = await runDownloadJob('guest-tools')
      if (!res.ok) {
        toolsNote =
          ' The guest tools could not be downloaded, so Windows starts without them — install them later from the Downloads screen.'
      }
    }

    // A virtio disk is invisible to Setup without its driver ISO. Make sure it
    // is present (and inject its drivers into the answer file); if that fails,
    // fall back to the USB interface so the install can still complete.
    const needsVirtio = vm.diskInterface === 'virtio' || (vm.vhdxPath !== null && vm.vhdxInterface === 'virtio')
    if (needsVirtio && !downloads.downloadedVirtioIso()) {
      emitSetup({
        phase: 'tools',
        message: 'Downloading the virtio-win drivers ISO (needed for the virtio disk)…',
        progress: null,
        vmId: null
      })
      const res = await runDownloadJob('virtio')
      if (!res.ok) {
        store.updateVm(vm.id, { diskInterface: 'usb' })
        vm = { ...vm, diskInterface: 'usb' }
        toolsNote +=
          ' The virtio driver ISO could not be downloaded, so the VM uses the USB disk interface — install the drivers later from Downloads.'
      }
    }

    emitSetup({ phase: 'starting', message: 'Starting Windows Setup…', progress: null, vmId: vm.id })
    const started = manager.isRunning(vm.id)
      ? ({ ok: true, message: 'The VM is already running.' } as StartResult)
      : await startVmById(vm.id)
    if (!started.ok) return setupFailed(started.message)
    setupVmId = vm.id
    emitSetup({
      phase: 'starting',
      message: 'Windows Setup is running on its own — the VM Viewer shows it.',
      detail:
        'Keep the app open. After the first restart the VM boots from its disk, installs the drivers and guest tools, ' +
        'then reboots once into a ready desktop.' +
        toolsNote,
      progress: null,
      vmId: vm.id
    })
    return { ok: true, message: 'Windows Setup is running.' }
  } catch (e) {
    return setupFailed(e instanceof Error ? e.message : String(e))
  } finally {
    setupRunning = false
  }
}

/** Starts one stored VM: validates QEMU, the disk and the ISO, builds the
 *  unattended answer ISO for a first install, and launches QEMU. Shared by
 *  the IPC handler and the automatic setup flow. */
/** Image index cache: reading the ISO's directory takes a few reads, but the
 *  index only has to be settled once per image file. */
const IMAGE_INDEX_CACHE = new Map<string, number>()

/**
 * Which image of sources\install.wim Setup should apply.
 * The official multi-edition ARM64 media ships several editions (Windows 11
 * Pro is 6), single-edition media ship exactly one (index 1). Asking for a
 * missing index is one of the ways Setup aborts right after it starts with
 * "0x80070001 - 0x40030", so the single-edition case is detected here.
 */
async function resolveImageIndex(isoPath: string): Promise<number | null> {
  try {
    const stat = statSync(isoPath)
    const key = `${isoPath}:${stat.size}:${stat.mtimeMs}`
    const cached = IMAGE_INDEX_CACHE.get(key)
    if (cached !== undefined) return cached
    const files = readIsoRootFiles(isoPath)
    if (!files) return null
    const wim = files.get('install.wim')
    // Below 8 MiB an install.wim is a stub that redirects to a compressed
    // image; leave the default alone in that case.
    if (!wim || wim < 8 * 1024 * 1024) return null
    const index = DEFAULT_IMAGE_INDEX
    IMAGE_INDEX_CACHE.set(key, index)
    return index
  } catch {
    return null
  }
}

async function startVmById(id: string): Promise<StartResult> {
  const vm = store!.getVm(id)
  if (!vm) return { ok: false, message: 'VM not found.' }
  const cfg = store!.loadConfig()
  const det = await detectQemu(cfg.qemuPath)
  if (!det.qemuPath) {
    return { ok: false, message: 'qemu-system-aarch64.exe was not found. Install QEMU or set its path in Settings.' }
  }
  // QEMU aborts with "invalid accelerator whpx" when its build has no WHPX, but
  // the Windows APIs existing made the app offer it. Say what to change instead.
  if (effectiveAccel(vm, cfg.whpxEnabled) === 'whpx' && !(await whpxBuildCheck(det.qemuPath))) {
    return fail(
      'This QEMU build has no WHPX support, so hardware acceleration cannot be used. Edit the VM and set Acceleration to TCG, or install a QEMU build with WHPX.'
    )
  }
  // Detection can accept an install from its firmware alone when --version does
  // not answer. Such a binary cannot run a VM either, so say so here instead of
  // launching it and reporting "no output from QEMU".
  if (!det.qemuVersion) {
    const run = await runQemuVersion(det.qemuPath)
    if (!run.ok) return fail(qemuCannotRunMessage(det.qemuPath, run))
  }
  if (!vm.diskCreated || !existsSync(vm.diskPath)) {
    return { ok: false, message: 'This VM has no virtual disk yet. Create the disk before starting.' }
  }
  // VMs with automatic setup get their answer-file ISO built at boot; if the
  // guest-tools installer is still missing the ISO is built without it and
  // Windows still installs (tools can be added later from the Downloads screen).
  // A VM with no ISO of its own boots the Windows 11 ISO the app
  // downloaded (recorded path, or found by scanning the downloads folder).
  let isoPath = vm.isoPath && existsSync(vm.isoPath) ? vm.isoPath : null
  if (!isoPath && cfg.win11IsoPath && existsSync(cfg.win11IsoPath)) isoPath = cfg.win11IsoPath
  if (!isoPath) isoPath = await downloads!.downloadedWin11Iso()
  // Validate the boot ISO before handing it to QEMU: an x64 Windows image can
  // never boot on an ARM64 VM, and a damaged/mis-picked file is the usual
  // cause of a silent "No bootable device". Non-Windows OS presets are left
  // alone so any ARM64 image they ship can still be booted.
  if (vm.os === 'windows11-arm64' && isoPath && existsSync(isoPath)) {
    const arch = await inspectBootArch(isoPath)
    const label = `${isoPath} (${formatSize(statSync(isoPath).size)})`
    if (arch === 'x64') {
      return fail(`The attached ISO (${label}) is the x64 (Intel/AMD) Windows build, which cannot boot on an ARM64 VM. Get the ARM64 ISO from the Downloads screen.`)
    }
    if (arch === 'unknown') {
      return fail(`The attached ISO (${label}) is not a bootable Windows 11 ARM64 image: it contains no ARM64 UEFI bootloader (bootaa64.efi). It is probably an incomplete download. Re-download the Windows 11 ARM64 ISO from the Downloads screen and attach that file.`)
    }
    // Setup installs the edition in sources\install.wim by index. A single
    // edition image only has index 1, so asking for Pro (6) made Setup fail at
    // the start of the install ("0x80070001 - 0x40030"). Settle the index from
    // the image itself, once per ISO, before the answer file is written.
    const index = await resolveImageIndex(isoPath)
    if (index !== null && index !== vm.imageIndex) {
      store!.updateVm(vm.id, { imageIndex: index })
      noteDetection(`sources\\install.wim carries ${index} image(s): Setup applies index ${index}`)
    }
  }
  // Attach the virtio-win drivers ISO (if present) so Setup can install the
  // virtio storage/network drivers once Windows is applied.
  const driversIso = downloads!.downloadedVirtioIso()
  let unattendIso: string | null = null
  if (vm.unattended && isoPath) {
    try {
      // Serve the guest-tools installer on a fixed port for as long as this VM
      // may boot: the answer file's first-logon command fetches it from the
      // host when the answer ISO's drive is not readable from that phase.
      const guestTools = join(downloads!.downloadsDir(), 'virtio-win-guest-tools.exe')
      if (existsSync(guestTools) && !guestFileServer.running) {
        await guestFileServer.start(guestTools, GUEST_TOOLS_PORT).catch(() => {
          // The port is busy: the answer ISO still carries the installer.
        })
      }
      const built = buildUnattendedPackage(vm, downloads!.downloadsDir(), app.getPath('userData'))
      unattendIso = built.isoPath
      noteDetection(
        `unattended answer ISO: ${built.isoPath} (${statSync(built.isoPath).size} bytes, guest tools ${built.hasGuestTools ? 'included' : 'missing'})`
      )
    } catch (e) {
      // Never block the VM from booting because the ISO build failed.
      const message = e instanceof Error ? e.message : String(e)
      noteDetection(`unattended answer ISO could not be built: ${message}`)
      console.error('unattended ISO build failed:', e)
    }
  } else {
    noteDetection(
      `automatic setup is off for this VM (unattended=${vm.unattended}, ISO=${isoPath ? 'attached' : 'none'}), so no answer file is attached`
    )
  }
  return manager!.start(
    vm,
    det.qemuPath,
    effectiveFirmware(det, vm),
    store!.varsPath(vm),
    accelArg(vm, cfg.whpxEnabled),
    isoPath,
    unattendIso,
    driversIso
  )
}

/** Enables or disables the WHPX optional feature and refreshes the host tile. */
async function setWhpx(action: 'enable' | 'disable'): Promise<WhpxResult> {
  // A running VM must not be pulled out from under the user.
  const running = manager?.running() ?? []
  if (running.length > 0) {
    return {
      ok: false,
      message: 'Stop the running virtual machine(s) first: Windows restarts the hypervisor platform, which ends every VM.',
      rebootRequired: false
    }
  }
  const res = await setWhpxEnabled(action === 'enable')
  // The Dashboard must not keep showing the old state.
  mainWindow?.webContents.send('host:changed')
  return res
}

function registerIpc(): void {
  if (!store || !manager) return

  // App-level config.
  ipcMain.handle('app:getVersion', () => app.getVersion())
  ipcMain.handle('app:config', (): AppConfig => store!.loadConfig())
  ipcMain.handle('app:saveConfig', (_e, cfg: AppConfig): OpResult => {
    store!.saveConfig(cfg)
    return { ok: true, message: 'Settings saved.' }
  })

  // QEMU / host detection.
  ipcMain.handle('qemu:detect', async (): Promise<HostInfo> => {
    const cfg = store!.loadConfig()
    const info = await gatherHostInfo(cfg, downloads?.downloadsDir() ?? null)
    // The installed build answered for itself: remember when it cannot do WHPX,
    // and forget that once the binaries were replaced.
    const fp = info.qemuPath ? installFingerprint(dirname(info.qemuPath)) : null
    if (fp) {
      const stale = fp !== cfg.qemuWhpxUnsupported
      if (!info.whpx.qemuSupportsWhpx && stale) store!.saveConfig({ ...cfg, qemuWhpxUnsupported: fp })
      else if (info.whpx.qemuSupportsWhpx && cfg.qemuWhpxUnsupported) store!.saveConfig({ ...cfg, qemuWhpxUnsupported: null })
    }
    return info
  })

  // Windows hypervisor platform: the optional Windows feature behind
  // '-accel whpx'. Both directions need administrator rights and a restart.
  // Downloads (or takes) a WHPX-enabled QEMU and installs it.
  ipcMain.handle('whpx:qemuBuild', (_e, source: 'download' | 'file'): Promise<WhpxResult> => installWhpxBuild(source))
  ipcMain.handle('whpx:install', (): Promise<WhpxResult> => setWhpx('enable'))
  ipcMain.handle('whpx:uninstall', (): Promise<WhpxResult> => setWhpx('disable'))

  // VM library.
  ipcMain.handle('vms:list', (): VmConfig[] => store!.listVms())
  ipcMain.handle('vms:get', (_e, id: string): VmConfig | null => store!.getVm(id))
  ipcMain.handle('vms:save', (_e, vm: VmConfig): OpResult => store!.saveVm(ensureCredentials(vm)))
  // Marks a VM as installed (boot from disk) or not (boot the install ISO).
  ipcMain.handle('vms:setInstalled', (_e, id: string, installed: boolean): OpResult => {
    if (!store!.getVm(id)) return { ok: false, message: 'VM not found.' }
    store!.updateVm(id, { installed: installed === true })
    return {
      ok: true,
      message: installed === true ? 'This VM will boot from its virtual disk.' : 'This VM will boot from the install ISO again.'
    }
  })

  // Automatic (one-click) setup: QEMU + Windows ISO + VM + unattended boot.
  ipcMain.handle('setup:run', (_e, options?: { whpxEnabled?: boolean }): Promise<StartResult> =>
    runAutomaticSetup(options)
  )
  ipcMain.handle('setup:status', (): SetupEvent => lastSetup)

  // Creates the qcow2 disk (if missing) and then saves the VM definition.
  ipcMain.handle('vms:create', async (_e, vm: VmConfig): Promise<StartResult> => {
    const cfg = store!.loadConfig()
    const det = await detectQemu(cfg.qemuPath)
    const res = await createDisk(det.qemuImgPath, vm.diskPath, vm.diskSizeGb)
    if (!res.ok) return res
    const updated = ensureCredentials({ ...vm, diskCreated: true })
    store!.saveVm(updated)
    return { ok: true, message: `Created ${vm.name} with a ${vm.diskSizeGb} GB virtual disk.` }
  })

  // Creates the disk for an existing VM that does not have one yet.
  ipcMain.handle('vms:createDisk', async (_e, vm: VmConfig): Promise<StartResult> => {
    const cfg = store!.loadConfig()
    const det = await detectQemu(cfg.qemuPath)
    const res = await createDisk(det.qemuImgPath, vm.diskPath, vm.diskSizeGb)
    if (!res.ok) return res
    store!.saveVm({ ...vm, diskCreated: true })
    return res
  })

  // Deletes a VM definition and, optionally, its disk file.
  ipcMain.handle('vms:delete', async (_e, id: string, opts: { deleteDisk?: boolean }): Promise<OpResult> => {
    const vm = store!.getVm(id)
    if (vm && opts?.deleteDisk && vm.diskCreated && existsSync(vm.diskPath)) {
      try {
        const { rm } = await import('node:fs/promises')
        await rm(vm.diskPath, { force: true })
      } catch {
        // best-effort disk cleanup
      }
    }
    return store!.deleteVm(id)
  })

  // VM lifecycle.
  ipcMain.handle('vms:start', (_e, id: string): Promise<StartResult> => startVmById(id))
  ipcMain.handle('vms:stop', (_e, id: string): Promise<StartResult> => manager!.stop(id))
  ipcMain.handle('vms:running', (): RunningVm[] => manager!.running())

  // Embedded VM Viewer (VNC display mode).
  ipcMain.handle('vnc:open', (_e, id: string): { ok: boolean; message?: string } => {
    if (typeof id !== 'string' || !id) return { ok: false, message: 'Invalid VM id.' }
    const port = manager!.vncPortFor(id)
    if (port === null) {
      const vm = store!.getVm(id)
      const doingEmbedded = vm ? vm.display === 'vnc' : false
      return {
        ok: false,
        message: doingEmbedded ? 'This VM is not running.' : 'This VM does not use the embedded (VNC) display.'
      }
    }
    vncBridge.open(id, port)
    return { ok: true }
  })
  ipcMain.handle('vnc:close', (_e, id: string): void => {
    if (typeof id === 'string') vncBridge.close(id)
  })
  ipcMain.handle('vnc:input', (_e, input: VncInput): void => {
    vncBridge.input(input)
  })

  // Compares installed components with what upstream currently offers.
  ipcMain.handle('downloads:checkUpdates', async (): Promise<ComponentCheck[]> => {
    const cfg = store!.loadConfig()
    const det = await detectQemu(cfg.qemuPath)
    return downloads!.checkAll({
      installed: det.qemuPath !== null,
      path: det.qemuPath,
      version: det.qemuVersion,
      build: cfg.qemuBuild
    })
  })

  // In-app auto-updater.
  ipcMain.handle('update:status', (): UpdateStatus => currentUpdateStatus())
  ipcMain.handle('update:check', (): Promise<UpdateStatus> => checkForUpdates())
  ipcMain.handle('update:install', (): void => installUpdate())

  // Downloads / external links.
  ipcMain.handle('downloads:dir', (): string => downloads!.downloadsDir())
  ipcMain.handle('downloads:status', (): Record<DownloadJobId, DownloadEvent> => {
    return {
      qemu: downloads!.status('qemu'),
      win11: downloads!.status('win11'),
      virtio: downloads!.status('virtio'),
      'guest-tools': downloads!.status('guest-tools')
    }
  })
  ipcMain.handle('downloads:resolve', async (_e, id: DownloadJobId): Promise<ResolveResult> => {
    const locale = app.getLocale().toLowerCase() || 'en-us'
    const res = await downloads!.resolve(id, locale)
    if (res.ok && res.info?.destPath) {
      const cfg = store!.loadConfig()
      store!.saveConfig({
        ...cfg,
        win11IsoPath: id === 'win11' ? res.info.destPath : cfg.win11IsoPath,
        downloadPaths: { ...cfg.downloadPaths, [id]: res.info.destPath }
      })
    }
    return res
  })
  ipcMain.handle('downloads:start', async (_e, id: DownloadJobId, forceInstall?: boolean): Promise<StartResult> => {
    const res = await downloads!.start(id, { forceInstall: forceInstall === true })
    if (id === 'qemu') {
      if (res.ok) recordQemuBuild()
      // Installed or updated QEMU: the Dashboard's QEMU and firmware status
      // must not keep showing what was true before the install.
      mainWindow?.webContents.send('host:changed')
      if (res.ok) {
        // An install can complete while Windows still refuses to load the
        // binary (missing DLLs, antivirus). Say that now instead of reporting a
        // green status that fails the moment a VM starts.
        const det = await detectQemu(store!.loadConfig().qemuPath)
        if (det.qemuPath && !det.qemuVersion) {
          const run = await runQemuVersion(det.qemuPath)
          if (!run.ok) return { ok: false, message: qemuCannotRunMessage(det.qemuPath, run) }
        }
      }
    }
    return res
  })
  ipcMain.handle('downloads:cancel', (_e, id: DownloadJobId): void => downloads!.cancel(id))
  ipcMain.handle('downloads:openDir', async (): Promise<void> => {
    await mkdir(downloads!.downloadsDir(), { recursive: true })
    void shell.openPath(downloads!.downloadsDir())
  })
  ipcMain.handle('shell:openExternal', (_e, url: string): void => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) void shell.openExternal(url)
  })
  ipcMain.handle('shell:openFolder', async (_e, dir: string): Promise<void> => {
    if (typeof dir === 'string' && dir) {
      await mkdir(dir, { recursive: true })
      void shell.openPath(dir)
    }
  })

  // VHDX provisioning (host) + guest mount script.
  ipcMain.handle('vhdx:create', async (_e, path: string, sizeGb: number): Promise<StartResult> => {
    const cfg = store!.loadConfig()
    const det = await detectQemu(cfg.qemuPath)
    return createVhdx(det.qemuImgPath, path, Math.max(1, Math.round(sizeGb)))
  })
  ipcMain.handle('tools:mountScript', (): string => MOUNT_SCRIPT)
  ipcMain.handle('tools:saveMountScript', async (): Promise<SaveScriptResult> => {
    return writeMountScript(downloads!.downloadsDir())
  })
  ipcMain.handle('tools:mountScriptPath', (): string => MOUNT_SCRIPT_FILENAME)

  // QEMU guest tools: serve the downloaded installer to the guest and write
  // the one-shot install script with the host's URL baked in.
  ipcMain.handle('tools:prepareGuestToolsInstall', async (): Promise<GuestToolsPrepareResult> => {
    const exe = join(downloads!.downloadsDir(), 'virtio-win-guest-tools.exe')
    if (!existsSync(exe)) {
      return { ok: false, message: 'Download the QEMU guest tools installer first, then try again.' }
    }
    try {
      await guestFileServer.start(exe)
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
    const res = await writeInstallGuestToolsScript(downloads!.downloadsDir(), guestFileServer.hostUrl)
    if (!res.ok) return res
    return {
      ok: true,
      message: 'Ready. Run install-guest-tools.ps1 inside the guest as Administrator.',
      scriptPath: res.path,
      hostUrl: guestFileServer.hostUrl,
      localUrl: guestFileServer.url
    }
  })
  ipcMain.handle('tools:guestToolsScriptPath', (): string => INSTALL_GUEST_TOOLS_FILENAME)
  ipcMain.handle('tools:guestToolsServerUrl', (): string => guestFileServer.hostUrl)

  // Native dialogs.
  ipcMain.handle(
    'dialog:pickFile',
    async (_e, opts: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null> => {
      const options: Electron.OpenDialogOptions = {
        title: opts?.title ?? 'Choose a file',
        properties: ['openFile'],
        filters: opts?.filters
      }
      const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0]
    }
  )
  ipcMain.handle('dialog:pickFolder', async (_e, title?: string): Promise<string | null> => {
    const options: Electron.OpenDialogOptions = {
      title: title ?? 'Choose a folder',
      properties: ['openDirectory']
    }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })
  ipcMain.handle(
    'dialog:saveFile',
    async (_e, opts: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null> => {
      const options: Electron.SaveDialogOptions = {
        title: opts?.title ?? 'Save file',
        defaultPath: opts?.defaultPath,
        filters: opts?.filters
      }
      const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return null
      return result.filePath
    }
  )

  // QEMU log viewer.
  ipcMain.handle('app:logHistory', (): Promise<LogEntry[]> => readLogHistory())
  ipcMain.handle('app:exportLog', async (): Promise<OpResult> => {
    const file = logFile()
    if (!existsSync(file)) return { ok: false, message: 'No log written yet.' }
    const options: Electron.SaveDialogOptions = {
      title: 'Export QEMU log',
      defaultPath: `arm64onx86-${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
      filters: [{ name: 'Log files', extensions: ['log', 'txt'] }]
    }
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { ok: false, message: 'Export cancelled.' }
    await copyFile(file, result.filePath)
    return { ok: true, message: result.filePath }
  })
  ipcMain.handle('app:openLogsFolder', async (): Promise<void> => {
    const dir = join(app.getPath('userData'), 'logs')
    await mkdir(dir, { recursive: true })
    void shell.openPath(dir)
  })

  // Frameless-window controls.
  ipcMain.handle('win:minimize', () => mainWindow?.minimize())
  ipcMain.handle('win:toggleMaximize', () => {
    if (!mainWindow) return false
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    else mainWindow.maximize()
    return mainWindow.isMaximized()
  })
  ipcMain.handle('win:isMaximized', () => mainWindow?.isMaximized() ?? false)
  ipcMain.handle('win:close', () => mainWindow?.close())
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 940,
    minHeight: 620,
    title: 'ARM64onX86',
    backgroundColor: '#0b1020',
    frame: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  vncBridge.attachWindow(mainWindow)
  mainWindow.on('maximize', () => mainWindow?.webContents.send('win:maximized', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('win:maximized', false))
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  store = new Store(app.getPath('userData'))
  manager = new QemuManager()
  downloads = new DownloadManager(app.getPath('userData'), async () => {
    const det = await detectQemu(store!.loadConfig().qemuPath)
    return det.qemuPath !== null
  })
  void (async () => {
    const cfg = store!.loadConfig()
    const det = await detectQemu(cfg.qemuPath)
    await downloads!.primeExisting(cfg.downloadPaths, det.qemuPath !== null)
  })()
  downloads.on('event', (ev: DownloadEvent) => {
    mainWindow?.webContents.send('downloads:event', ev)
  })
  manager.on('runtime', (ev: VmRuntimeEvent) => {
    mainWindow?.webContents.send('qemu:event', ev)
    if (ev.type === 'stopped' || ev.type === 'error') vncBridge.close(ev.vmId)
    // Windows Setup restarted after applying the image: remember that this VM
    // must boot from its disk from now on, instead of the install ISO.
    if (ev.type === 'installed') {
      store!.updateVm(ev.vmId, { installed: true })
      if (setupVmId === ev.vmId) {
        // Setup now applies the image to the disk and reboots: that is the long
        // remaining part. The flow finishes below, when the guest answers.
        emitSetup({
          phase: 'installing',
          message: 'Windows Setup is installing Windows — this takes a while. The VM Viewer shows the progress.',
          detail: 'After the restart the drivers and QEMU guest tools install themselves, then Windows boots once more into the desktop.',
          progress: null,
          vmId: ev.vmId
        })
      }
    }
    if (ev.type === 'guestAgent' && setupVmId === ev.vmId) {
      // The guest agent answering inside Windows proves the unattended
      // first-logon install really ran: the user has nothing left to do.
      setupVmId = null
      emitSetup({
        phase: 'done',
        message: 'Windows is ready: the drivers and QEMU guest tools are installed, and the desktop is signed in.',
        progress: null,
        vmId: ev.vmId
      })
    }
    if (ev.type === 'log') {
      ensureLogStream()
      logStream?.write(`[${ev.timestamp ?? new Date().toISOString()}] ${ev.level ?? 'info'}: ${ev.message}\n`)
    }
  })
  registerIpc()
  createWindow()
  initUpdater((s) => mainWindow?.webContents.send('update:event', s))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  vncBridge.disposeAll()
  manager?.stopAll()
  guestFileServer.stop()
  logStream?.end()
})
/** Asks the user for a QEMU installer (.exe). */
async function pickInstallerFile(): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title: 'Choose the WHPX-enabled QEMU installer',
    properties: ['openFile'],
    filters: [{ name: 'QEMU installer', extensions: ['exe'] }]
  }
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
}

/** Where the detection looks for QEMU, in order. */
function findInstalledQemu(): string | null {
  for (const p of qemuSearchPaths(null)) {
    if (existsSync(p)) return p
  }
  return null
}
/** Records 'this installed QEMU has no WHPX support' so the tile keeps its advice. */
export function rememberWhpxUnsupported(): void {
  if (!store || !downloads) return
  const cfg = store.loadConfig()
  const qemuPath = cfg.qemuPath ?? findInstalledQemu()
  const fp = qemuPath ? installFingerprint(dirname(qemuPath)) : null
  if (fp && fp !== cfg.qemuWhpxUnsupported) store.saveConfig({ ...cfg, qemuWhpxUnsupported: fp })
}

/** Forgets the 'no WHPX support' verdict, e.g. after a build was installed. */
function forgetWhpxUnsupported(): void {
  if (!store) return
  const cfg = store.loadConfig()
  if (cfg.qemuWhpxUnsupported) store.saveConfig({ ...cfg, qemuWhpxUnsupported: null })
}

/**
 * Runs a WHPX-enabled QEMU installer: either the one the user picked, or a fresh
 * download from qemu.weilnetz.de, whose daily builds are built with WHPX even
 * though the plain 'qemu-w64-setup' packages are not.
 */
async function installWhpxBuild(source: 'file' | 'download'): Promise<WhpxResult> {
  if (!store || !downloads) return { ok: false, message: 'The app is still starting up.', rebootRequired: false }
  const running = manager?.running() ?? []
  if (running.length > 0) {
    return {
      ok: false,
      message: 'Stop the running virtual machine(s) first: replacing QEMU while a VM runs ends it.',
      rebootRequired: false
    }
  }
  let installer: string | null = null
  if (source === 'file') {
    const picked = await pickInstallerFile()
    if (!picked) return { ok: false, message: 'No installer selected.', rebootRequired: false }
    if (!isWhpxBuildFile(picked)) {
      return {
        ok: false,
        message:
          'That installer does not carry a WHPX-enabled QEMU. Download the WHPX build from qemu.weilnetz.de/w64/ (the daily builds), then pick that file.',
        rebootRequired: false
      }
    }
    installer = picked
  } else {
    // The daily listing is what carries WHPX builds.
    downloads.setQemuInstaller(QEMU_WHPX_LISTING)
    emitSetup({ phase: 'qemu', message: 'Downloading a WHPX-enabled QEMU build…', progress: null, vmId: null })
    const res = await runDownloadJob('qemu', { forceInstall: true })
    if (!res.ok) {
      downloads.setQemuInstaller(null)
      return { ok: false, message: res.message, rebootRequired: false }
    }
    installer = downloads.jobInfo('qemu')?.destPath ?? null
  }
  if (!installer) return { ok: false, message: 'The installer could not be located.', rebootRequired: false }
  const install = await installQemuSilent(installer)
  if (!install.ok) return { ok: false, message: install.message, rebootRequired: false }
  forgetWhpxUnsupported()
  // Remember the verdict for the new binaries, so the tile reports the build.
  const cfg = store.loadConfig()
  const built = isWhpxBuildFile(installer)
  const fresh = await detectQemu(null)
  if (fresh.qemuPath) writeInstallMemo(dirname(fresh.qemuPath), installFingerprint(dirname(fresh.qemuPath)), built)
  store.saveConfig({ ...cfg, whpxBuild: installer, qemuPath: null, qemuWhpxUnsupported: null })
  mainWindow?.webContents.send('host:changed')
  return {
    ok: true,
    message: 'QEMU with WHPX support installed. Turn WHPX on in Settings to use it.',
    rebootRequired: false
  }
}
