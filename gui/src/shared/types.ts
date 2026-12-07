/**
 * Shared type definitions for ARM64onX86. These describe the contract between
 * the React renderer, the Electron main process and the QEMU command builder,
 * so every IPC payload stays in sync across the process boundary.
 */

/** OS presets that change the default QEMU wiring for a new VM. */
export type OsPreset = 'windows11-arm64' | 'linux-arm64' | 'other-arm64'

export const OS_PRESET_LABELS: Record<OsPreset, string> = {
  'windows11-arm64': 'Windows 11 ARM64',
  'linux-arm64': 'Linux ARM64',
  'other-arm64': 'Other / Custom ARM64'
}

/** Window/display backend QEMU is launched with. 'vnc' runs QEMU headless with
 * a VNC server on 127.0.0.1 that the app's built-in VM Viewer renders. */
export type DisplayMode = 'gtk' | 'sdl' | 'none' | 'vnc'

export const DISPLAY_LABELS: Record<DisplayMode, string> = {
  gtk: 'GTK (recommended)',
  sdl: 'SDL',
  none: 'Headless (no window)',
  vnc: 'Embedded (VM Viewer)'
}

/** Networking backend for the guest. */
export type NetMode = 'user' | 'none'

export const NET_LABELS: Record<NetMode, string> = {
  user: 'User-mode (NAT)',
  none: 'Disabled'
}

/** Which accelerator QEMU should try. ARM64 guests on x86 hosts usually need
 * TCG (pure emulation); WHPX is kept as an option for experimentation. */
export type AccelMode = 'auto' | 'tcg' | 'whpx'

export const ACCEL_LABELS: Record<AccelMode, string> = {
  auto: 'Auto (follows the WHPX switch in Settings)',
  tcg: 'TCG (multi-threaded emulation)',
  whpx: 'WHPX (needs the Windows feature and a WHPX QEMU build)'
}

/** How the virtual disk is attached to the guest. virtio is fast but needs
 * virtio-win ARM64 drivers installed inside Windows; usb works with the inbox
 * USB stack but is much slower. */
export type DiskInterface = 'virtio' | 'usb'

export const DISK_INTERFACE_LABELS: Record<DiskInterface, string> = {
  virtio: 'virtio-blk-pci (fast, needs drivers)',
  usb: 'USB storage (slow, no drivers needed)'
}

/** A stored virtual machine definition. */
export interface VmConfig {
  id: string
  name: string
  os: OsPreset
  ramMb: number
  cpus: number
  diskPath: string
  diskSizeGb: number
  diskCreated: boolean
  isoPath: string | null
  /** Optional second, data-exchange disk in VHDX format. */
  vhdxPath: string | null
  vhdxInterface: DiskInterface
  firmwarePath: string | null
  display: DisplayMode
  network: NetMode
  accel: AccelMode
  diskInterface: DiskInterface
  extraArgs: string
  /** Fully-automatic Windows install (answer file + guest tools at first boot). */
  unattended: boolean
  /** Local account the answer file creates; shown to the user at boot. */
  unattendUser: string
  unattendPassword: string
  /**
   * Which image inside sources\install.wim Setup applies, as shown by
   * "dism /Get-ImageInfo". The official multi-edition ARM64 ISO has Windows 11
   * Pro at 6; a single-edition image is 1. Empty means "use the default".
   */
  imageIndex?: number
  /**
   * True once Windows Setup has rebooted at least once (or the user marked the
   * VM manually): from then on QEMU boots from the virtual disk instead of the
   * install ISO, which is what turns "install" into a normal boot.
   */
  installed?: boolean
  createdAt: string
}

/**
 * Windows hypervisor platform: the optional Windows feature QEMU needs for
 * '-accel whpx'. Enabling it needs administrator rights and a restart, and the
 * QEMU build has to support it as well - every Windows ships the API DLLs, so
 * their presence says nothing about the feature.
 */
export interface WhpxState {
  /** The optional feature is enabled. Only DISM knows; see `managed`. */
  featureEnabled: boolean
  /** True when Windows itself answered, false when the state is unknown. */
  managed: boolean
  /** WinHvPlatform.dll and WinHvEmulation.dll exist (they always do). */
  dllsPresent: boolean
  /** This app runs elevated and can therefore see and change the feature. */
  elevated: boolean
  /** The installed QEMU binary was built with WHPX support. */
  qemuSupportsWhpx: boolean
  /** An installer that carries a WHPX-enabled QEMU is downloaded already. */
  whpxBuildDownloaded: boolean
  /** Why the state is not authoritative, when it is not. */
  note?: string
}

export interface WhpxResult {
  ok: boolean
  message: string
  /** Windows must restart before the platform is usable. */
  rebootRequired: boolean
}

/** Everything the app knows about the host's QEMU installation. */
export interface HostInfo {
  qemuInstalled: boolean
  qemuPath: string | null
  qemuVersion: string | null
  firmwarePath: string | null
  /** Detail for the WHPX controls on the Dashboard. */
  whpx: WhpxState
  cpuName: string | null
  cpuCount: number
  totalRamMb: number
}

/** A VM that is currently running under QEMU. */
export interface RunningVm {
  id: string
  name: string
  pid: number
  startedAt: string
  /** VNC port for embedded viewing, when the VM's display mode is 'vnc'. */
  vncPort: number | null
}

/** A dirty-rectangle framebuffer update pushed from main to the renderer so the
 * VM Viewer can paint it onto a canvas. Rectangles carry RGBA pixels (what
 * `ImageData` expects, alpha is always 255), already converted from the guest's
 * B,G,R,X order in the main process. */
export interface VncFrame {
  vmId: string
  width: number
  height: number
  /** Full-width scanline stride in pixels (QEMU may pad). */
  stride: number
  /** `data` is w * h * 4 bytes of RGBA per rectangle. */
  rects: Array<{ x: number; y: number; w: number; h: number; data: Uint8Array }>
}

/** Status of one VM's embedded VNC session. */
export interface VncStatus {
  vmId: string
  connected: boolean
  width: number
  height: number
  message?: string
}

/** An input event forwarded from the renderer to the running VM's VNC session. */
export interface VncInput {
  vmId: string
  type: 'pointer' | 'key'
  /** Pointer: normalized x/y (0..1) and pressed buttons. */
  x?: number
  y?: number
  buttons?: number
  /** Key: X11 keysym + pressed flag. */
  keysym?: number
  down?: boolean
}

/** Result of starting a VM. */
export interface StartResult {
  ok: boolean
  message: string
  pid?: number
}

/** Result of a generic operation (create disk, save config, …). */
export interface OpResult {
  ok: boolean
  message: string
}

/** One line of the rolling QEMU log. */
export interface LogEntry {
  time: string | null
  level: 'info' | 'warn' | 'error'
  message: string
}

/** Streamed QEMU runtime events, pushed from main to the renderer. */
export interface VmRuntimeEvent {
  type: 'log' | 'started' | 'stopped' | 'error' | 'installed' | 'guestAgent'
  vmId: string
  level?: 'info' | 'warn' | 'error'
  message?: string
  timestamp?: string
}

/** Steps of the one-click "set everything up and install Windows" flow.
 *  'installing' covers the long part: Setup partitions the disk, applies the
 *  image, restarts, and the first logon installs the drivers and guest tools. */
export type SetupPhase =
  | 'idle'
  | 'checking'
  | 'qemu'
  | 'iso'
  | 'vm'
  | 'tools'
  | 'starting'
  | 'installing'
  | 'done'
  | 'error'

/** Progress of the automatic setup flow, pushed main -> renderer. */
export interface SetupEvent {
  phase: SetupPhase
  message: string
  /** 0..1 while a download is running, otherwise null. */
  progress: number | null
  /** Set once the VM has been created/started. */
  vmId?: string | null
  /** Extra human-readable detail for the setup log (e.g. a check result). */
  detail?: string
  error?: boolean
}

/** Persistent app-level settings (kept in userData/app.json). */
export interface AppConfig {
  /** Custom QEMU binary path override; null = auto-detect. */
  qemuPath: string | null
  /** Folder new virtual disks are created in. */
  defaultVmDir: string
  /** Whether auto-detection found a usable QEMU install. */
  qemuAutoDetected: boolean
  /** Path of the Windows 11 ARM64 ISO downloaded by the app, if any. */
  win11IsoPath: string | null
  /** Last resolved destination paths per download job (detected on startup). */
  downloadPaths: Partial<Record<DownloadJobId, string>>
  /** Build date (YYYYMMDD) of the QEMU installer the app last installed, used
   *  to tell whether a newer official Windows build has been published. */
  qemuBuild: string | null
  /** Honour the host's WHPX (Windows Hypervisor Platform) when a VM asks for
   *  automatic acceleration. Off by default: WHPX cannot virtualise an ARM64
   *  guest on an x86 host, so TCG stays the working choice unless asked. */
  whpxEnabled: boolean
  /** Path of a QEMU installer built with WHPX, once one is known or downloaded. */
  whpxBuild: string | null
  /** Fingerprint of the installed QEMU that last reported no WHPX support, so a
   *  replaced binary is re-checked instead of remembered as unsupported. */
  qemuWhpxUnsupported: string | null
}

/** A downloadable resource shown on the Downloads screen. */
export interface DownloadCard {
  id: string
  title: string
  description: string
  url: string
  tag: string
}

/** Identifiers for the built-in download jobs. */
export type DownloadJobId = 'qemu' | 'win11' | 'virtio' | 'guest-tools'

/** Phase a download job is in. */
export type DownloadPhase = 'idle' | 'resolving' | 'downloading' | 'installing' | 'done' | 'error'

/** A resolved download: a concrete URL plus where the file will be written. */
export interface DownloadInfo {
  id: DownloadJobId
  title: string
  fileName: string
  url: string
  sizeBytes: number | null
  destPath: string
}

/** How a downloadable component compares with what is on this PC. */
export type ComponentState = 'missing' | 'current' | 'outdated' | 'unknown'

/** Result of checking one download (QEMU, ISO, drivers, guest tools) against
 *  what is already installed or stored on disk. */
export interface ComponentCheck {
  id: DownloadJobId
  title: string
  state: ComponentState
  /** What the app has locally (a version, build date or file size). */
  localVersion: string | null
  /** What the upstream server currently offers, when it can be determined. */
  latestVersion: string | null
  message: string
  /** Size of the newest file upstream, when known. */
  sizeBytes: number | null
}

/** Current state of a download job, pushed main -> renderer. */
export interface DownloadEvent {
  id: DownloadJobId
  phase: DownloadPhase
  message?: string
  receivedBytes?: number
  totalBytes?: number
  destPath?: string
}

/** State of the app's own auto-updater (electron-updater). */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error'
  | 'disabled'

export interface UpdateStatus {
  phase: UpdatePhase
  currentVersion: string
  /** Version that is available/downloaded, when there is one. */
  version: string | null
  message: string
  /** 0..1 while the update is downloading, otherwise null. */
  progress: number | null
}

export const QEMU_BINARY = 'qemu-system-aarch64.exe'
export const QEMU_IMG = 'qemu-img.exe'

/** Firmware file QEMU for Windows ships under its share/ directory. */
export const EDK2_FIRMWARE = 'edk2-aarch64-code.fd'
