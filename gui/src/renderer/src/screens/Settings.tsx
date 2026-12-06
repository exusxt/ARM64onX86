import { useEffect, useState, type ReactElement } from 'react'
import { FolderOpen, Save } from 'lucide-react'
import type { AppConfig } from '../../../shared/types'
import { Card, Pill, Spinner } from '../components/Ui'
import { useApp } from '../state'

export default function SettingsScreen(): ReactElement {
  const { config, host, refreshHost, refresh, toast } = useApp()
  const [qemuPath, setQemuPath] = useState<string | null>(null)
  const [defaultVmDir, setDefaultVmDir] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (config) {
      setQemuPath(config.qemuPath)
      setDefaultVmDir(config.defaultVmDir)
      setLoaded(true)
    }
  }, [config])

  async function save(): Promise<void> {
    const next: AppConfig = {
      qemuPath: qemuPath?.trim() || null,
      defaultVmDir: defaultVmDir.trim() || (config?.defaultVmDir ?? ''),
      qemuAutoDetected: true,
      win11IsoPath: config?.win11IsoPath ?? null,
      downloadPaths: config?.downloadPaths ?? {}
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
                <Pill kind="good">{host.qemuVersion}</Pill>
                <span className="hidden max-w-[320px] truncate font-mono text-xs sm:inline">{host.qemuPath}</span>
              </div>
            ) : (
              <Pill kind="bad">not found — check the Downloads screen</Pill>
            )}
          </div>
        </div>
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
