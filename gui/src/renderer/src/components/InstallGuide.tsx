import type { ReactElement } from 'react'
import { AlertTriangle, Download, FolderOpen, HelpCircle, Loader2, Play, RefreshCw } from 'lucide-react'
import type { AppConfig, HostInfo, SetupEvent, VmConfig } from '../../../shared/types'
import { Card } from './Ui'

const INSTALL_POINTS: string[] = [
  "Automatic setup installs QEMU, downloads Microsoft's Windows 11 ARM64 image, creates the VM and its virtual disk, and boots the unattended installer. Nothing has to be typed inside Windows.",
  "The installer runs on QEMU's emulated CPU (TCG), so a full install takes a while: an hour or more on a typical laptop. Windows Setup restarts the machine once; the app follows it and boots the disk from then on.",
  "Which edition Setup installs comes from the image itself (Windows 11 Pro = index 6 on Microsoft's multi-edition ISO, 1 on single-edition media). It can be changed in the VM settings.",
  "At first logon the answer file installs the virtio drivers and the QEMU guest tools from the answer-file ISO; if that drive is not readable from Windows it fetches them from the app.",
  "When the guest agent answers, the app copies setup.log out of Windows into its own log. If Setup aborts instead (for example 0x80070001 - 0x40030), the app log also carries an excerpt of Windows Setup's own log.",
  "Keep the app open while Windows installs. Closing the VM Viewer does not stop the VM, and the console reconnects when you reopen it.",
]

const BUSY_PHASES: SetupEvent['phase'][] = ['checking', 'qemu', 'iso', 'tools', 'vm', 'starting', 'installing']

export function InstallGuide({
  config,
  host,
  vms,
  setup,
  busy,
  onRun,
  onOpenViewer,
  onOpenDownloads,
  onOpenConsole,
  onRefresh
}: {
  config: AppConfig | null
  host: HostInfo | null
  vms: VmConfig[]
  setup: SetupEvent
  busy: boolean
  onRun: () => void
  onOpenViewer: (vm: VmConfig) => void
  onOpenDownloads: () => void
  onOpenConsole: () => void
  onRefresh: () => void
}): ReactElement {
  const windowsVms = vms.filter((v) => v.os === 'windows11-arm64')
  const installed = windowsVms.filter((v) => v.installed)
  const inProgress = windowsVms.filter((v) => !v.installed)
  const running = busy || BUSY_PHASES.includes(setup.phase)

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <HelpCircle size={15} /> Install guide
        </span>
      }
      action={
        <div className="flex gap-2">
          <button className="btn-secondary" onClick={onOpenDownloads}>
            <Download size={14} /> Components
          </button>
          <button className="btn-secondary" onClick={onRefresh}>
            <RefreshCw size={14} /> Re-check
          </button>
        </div>
      }
    >
      <ul className="space-y-1.5 text-xs" style={{ color: 'var(--a64-muted)' }}>
        {INSTALL_POINTS.map((point) => (
          <li key={point} className="flex gap-2">
            <span aria-hidden style={{ color: 'var(--a64-accent)' }}>•</span>
            <span>{point}</span>
          </li>
        ))}
      </ul>

      {(setup.phase === 'error' || setup.phase === 'installing' || inProgress.length > 0) && (
        <div
          className="mt-3 rounded-lg border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}
        >
          {setup.phase === 'error' ? (
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--a64-warn)' }} />
              <div>
                <div className="font-semibold">Automatic setup stopped</div>
                <div style={{ color: 'var(--a64-muted)' }}>
                  {setup.message}
                  {setup.detail ? ` — ${setup.detail}` : ''}
                </div>
                <div className="mt-2">
                  <button className="btn-secondary" onClick={onOpenConsole}>
                    <FolderOpen size={13} /> Open the app log
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2">
              <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin" style={{ color: 'var(--a64-accent)' }} />
              <div>
                <div className="font-semibold">Install in progress</div>
                <div style={{ color: 'var(--a64-muted)' }}>
                  {setup.message || 'Windows is installing inside the VM.'} Watch it in the Viewer: the app log names
                  every step, and explains a failure.
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button className="btn-primary" disabled={running} onClick={onRun}>
          {running ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
          {installed.length > 0 ? 'Set up another Windows VM' : 'Install Windows 11 ARM64 for me'}
        </button>
        {inProgress[0] && (
          <button className="btn-secondary" onClick={() => onOpenViewer(inProgress[0])}>
            Open the VM Viewer
          </button>
        )}
        {!host?.qemuInstalled && (
          <span className="text-xs" style={{ color: 'var(--a64-muted)' }}>
            QEMU is installed for you during setup.
          </span>
        )}
        {!config?.win11IsoPath && host?.qemuInstalled && (
          <span className="text-xs" style={{ color: 'var(--a64-muted)' }}>
            The Windows image is downloaded during setup.
          </span>
        )}
      </div>
    </Card>
  )
}
