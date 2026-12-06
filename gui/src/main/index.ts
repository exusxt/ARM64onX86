// Electron main-process entry point: app lifecycle, the frameless window and
// the IPC surface that drives QEMU detection, the VM library and VM processes.

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { createWriteStream, existsSync, mkdirSync, statSync, type WriteStream } from 'node:fs'
import { copyFile, readFile, mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { AppConfig, DownloadEvent, DownloadJobId, HostInfo, LogEntry, OpResult, RunningVm, SetupEvent, StartResult, VmConfig, VmRuntimeEvent, VncInput } from '../shared/types'
import { Store, defaultVm, ensureCredentials } from './vms'
import { QemuManager, accelArg, createDisk, createVhdx, detectQemu, effectiveFirmware, gatherHostInfo, inspectBootArch } from './qemu'
import { DownloadManager, GUEST_TOOLS_EXE, type ResolveResult } from './downloads'
import { buildUnattendedPackage } from './unattend'
import { MOUNT_SCRIPT, MOUNT_SCRIPT_FILENAME, writeMountScript, GuestFileServer, writeInstallGuestToolsScript, INSTALL_GUEST_TOOLS_FILENAME, type SaveScriptResult, type GuestToolsPrepareResult } from './tools'
import { VncBridge } from './vncBridge'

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

/** Rough human-readable duration for download ETAs (e.g. "9 min"). */
function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'a moment'
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/** Returns a start failure, persisting the reason to the log so it can be
 *  copied from the Console screen. */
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

/** Resolves and runs one download job, mirroring its progress into setup events so
 *  the automatic setup shows readable text (bytes, speed, ETA), not just a bar. */
async function runDownloadJob(job: DownloadJobId): Promise<OpResult> {
  const phase = job === 'qemu' ? 'qemu' : 'iso'
  const title = job === 'qemu' ? 'QEMU for Windows' : 'Windows 11 ARM64 ISO'
  let lastBytes = 0
  let lastAt = Date.now()
  const onEvent = (ev: DownloadEvent): void => {
    if (ev.id !== job) return
    const total = ev.totalBytes ?? 0
    const received = ev.receivedBytes ?? 0
    let message = ev.message || `Working on ${title}…`
    let detail: string | undefined
    if (ev.phase === 'downloading' && total > 0) {
      const now = Date.now()
      const elapsed = (now - lastAt) / 1000
      const speed = elapsed >= 0.75 ? (received - lastBytes) / elapsed : null
      if (speed !== null && speed > 0) {
        lastBytes = received
        lastAt = now
      }
      message = `Downloading ${title}`
      const parts = [`${formatSize(received)} of ${formatSize(total)}`, `${Math.min(100, Math.floor((received / total) * 100))}%`]
      if (speed !== null && speed > 0) {
        parts.push(`${formatSize(speed)}/s`, `${formatEta((total - received) / speed)} left`)
      }
      if (ev.destPath) parts.push(ev.destPath)
      detail = parts.join(' · ')
    } else if (ev.phase === 'installing') {
      message = `Installing ${title}…`
      detail = 'Windows asks for administrator rights; the installer runs silently.'
    } else if (ev.message) {
      detail = ev.destPath ? `${ev.message} → ${ev.destPath}` : ev.message
    }
    emitSetup({ phase, message, detail, progress: total > 0 ? Math.min(1, received / total) : null, vmId: null })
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
    return await downloads!.start(job)
  } finally {
    downloads!.off('event', onEvent)
  }
}

/** Downloads a job only when its file is missing or out of date (the driver ISO and
 *  guest tools are also fetched when a fresh copy is published). */
async function ensureDownload(job: DownloadJobId, locale: string): Promise<StartResult> {
  const title = job === 'virtio' ? 'the virtio-win drivers' : job === 'guest-tools' ? 'the QEMU guest tools' : job === 'win11' ? 'the Windows 11 ARM64 image' : 'QEMU'
  emitSetup({ phase: 'tools', message: 'Checking ' + title + '…', progress: null, vmId: null })
  const res = await downloads!.ensureCurrent(job, locale)
  if (!res.ok) return { ok: false, message: res.message }
  if (res.changed) {
    const current = store!.loadConfig()
    const probe = await downloads!.probe(job, locale)
    if (probe.localPath) {
      store!.saveConfig({ ...current, downloadPaths: { ...current.downloadPaths, [job]: probe.localPath } })
    }
  }
  emitSetup({ phase: 'tools', message: title + ' is ready', detail: res.message, progress: null, vmId: null })
  return { ok: true, message: res.message }
}
/**
 * The one-click setup flow: make sure QEMU and a Windows 11 ARM64 image exist,
 * create (or reuse) an ARM64 VM with a virtual disk, and boot it straight into
 * the unattended installer. Every step is reported through 'setup:event', and
 * each expensive step is skipped when it is already done, so the flow can be
 * restarted safely after a failure.
 */
async function runAutomaticSetup(): Promise<StartResult> {
  if (setupRunning) return { ok: false, message: 'Automatic setup is already running.' }
  if (!store || !manager || !downloads) return { ok: false, message: 'The app is still starting up.' }
  setupRunning = true
  try {
    let cfg = store.loadConfig()
    emitSetup({
      phase: 'checking',
      message: 'Checking QEMU, the Windows 11 image and the VM library…',
      detail: 'Anything already downloaded or created is reused, so this step is quick on a second run.',
      progress: null,
      vmId: null
    })

    const locale = app.getLocale().toLowerCase() || 'en-us'

    // 1. QEMU: compare the installed build with the one QEMU publishes today.
    let det = await detectQemu(cfg.qemuPath)
    const qemuProbe = await downloads.probe('qemu', locale)
    emitSetup({
      phase: 'checking',
      message: qemuProbe.status === 'outdated' ? 'A newer QEMU is available — updating it' : 'Checking QEMU for Windows…',
      detail: qemuProbe.message,
      progress: null,
      vmId: null
    })
    if (qemuProbe.status !== 'current' || !det.qemuPath) {
      emitSetup({ phase: 'qemu', message: 'Downloading and installing QEMU for Windows…', progress: null, vmId: null })
      const res = qemuProbe.status === 'outdated' ? await ensureDownload('qemu', locale) : await runDownloadJob('qemu')
      if (!res.ok) return setupFailed(res.message)
      cfg = store.loadConfig()
      det = await detectQemu(cfg.qemuPath)
      if (!det.qemuPath) {
        return setupFailed('QEMU did not finish installing (qemu-system-aarch64.exe was not found). Install it from the Downloads screen, then run setup again.')
      }
      mainWindow?.webContents.send('host:changed')
    }

    // 2. Windows image: a file that is smaller than the offered one is a
    // partial or superseded download and cannot install Windows unattended.
    emitSetup({ phase: 'iso', message: 'Looking for the Windows 11 ARM64 image…', progress: null, vmId: null })
    let iso = await currentIsoPath(cfg)
    if (iso) {
      const isoProbe = await downloads.probe('win11', locale)
      if (isoProbe.status === 'outdated') {
        emitSetup({
          phase: 'iso',
          message: 'The Windows 11 image on disk is out of date — downloading it again',
          detail: isoProbe.message,
          progress: null,
          vmId: null
        })
        const res = await ensureDownload('win11', locale)
        if (!res.ok) return setupFailed(res.message)
        cfg = store.loadConfig()
        iso = await currentIsoPath(cfg)
      }
    }
    if (!iso) {
      emitSetup({ phase: 'iso', message: 'Downloading the Windows 11 ARM64 ISO (several GB, this takes a while)…', progress: null, vmId: null })
      const res = await runDownloadJob('win11')
      if (!res.ok) return setupFailed(res.message)
      cfg = store.loadConfig()
      iso = await currentIsoPath(cfg)
      if (!iso) return setupFailed('The ISO download finished, but no bootable Windows 11 ARM64 image was found. Download it again from the Downloads screen.')
    }
    emitSetup({
      phase: 'iso',
      message: 'Found the Windows 11 ARM64 image',
      detail: `${basename(iso)} · ${formatSize(statSync(iso).size)} · ${iso}`,
      progress: null,
      vmId: null
    })
    const arch = await inspectBootArch(iso)
    if (arch === 'x64') {
      return setupFailed(`The image at ${iso} is the x64 build. An ARM64 Windows 11 image is required.`)
    }
    if (arch === 'unknown') {
      return setupFailed(`The image at ${iso} does not contain an ARM64 UEFI bootloader. It may be incomplete - re-download it from the Downloads screen.`)
    }

    // 3. Drivers and guest tools: the unattended install needs both on the
    // answer ISO so Windows comes up with its virtio drivers and the QEMU
    // guest agent already installed - nothing left for the user to do.
    emitSetup({ phase: 'tools', message: 'Checking the virtio drivers and QEMU guest tools…', progress: null, vmId: null })
    const drivers = await ensureDownload('virtio', locale)
    if (!drivers.ok) return setupFailed(drivers.message)
    const toolsJob = await ensureDownload('guest-tools', locale)
    if (!toolsJob.ok) return setupFailed(toolsJob.message)
    const guestToolsReady = existsSync(join(downloads.downloadsDir(), GUEST_TOOLS_EXE))
    emitSetup({
      phase: 'tools',
      message: guestToolsReady ? 'Drivers and guest tools are ready for the first logon' : 'Drivers are ready, the guest tools will be added later',
      detail: guestToolsReady
        ? GUEST_TOOLS_EXE + ' is installed silently as SYSTEM right after Windows finishes Setup.'
        : 'The guest tools installer could not be downloaded; the VM still installs and the tools can be added from the Downloads screen.',
      progress: null,
      vmId: null
    })

    emitSetup({ phase: 'vm', message: 'Preparing the virtual machine…', progress: null, vmId: null })
    let vm = store.listVms().find((v) => v.os === 'windows11-arm64' && v.diskCreated && existsSync(v.diskPath)) ?? null
    let createdVm = false
    if (!vm) {
      createdVm = true
      const fresh = ensureCredentials(defaultVm(cfg, 'Windows 11 ARM64', 'windows11-arm64'))
      vm = { ...fresh, isoPath: iso, display: 'vnc' }
      const disk = await createDisk(det.qemuImgPath, vm.diskPath, vm.diskSizeGb)
      if (!disk.ok) return setupFailed(disk.message)
      vm = { ...vm, diskCreated: true }
      store.saveVm(vm)
    } else {
      // Reuse the existing VM, but make sure it can boot the new image and is
      // embedded in the app window.
      const patched: VmConfig = { ...vm, isoPath: vm.isoPath ?? iso, display: 'vnc' }
      if (patched.isoPath !== vm.isoPath || patched.display !== vm.display) store.saveVm(patched)
      vm = patched
    }

    emitSetup({
      phase: 'vm',
      message: createdVm ? 'Created the virtual machine and its disk' : 'Reusing the existing Windows 11 ARM64 VM',
      detail: `${vm.name} · ${vm.diskSizeGb} GB disk · ${vm.diskPath}`,
      progress: null,
      vmId: vm.id
    })
    emitSetup({
      phase: 'starting',
      message: 'Starting Windows Setup…',
      detail: `${vm.name} boots the unattended installer; QEMU prints its output on the Console screen.`,
      progress: null,
      vmId: vm.id
    })
    const started = await startVmById(vm.id)
    if (!started.ok) return setupFailed(started.message)
    emitSetup({ phase: 'done', message: 'Windows Setup is running. It installs itself - watch it in the VM Viewer.', progress: null, vmId: vm.id })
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
async function startVmById(id: string): Promise<StartResult> {
  const vm = store!.getVm(id)
  if (!vm) return { ok: false, message: 'VM not found.' }
  const cfg = store!.loadConfig()
  const det = await detectQemu(cfg.qemuPath)
  if (!det.qemuPath) {
    return { ok: false, message: 'qemu-system-aarch64.exe was not found. Install QEMU or set its path in Settings.' }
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
  }
  let unattendIso: string | null = null
  if (vm.unattended && isoPath) {
    try {
      unattendIso = buildUnattendedPackage(vm, downloads!.downloadsDir(), app.getPath('userData')).isoPath
    } catch (e) {
      // Never block the VM from booting because the ISO build failed.
      console.error('unattended ISO build failed:', e)
    }
  }
  // Attach the virtio-win drivers ISO (if present) so the installer can load
  // the virtio storage/network drivers during setup, as the recipe requires.
  const driversIso = downloads!.downloadedVirtioIso()
  return manager!.start(vm, det.qemuPath, effectiveFirmware(det, vm), store!.varsPath(vm), accelArg(vm), isoPath, unattendIso, driversIso)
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
  ipcMain.handle('qemu:detect', (): Promise<HostInfo> => gatherHostInfo(store!.loadConfig()))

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
  ipcMain.handle('setup:run', (): Promise<StartResult> => runAutomaticSetup())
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
  ipcMain.handle('downloads:start', (_e, id: DownloadJobId): Promise<StartResult> => downloads!.start(id))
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
  ipcMain.handle('win:isFullScreen', () => mainWindow?.isFullScreen() ?? false)
  ipcMain.handle('win:setFullScreen', (_e, value: boolean): boolean => {
    if (!mainWindow) return false
    mainWindow.setFullScreen(value)
    mainWindow.webContents.send('win:fullScreen', mainWindow.isFullScreen())
    return mainWindow.isFullScreen()
  })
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
    if (ev.type === 'installed') store!.updateVm(ev.vmId, { installed: true })
    if (ev.type === 'log') {
      ensureLogStream()
      logStream?.write(`[${ev.timestamp ?? new Date().toISOString()}] ${ev.level ?? 'info'}: ${ev.message}\n`)
    }
  })
  registerIpc()
  createWindow()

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