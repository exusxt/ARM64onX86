import { useEffect, useState, type ReactElement } from 'react'
import { Download, FolderOpen, RefreshCw, Save } from 'lucide-react'
import type { AppConfig, UpdateStatus } from '../../../shared/types'
import { Card, Pill, ProgressBar, Spinner } from '../components/Ui'
import { useApp } from '../state'

export default function SettingsScreen(): ReactElement {
  const { config, host, refreshHost, refresh, toast } = useApp()
  const [qemuPath, setQemuPath] = useState<string | null>(null)
  const [defaultVmDir, setDefaultVmDir] = useState('')
  const [whpxEnabled, setWhpxEnabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  // The checkbox always mirrors the stored value; the effect copies it back on
  // every refresh, so a failed save cannot leave a checked box behind.
  useEffect(() => {
    if (config) {
      setWhpxEnabled(config.whpxEnabled)
    }
  }, [config?.whpxEnabled])

  useEffect(() => {
    if (config) {
      setQemuPath(config.qemuPath)
      setDefaultVmDir(config.defaultVmDir)
      setLoaded(true)
    }
  }, [config])

  useEffect(() => {
    void window.api.updateStatus().then(setUpdate)
    return window.api.onUpdateEvent(setUpdate)
  }, [])

  async function checkUpdates(): Promise<void> {
    setCheckingUpdate(true)
    try {
      setUpdate(await window.api.updateCheck())
    } finally {
      setCheckingUpdate(false)
    }
  }

  async function save(whpxOverride?: boolean): Promise<void> {
    const next: AppConfig = {
      qemuPath: qemuPath?.trim() || null,
      defaultVmDir: defaultVmDir.trim() || (config?.defaultVmDir ?? ''),
      qemuAutoDetected: true,
      win11IsoPath: config?.win11IsoPath ?? null,
      downloadPaths: config?.downloadPaths ?? {},
      qemuBuild: config?.qemuBuild ?? null,
      whpxEnabled: whpxOverride ?? whpxEnabled,
      whpxBuild: config?.whpxBuild ?? null,
      qemuWhpxUnsupported: config?.qemuWhpxUnsupported ?? null
    }
    setBusy(true)
    try {
      const r = await window.api.saveConfig(next)
      toast(r.message, r.ok ? 'success' : 'error')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  if (!loaded || !host) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={22} />
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <header>
        <h1 className="text-2xl font-bold">Settings</h1>
        <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
          Locations and detection used across the app.
        </p>
      </header>

      <Card title="QEMU">
        <div className="space-y-4">
          <div>
            <label className="field-label">Path to qemu-system-aarch64.exe</label>
            <div className="flex gap-2">
              <input
                className="field-input flex-1 font-mono text-xs"
                value={qemuPath ?? ''}
                onChange={(e) => setQemuPath(e.target.value || null)}
                placeholder="Leave empty to auto-detect"
              />
              <button
                className="btn-secondary shrink-0"
                onClick={async () => {
                  const p = await window.api.pickFile({ title: 'Select qemu-system-aarch64.exe' })
                  if (p) setQemuPath(p)
                }}
              >
                <FolderOpen size={15} /> Browse
              </button>
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
            <span style={{ color: 'var(--a64-muted)' }}>Detection result</span>
            {host.qemuInstalled ? (
              <div className="flex items-center gap-2">
                <Pill kind="good">{host.qemuVersion ?? 'detected'}</Pill>
                <span className="hidden max-w-[320px] truncate font-mono text-xs sm:inline">{host.qemuPath}</span>
              </div>
            ) : (
              <Pill kind="bad">not found — check the Downloads screen</Pill>
            )}
          </div>
        </div>
      </Card>

      <Card title="Acceleration">
        <label className="flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
          <input
            type="checkbox"
            className="mt-0.5"
            checked={whpxEnabled}
            onChange={(e) => {
              // Apply right away: a checkbox that only moves on "Save" reads as
              // broken, and the value was saved before the state came back.
              const next = e.target.checked
              setWhpxEnabled(next)
              void save(next)
            }}
          />
          <span>
            <span className="font-medium">Use WHPX (Windows Hypervisor Platform)</span>
            <span className="mt-0.5 block text-xs" style={{ color: 'var(--a64-muted)' }}>
              {whpxEnabled
                ? 'VMs with Acceleration "Auto" start with WHPX. Two things must be right: the Windows feature and a QEMU build compiled with WHPX - the Dashboard tile reports both.'
                : 'VMs with Acceleration "Auto" start with TCG (multi-threaded). WHPX virtualises x86 guests natively but usually cannot run an ARM64 guest on an x86 PC, so it stays off unless you ask for it.'}
            </span>
            <span className="mt-1 block text-xs" style={{ color: host?.whpx?.qemuSupportsWhpx ? 'var(--a64-good)' : 'var(--a64-warn)' }}>
              {host?.whpx?.qemuSupportsWhpx
                ? 'The installed QEMU was built with WHPX.'
                : 'The installed QEMU was built without WHPX - install a WHPX-enabled build from the Dashboard tile.'}
            </span>
          </span>
        </label>
      </Card>

      <Card title="Virtual machines">
        <div>
          <label className="field-label">Default folder for new virtual disks</label>
          <div className="flex gap-2">
            <input className="field-input flex-1 font-mono text-xs" value={defaultVmDir} onChange={(e) => setDefaultVmDir(e.target.value)} />
            <button className="btn-secondary shrink-0" onClick={async () => {
              const p = await window.api.pickFolder('Choose a default VM folder')
              if (p) setDefaultVmDir(p)
            }}>
              <FolderOpen size={15} /> Browse
            </button>
          </div>
        </div>
      </Card>

      <Card
        title="App updates"
        action={
          <button className="btn-secondary" disabled={checkingUpdate || update?.phase === 'downloading'} onClick={() => void checkUpdates()}>
            {checkingUpdate || update?.phase === 'checking' ? <Spinner size={14} /> : <RefreshCw size={15} />} Check now
          </button>
        }
      >
        <div className="space-y-3 text-sm">
          <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
            <span style={{ color: 'var(--a64-muted)' }}>Installed version</span>
            <Pill kind="accent">v{update?.currentVersion ?? '—'}</Pill>
          </div>
          {update?.phase === 'downloading' && (
            <div>
              <ProgressBar received={update.progress ?? 0} total={1} />
              <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>{update.message}</p>
            </div>
          )}
          {update?.message && update.phase !== 'downloading' && (
            <p
              className="text-xs"
              style={{
                color:
                  update.phase === 'error'
                    ? 'var(--a64-bad)'
                    : update.phase === 'downloaded'
                      ? 'var(--a64-good)'
                      : 'var(--a64-muted)'
              }}
            >
              {update.message}
            </p>
          )}
          {update?.phase === 'downloaded' && (
            <button className="btn-primary" onClick={() => void window.api.updateInstall()}>
              <Download size={15} /> Restart and install {update.version ?? 'update'}
            </button>
          )}
          <p className="text-xs leading-relaxed" style={{ color: 'var(--a64-muted)' }}>
            New versions are downloaded in the background and installed when you restart. Your VMs, downloads and
            settings are kept.
          </p>
        </div>
      </Card>

      <div className="flex items-center justify-between gap-3">
        <button className="btn-ghost" onClick={() => void refreshHost()}>
          Re-detect QEMU
        </button>
        <button className="btn-primary" disabled={busy} onClick={() => void save()}>
          {busy ? <Spinner size={15} /> : <Save size={15} />} Save settings
        </button>
      </div>
    </div>
  )
}
