// Preload bridge: the only script that runs in the isolated renderer context.
// It exposes a typed, promise-based window.api to the React renderer. Every
// method is a thin ipcRenderer.invoke/send wrapper over the main-process IPC.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { AppConfig, ComponentCheck, DownloadEvent, DownloadJobId, HostInfo, LogEntry, OpResult, RunningVm, SetupEvent, StartResult, UpdateStatus, VmConfig, VmRuntimeEvent, VncFrame, VncInput, VncStatus, WhpxResult } from '../shared/types'

const api = {
  // App + config.
  getVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion'),
  config: (): Promise<AppConfig> => ipcRenderer.invoke('app:config'),
  saveConfig: (cfg: AppConfig): Promise<OpResult> => ipcRenderer.invoke('app:saveConfig', cfg),

  // QEMU / host detection.
  detectQemu: (): Promise<HostInfo> => ipcRenderer.invoke('qemu:detect'),

  // Windows hypervisor platform (optional Windows feature).
  /** Installs a WHPX-enabled QEMU (fresh download or a file the user picks). */
  whpxQemuBuild: (source: 'download' | 'file'): Promise<WhpxResult> => ipcRenderer.invoke('whpx:qemuBuild', source),
  whpxInstall: (): Promise<WhpxResult> => ipcRenderer.invoke('whpx:install'),
  whpxUninstall: (): Promise<WhpxResult> => ipcRenderer.invoke('whpx:uninstall'),

  // VM library.
  listVms: (): Promise<VmConfig[]> => ipcRenderer.invoke('vms:list'),
  getVm: (id: string): Promise<VmConfig | null> => ipcRenderer.invoke('vms:get', id),
  saveVm: (vm: VmConfig): Promise<OpResult> => ipcRenderer.invoke('vms:save', vm),
  createVm: (vm: VmConfig): Promise<StartResult> => ipcRenderer.invoke('vms:create', vm),
  createDisk: (vm: VmConfig): Promise<StartResult> => ipcRenderer.invoke('vms:createDisk', vm),
  deleteVm: (id: string, opts?: { deleteDisk?: boolean }): Promise<OpResult> => ipcRenderer.invoke('vms:delete', id, opts),
  setVmInstalled: (id: string, installed: boolean): Promise<OpResult> => ipcRenderer.invoke('vms:setInstalled', id, installed),

  // Automatic one-click setup (QEMU + ISO + VM + unattended install).
  runSetup: (options?: { whpxEnabled?: boolean }): Promise<StartResult> => ipcRenderer.invoke('setup:run', options),
  setupStatus: (): Promise<SetupEvent> => ipcRenderer.invoke('setup:status'),

  // VM lifecycle.
  startVm: (id: string): Promise<StartResult> => ipcRenderer.invoke('vms:start', id),
  stopVm: (id: string): Promise<StartResult> => ipcRenderer.invoke('vms:stop', id),
  runningVms: (): Promise<RunningVm[]> => ipcRenderer.invoke('vms:running'),

  // Embedded VM Viewer (VNC).
  vncOpen: (id: string): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke('vnc:open', id),
  vncClose: (id: string): Promise<void> => ipcRenderer.invoke('vnc:close', id),
  vncInput: (input: VncInput): Promise<void> => ipcRenderer.invoke('vnc:input', input),

  // Downloads / links.
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  openFolder: (dir: string): Promise<void> => ipcRenderer.invoke('shell:openFolder', dir),

  // VHDX provisioning + guest mount script.
  createVhdx: (path: string, sizeGb: number): Promise<StartResult> => ipcRenderer.invoke('vhdx:create', path, sizeGb),
  mountScript: (): Promise<string> => ipcRenderer.invoke('tools:mountScript'),
  saveMountScript: (): Promise<OpResult & { path?: string }> => ipcRenderer.invoke('tools:saveMountScript'),
  mountScriptPath: (): Promise<string> => ipcRenderer.invoke('tools:mountScriptPath'),

  // QEMU guest tools (served to the guest + install script).
  prepareGuestToolsInstall: (): Promise<OpResult & { scriptPath?: string; hostUrl?: string; localUrl?: string }> =>
    ipcRenderer.invoke('tools:prepareGuestToolsInstall'),
  guestToolsScriptPath: (): Promise<string> => ipcRenderer.invoke('tools:guestToolsScriptPath'),
  guestToolsServerUrl: (): Promise<string> => ipcRenderer.invoke('tools:guestToolsServerUrl'),

  // Compares what is installed/on disk with what is published upstream.
  checkComponents: (): Promise<ComponentCheck[]> => ipcRenderer.invoke('downloads:checkUpdates'),

  // App auto-updater.
  updateStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke('update:status'),
  updateCheck: (): Promise<UpdateStatus> => ipcRenderer.invoke('update:check'),
  updateInstall: (): Promise<void> => ipcRenderer.invoke('update:install'),

  // Real downloads (QEMU installer, Windows 11 ARM64 ISO, virtio-win).
  downloadsDir: (): Promise<string> => ipcRenderer.invoke('downloads:dir'),
  downloadStatus: (): Promise<Record<DownloadJobId, DownloadEvent>> => ipcRenderer.invoke('downloads:status'),
  resolveDownload: (id: DownloadJobId): Promise<StartResult & { info?: { fileName: string; url: string; sizeBytes: number | null; destPath: string } }> =>
    ipcRenderer.invoke('downloads:resolve', id),
  startDownload: (id: DownloadJobId, forceInstall?: boolean): Promise<StartResult> =>
    ipcRenderer.invoke('downloads:start', id, forceInstall),
  cancelDownload: (id: DownloadJobId): Promise<void> => ipcRenderer.invoke('downloads:cancel', id),
  openDownloadsDir: (): Promise<void> => ipcRenderer.invoke('downloads:openDir'),

  // Native dialogs.
  pickFile: (opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null> =>
    ipcRenderer.invoke('dialog:pickFile', opts),
  pickFolder: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder', title),
  saveFile: (opts?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string | null> =>
    ipcRenderer.invoke('dialog:saveFile', opts),

  // QEMU log viewer.
  logHistory: (): Promise<LogEntry[]> => ipcRenderer.invoke('app:logHistory'),
  exportLog: (): Promise<OpResult> => ipcRenderer.invoke('app:exportLog'),
  openLogsFolder: (): Promise<void> => ipcRenderer.invoke('app:openLogsFolder'),

  // Frameless-window controls.
  windowMinimize: (): Promise<void> => ipcRenderer.invoke('win:minimize'),
  windowToggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('win:toggleMaximize'),
  windowIsMaximized: (): Promise<boolean> => ipcRenderer.invoke('win:isMaximized'),
  /** Native fullscreen, used by the VM viewer; Escape leaves it. */
  windowIsFullScreen: (): Promise<boolean> => ipcRenderer.invoke('win:isFullScreen'),
  windowSetFullScreen: (value: boolean): Promise<boolean> => ipcRenderer.invoke('win:setFullScreen', value),
  windowClose: (): Promise<void> => ipcRenderer.invoke('win:close'),

  // Subscriptions; both return an unsubscribe function for React effects.
  onWindowMaximized: (cb: (maximized: boolean) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, maximized: boolean): void => cb(maximized)
    ipcRenderer.on('win:maximized', listener)
    return () => ipcRenderer.removeListener('win:maximized', listener)
  },
  onWindowFullScreen: (cb: (fullScreen: boolean) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, fullScreen: boolean): void => cb(fullScreen)
    ipcRenderer.on('win:fullScreen', listener)
    return () => ipcRenderer.removeListener('win:fullScreen', listener)
  },
  /** QEMU was installed/updated: the host detection result changed. */
  onHostChanged: (cb: () => void): (() => void) => {
    const listener = (): void => cb()
    ipcRenderer.on('host:changed', listener)
    return () => ipcRenderer.removeListener('host:changed', listener)
  },
  onQemuEvent: (cb: (ev: VmRuntimeEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, ev: VmRuntimeEvent): void => cb(ev)
    ipcRenderer.on('qemu:event', listener)
    return () => ipcRenderer.removeListener('qemu:event', listener)
  },
  onDownloadEvent: (cb: (ev: DownloadEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, ev: DownloadEvent): void => cb(ev)
    ipcRenderer.on('downloads:event', listener)
    return () => ipcRenderer.removeListener('downloads:event', listener)
  },
  onVncFrame: (cb: (frame: VncFrame) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, frame: VncFrame): void => cb(frame)
    ipcRenderer.on('vnc:frame', listener)
    return () => ipcRenderer.removeListener('vnc:frame', listener)
  },
  onSetupEvent: (cb: (ev: SetupEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, ev: SetupEvent): void => cb(ev)
    ipcRenderer.on('setup:event', listener)
    return () => ipcRenderer.removeListener('setup:event', listener)
  },
  onVncStatus: (cb: (status: VncStatus) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, status: VncStatus): void => cb(status)
    ipcRenderer.on('vnc:status', listener)
    return () => ipcRenderer.removeListener('vnc:status', listener)
  },
  onUpdateEvent: (cb: (status: UpdateStatus) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, status: UpdateStatus): void => cb(status)
    ipcRenderer.on('update:event', listener)
    return () => ipcRenderer.removeListener('update:event', listener)
  }
}

/** The shape of window.api; declared for the renderer in index.d.ts. */
export type Api = typeof api

contextBridge.exposeInMainWorld('api', api)
