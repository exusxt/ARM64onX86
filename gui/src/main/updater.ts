/**
 * In-app updater. Packaged builds check GitHub Releases on launch (and every
 * few hours), download a newer version in the background, and offer to restart
 * into it — no manual download or installer run.
 *
 * Downloads happen while the app keeps running; after the restart the NSIS
 * installer replaces the old files in place and keeps the VM library (which
 * lives in %APPDATA%, not in the install folder).
 */
import { app, dialog } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { UpdateStatus } from '../shared/types'

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const FIRST_CHECK_DELAY_MS = 8_000

let status: UpdateStatus = {
  phase: 'idle',
  currentVersion: app.getVersion(),
  version: null,
  message: '',
  progress: null
}
let publish: (s: UpdateStatus) => void = () => {}
let promptedForRestart = false

function setStatus(patch: Partial<UpdateStatus>): void {
  status = { ...status, ...patch, currentVersion: app.getVersion() }
  publish(status)
}

/** The latest known updater state (for the renderer's Settings screen). */
export function currentUpdateStatus(): UpdateStatus {
  return status
}

/** Checks for a newer release; resolves with the resulting status. */
export async function checkForUpdates(): Promise<UpdateStatus> {
  if (!app.isPackaged) {
    setStatus({
      phase: 'disabled',
      message: 'Automatic updates are only available in installed builds, not in development.'
    })
    return status
  }
  setStatus({ phase: 'checking', message: 'Checking for updates…', progress: null })
  try {
    // The events below drive the status from here on.
    await autoUpdater.checkForUpdates()
  } catch (e) {
    setStatus({
      phase: 'error',
      message: `Could not check for updates: ${e instanceof Error ? e.message : String(e)}`
    })
  }
  return status
}

/** Quits and installs the downloaded update. */
export function installUpdate(): void {
  if (status.phase !== 'downloaded') return
  // Install silently, then relaunch the app automatically.
  autoUpdater.quitAndInstall(true, true)
}

/** Wires electron-updater once, at startup. */
export function initUpdater(send: (s: UpdateStatus) => void): void {
  publish = send
  status = { ...status, currentVersion: app.getVersion() }

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('checking-for-update', () => {
    setStatus({ phase: 'checking', message: 'Checking for updates…', progress: null })
  })
  autoUpdater.on('update-available', (info) => {
    setStatus({
      phase: 'available',
      version: info.version,
      message: `Version ${info.version} is available — downloading it in the background.`,
      progress: 0
    })
  })
  autoUpdater.on('update-not-available', () => {
    setStatus({
      phase: 'not-available',
      version: null,
      message: `You are running the newest version (${app.getVersion()}).`,
      progress: null
    })
  })
  autoUpdater.on('download-progress', (p) => {
    setStatus({
      phase: 'downloading',
      progress: Math.max(0, Math.min(1, p.percent / 100)),
      message: `Downloading update… ${Math.round(p.percent)}%`
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    setStatus({
      phase: 'downloaded',
      version: info.version,
      message: `Version ${info.version} is ready. Restart to install it.`,
      progress: 1
    })
    if (promptedForRestart) return
    promptedForRestart = true
    void dialog
      .showMessageBox({
        type: 'info',
        title: 'Update ready',
        message: `ARM64onX86 ${info.version} has been downloaded.`,
        detail:
          'Restart now to install it. Your VMs and downloads are kept; running VMs will be stopped.',
        buttons: ['Restart and install', 'Later'],
        defaultId: 0,
        cancelId: 1
      })
      .then((result) => {
        if (result.response === 0) installUpdate()
      })
  })
  autoUpdater.on('error', (err) => {
    setStatus({
      phase: 'error',
      message: `Update failed: ${err?.message ?? String(err)}`,
      progress: null
    })
  })

  if (!app.isPackaged) {
    setStatus({
      phase: 'disabled',
      message: 'Automatic updates are only available in installed builds, not in development.'
    })
    return
  }

  setTimeout(() => void checkForUpdates(), FIRST_CHECK_DELAY_MS)
  setInterval(() => void checkForUpdates(), CHECK_INTERVAL_MS)
}
