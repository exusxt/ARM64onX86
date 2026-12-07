import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Download, FolderOpen, Globe, HardDrive, PackageCheck, RotateCw, TerminalSquare, X } from 'lucide-react'
import type { ComponentCheck, DownloadEvent, DownloadJobId } from '../../../shared/types'
import { Card, Modal, Pill, ProgressBar, Spinner } from '../components/Ui'
import { useApp } from '../state'

const JOBS: Array<{
  id: DownloadJobId
  title: string
  description: string
  idleAction: string
  tag: 'Required' | 'Recommended' | 'Optional'
  manualUrl: string
}> = [
  {
    id: 'qemu',
    title: 'QEMU for Windows',
    description: 'The emulator itself. The app downloads the latest official build and runs its silent installer for you.',
    idleAction: 'Check for updates',
    tag: 'Required',
    manualUrl: 'https://qemu.weilnetz.de/w64/'
  },
  {
    id: 'win11',
    title: 'Windows 11 ARM64 ISO',
    description:
      "Microsoft's official ARM64 disk image, resolved through the same software-download API the website uses. ~5–6 GB.",
    idleAction: 'Find download link',
    tag: 'Recommended',
    manualUrl: 'https://www.microsoft.com/software-download/windows11arm64'
  },
  {
    id: 'virtio',
    title: 'virtio-win drivers ISO',
    description:
      'Optional: fast paravirtual disk/network drivers for the Windows guest. Useful if the virtio disk interface is used.',
    idleAction: 'Find download link',
    tag: 'Optional',
    manualUrl: 'https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/'
  },
  {
    id: 'guest-tools',
    title: 'QEMU guest tools',
    description:
      'One installer with the virtio drivers, the QEMU guest agent and the SPICE agent. The app serves it to the VM and hands you a one-command install script.',
    idleAction: 'Find download link',
    tag: 'Recommended',
    manualUrl: 'https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/'
  }
]

function fmt(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10))
  return `${(bytes / 2 ** (10 * i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

const CHECK_LABEL: Record<ComponentCheck['state'], string> = {
  current: 'up to date',
  outdated: 'update available',
  missing: 'not downloaded',
  unknown: 'version unknown'
}

const CHECK_KIND: Record<ComponentCheck['state'], 'good' | 'warn' | 'muted'> = {
  current: 'good',
  outdated: 'warn',
  missing: 'muted',
  unknown: 'muted'
}

function JobCard({
  job,
  check,
  onChanged
}: {
  job: (typeof JOBS)[number]
  check?: ComponentCheck
  onChanged: () => void
}): ReactElement {
  const { toast, refreshHost, host } = useApp()
  const [state, setState] = useState<DownloadEvent>({ id: job.id, phase: 'idle' })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void window.api.downloadStatus().then((all) => {
      const cur = all[job.id]
      if (cur) setState(cur)
    })
  }, [job.id])

  const apply = useCallback((ev: DownloadEvent) => {
    if (ev.id === job.id) setState(ev)
  }, [job.id])

  useEffect(() => {
    return window.api.onDownloadEvent(apply)
  }, [apply])

  async function resolve(): Promise<void> {
    setBusy(true)
    try {
      const r = await window.api.resolveDownload(job.id)
      if (!r.ok) toast(r.message, 'error')
      else toast(`Found: ${r.info?.fileName ?? job.id}`, 'success')
    } finally {
      setBusy(false)
    }
  }

  async function start(forceInstall = false): Promise<void> {
    setBusy(true)
    try {
      const r = await window.api.startDownload(job.id, forceInstall)
      toast(r.message, r.ok ? 'success' : 'error')
      if (r.ok && job.id === 'qemu') await refreshHost()
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  /** Resolves the newest file and installs it, even when a copy is already
   *  installed (the QEMU update path). */
  async function updateLatest(): Promise<void> {
    setBusy(true)
    try {
      const r = await window.api.resolveDownload(job.id)
      if (!r.ok) {
        toast(r.message, 'error')
        return
      }
      const started = await window.api.startDownload(job.id, true)
      toast(started.message, started.ok ? 'success' : 'error')
      if (started.ok && job.id === 'qemu') await refreshHost()
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  const pct = state.totalBytes && state.totalBytes > 0 ? Math.min(100, ((state.receivedBytes ?? 0) / state.totalBytes) * 100) : 0

  return (
    <Card>
      <header className="mb-3 flex items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">{job.title}</h2>
            <Pill kind={job.tag === 'Required' ? 'warn' : job.tag === 'Recommended' ? 'accent' : 'muted'}>{job.tag}</Pill>
            {check && <Pill kind={CHECK_KIND[check.state]}>{CHECK_LABEL[check.state]}</Pill>}
          </div>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--a64-muted)' }}>
            {job.description}
          </p>
          {check?.state === 'outdated' && (
            <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--a64-warn)' }}>
              {check.message}
            </p>
          )}
        </div>
      </header>

      <div className="space-y-3">
        {state.phase === 'resolving' && (
          <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--a64-muted)' }}>
            <Spinner size={14} /> {state.message ?? 'Looking for the link…'}
          </div>
        )}

        {state.phase === 'downloading' && (
          <div>
            <ProgressBar received={state.receivedBytes ?? 0} total={state.totalBytes ?? 0} />
            <div className="mt-2 flex items-center justify-between text-xs" style={{ color: 'var(--a64-muted)' }}>
              {state.totalBytes && state.totalBytes > 0 ? (
                <span>
                  {fmt(state.receivedBytes ?? 0)} of {fmt(state.totalBytes)} · {pct.toFixed(1)}%
                </span>
              ) : (
                <span>
                  {fmt(state.receivedBytes ?? 0)} downloaded · size unknown (the server doesn’t publish it)
                </span>
              )}
              <button className="btn-ghost !px-2 !py-0.5 text-xs" onClick={() => void window.api.cancelDownload(job.id)}>
                <X size={12} /> Cancel
              </button>
            </div>
          </div>
        )}

        {state.phase === 'installing' && (
          <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--a64-accent)' }}>
            <Spinner size={14} /> {state.message ?? 'Installing…'}
          </div>
        )}

        {state.phase === 'done' && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
            <span style={{ color: 'var(--a64-good)' }}>
              {state.message ?? `Downloaded${job.id === 'qemu' ? ' and installed' : ''}`}
            </span>
            {state.destPath && (
              <button
                className="btn-ghost !px-2 !py-0.5 text-xs"
                onClick={() => {
                  const d = state.destPath ?? ''
                  void window.api.openFolder(d.slice(0, Math.max(d.lastIndexOf('\\'), d.lastIndexOf('/'))))
                }}
              >
                <FolderOpen size={12} /> Open folder
              </button>
            )}
          </div>
        )}

        {state.phase === 'error' && (
          <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'rgba(248,113,113,0.4)', color: 'var(--a64-bad)' }}>
            <span>{state.message ?? 'Something went wrong.'}</span>
            <div className="mt-2">
              <button
                className="btn-ghost !px-2 !py-0.5 text-xs"
                onClick={() => void window.api.openExternal(job.manualUrl)}
              >
                <Globe size={12} /> Open download page in browser
              </button>
            </div>
          </div>
        )}

        {state.phase === 'idle' && state.message && (
          <div className="flex items-center justify-between gap-2 text-xs" style={{ color: 'var(--a64-muted)' }}>
            <span className="truncate">{state.message}</span>
            {(state.totalBytes ?? 0) > 0 && <span className="shrink-0">{fmt(state.totalBytes ?? 0)}</span>}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {/* A QEMU that is found but never answers --version cannot run a VM
              (usually missing DLLs). Offer a reinstall instead of a dead end. */}
          {job.id === 'qemu' &&
            host?.qemuInstalled &&
            !host.qemuVersion &&
            check?.state !== 'outdated' &&
            (state.phase === 'idle' || state.phase === 'done') && (
              <button className="btn-primary" disabled={busy} onClick={() => void updateLatest()}>
                <RotateCw size={14} /> Reinstall QEMU
              </button>
            )}
          {check?.state === 'outdated' && (state.phase === 'idle' || state.phase === 'done') && (
            <button className="btn-primary" disabled={busy} onClick={() => void updateLatest()}>
              <RotateCw size={14} /> Update to the newest version
            </button>
          )}
          {state.phase === 'idle' && !state.destPath && (
            <button className="btn-secondary" disabled={busy} onClick={() => void resolve()}>
              <RotateCw size={14} /> {job.idleAction}
            </button>
          )}
          {state.phase === 'idle' && state.destPath && (
            <button className="btn-primary" disabled={busy} onClick={() => void start()}>
              <Download size={14} /> Download
              {state.totalBytes ? ` (${fmt(state.totalBytes)})` : ''}
            </button>
          )}
          {(state.phase === 'error' || state.phase === 'done') && (
            <button className="btn-secondary" disabled={busy} onClick={() => void resolve()}>
              <RotateCw size={14} /> {job.id === 'qemu' ? 'Re-check' : 'Find again'}
            </button>
          )}
        </div>
      </div>
    </Card>
  )
}

export default function Downloads(): ReactElement {
  const { host, toast } = useApp()
  const [vhdxOpen, setVhdxOpen] = useState(false)
  const [vhdxDir, setVhdxDir] = useState('')
  const [vhdxName, setVhdxName] = useState('data.vhdx')
  const [vhdxSize, setVhdxSize] = useState(16)
  const [creating, setCreating] = useState(false)
  const [gtOpen, setGtOpen] = useState(false)
  const [gtBusy, setGtBusy] = useState(false)
  const [gtHostUrl, setGtHostUrl] = useState('')
  const [gtScriptPath, setGtScriptPath] = useState('')
  const [checks, setChecks] = useState<ComponentCheck[] | null>(null)
  const [checking, setChecking] = useState(false)

  const refreshChecks = useCallback(async () => {
    setChecking(true)
    try {
      setChecks(await window.api.checkComponents())
    } catch {
      setChecks(null)
    } finally {
      setChecking(false)
    }
  }, [])

  // Check the installed/downloaded components once when the screen opens, so
  // outdated tools are visible without the user having to ask.
  useEffect(() => {
    void refreshChecks()
  }, [refreshChecks])

  async function prepareGuestTools(): Promise<void> {
    setGtBusy(true)
    try {
      const r = await window.api.prepareGuestToolsInstall()
      if (!r.ok) {
        toast(r.message, 'error')
        return
      }
      setGtHostUrl(r.hostUrl ?? '')
      setGtScriptPath(r.scriptPath ?? '')
      setGtOpen(true)
    } finally {
      setGtBusy(false)
    }
  }

  async function createVhdx(): Promise<void> {
    const name = vhdxName.trim().toLowerCase().endsWith('.vhdx') ? vhdxName.trim() : `${vhdxName.trim()}.vhdx`
    if (!vhdxDir || !name || name === '.vhdx') {
      toast('Choose a folder and a file name.', 'error')
      return
    }
    setCreating(true)
    try {
      const r = await window.api.createVhdx(`${vhdxDir}\\${name}`, vhdxSize)
      toast(r.message, r.ok ? 'success' : 'error')
      if (r.ok) setVhdxOpen(false)
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Downloads</h1>
          <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
            Everything the app needs, fetched for you. Downloads are stored in the app’s downloads folder and can be
            resumed if interrupted.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn-secondary" disabled={checking} onClick={() => void refreshChecks()}>
            {checking ? <Spinner size={14} /> : <RotateCw size={15} />} Check for updates
          </button>
          <button className="btn-secondary" onClick={() => void window.api.openDownloadsDir()}>
            <FolderOpen size={15} /> Open downloads folder
          </button>
        </div>
      </header>

      {checks && (
        <div
          className="rounded-lg border px-4 py-3 text-xs leading-relaxed"
          style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel)' }}
        >
          {checks.filter((c) => c.state === 'outdated').length === 0 ? (
            <span style={{ color: 'var(--a64-good)' }}>
              {checks.every((c) => c.state === 'current')
                ? 'All components are up to date.'
                : 'Downloaded components are up to date.'}
            </span>
          ) : (
            <div className="space-y-1">
              <strong style={{ color: 'var(--a64-warn)' }}>Updates available</strong>
              {checks
                .filter((c) => c.state === 'outdated')
                .map((c) => (
                  <div key={c.id} style={{ color: 'var(--a64-muted)' }}>
                    <span style={{ color: 'var(--a64-text)' }}>{c.title}</span> — {c.message}
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {host?.qemuInstalled && (
        <div className="flex items-center gap-3 rounded-lg border px-4 py-3 text-sm" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel)' }}>
          <Pill kind="good">QEMU installed</Pill>
          <span style={{ color: 'var(--a64-muted)' }}>
            {host.qemuVersion ?? 'QEMU'} detected at <code className="font-mono text-xs">{host.qemuPath}</code>
          </span>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {JOBS.map((j) => (
          <JobCard
            key={j.id}
            job={j}
            check={checks?.find((c) => c.id === j.id)}
            onChanged={() => void refreshChecks()}
          />
        ))}
        <div className="panel flex items-start gap-3 p-4 lg:col-span-2">
          <div className="text-xs leading-relaxed" style={{ color: 'var(--a64-muted)' }}>
            <strong style={{ color: 'var(--a64-text)' }}>Got stuck?</strong> You can download the same files manually:
            the QEMU installer from <code className="font-mono">qemu.weilnetz.de/w64/</code> and the Windows 11 ARM64 ISO
            from Microsoft’s <code className="font-mono">software-download/windows11arm64</code> page, then point to them
            in Settings or the VM form.
          </div>
        </div>
      </div>

      <Card
        title="Tools"
        action={
          <div className="flex gap-2">
            <button
              className="btn-secondary"
              onClick={async () => {
                const r = await window.api.saveMountScript()
                toast(r.message, r.ok ? 'success' : 'error')
                if (r.ok && r.path) void window.api.openFolder(r.path.slice(0, Math.max(r.path.lastIndexOf('\\'), r.path.lastIndexOf('/'))))
              }}
            >
              <TerminalSquare size={15} /> Save mount script
            </button>
            <button className="btn-secondary" onClick={() => setVhdxOpen(true)}>
              <HardDrive size={15} /> Create data VHDX
            </button>
            <button className="btn-secondary" disabled={gtBusy} onClick={() => void prepareGuestTools()}>
              {gtBusy ? <Spinner size={14} /> : <PackageCheck size={15} />} Install guest tools
            </button>
          </div>
        }
      >
        <p className="text-xs leading-relaxed" style={{ color: 'var(--a64-muted)' }}>
          Windows can’t read the VM’s qcow2 disk directly. For fast file exchange, create a <strong style={{ color: 'var(--a64-text)' }}>VHDX</strong>,
          attach it to a VM from the VM settings, and run <code className="font-mono">mount-disk.ps1</code> inside the guest (as
          Administrator) once. It gets formatted and mounted as a drive letter. When the VM is stopped, double-click the
          VHDX on the host — Windows Explorer mounts it natively, no extra tools.
        </p>
        <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--a64-muted)' }}>
          <strong style={{ color: 'var(--a64-text)' }}>Guest tools</strong> — after downloading the installer above, use{' '}
          <em>Install guest tools</em> to serve it to the running VM and get a ready-made script for inside Windows.
        </p>
      </Card>

      {gtOpen && (
        <Modal
          title="Install QEMU guest tools"
          onClose={() => setGtOpen(false)}
          width={560}
          footer={
            <>
              <button className="btn-ghost" onClick={() => setGtOpen(false)}>
                Close
              </button>
              {gtScriptPath && (
                <button
                  className="btn-secondary"
                  onClick={() => void window.api.openFolder(gtScriptPath.slice(0, Math.max(gtScriptPath.lastIndexOf('\\'), gtScriptPath.lastIndexOf('/'))))}
                >
                  <FolderOpen size={15} /> Show script
                </button>
              )}
            </>
          }
        >
          <div className="space-y-4 text-sm">
            <p style={{ color: 'var(--a64-muted)' }}>
              The installer is now served from the host to your VM over QEMU’s virtual network. With the VM running,
              do this <strong style={{ color: 'var(--a64-text)' }}>inside Windows</strong>:
            </p>
            <ol className="list-inside list-decimal space-y-2" style={{ color: 'var(--a64-muted)' }}>
              <li>
                Open an <strong style={{ color: 'var(--a64-text)' }}>Administrator</strong> PowerShell in the guest.
              </li>
              <li>
                Run{' '}
                <code className="font-mono text-xs">
                  powershell -ExecutionPolicy Bypass -File C:\Users\Public\install-guest-tools.ps1
                </code>{' '}
                — or copy the script from the host’s downloads folder into the VM and run it there.
              </li>
              <li>
                It downloads the installer from <code className="font-mono text-xs">{gtHostUrl || 'the host'}</code>, installs
                silently, and reboots when done.
              </li>
            </ol>
            <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
              Keep ARM64onX86 open while the guest downloads the file. You can install over and over; the guest agent
              also lets the host talk to the VM.
            </div>
          </div>
        </Modal>
      )}

      {vhdxOpen && (
        <Modal
          title="Create a data VHDX"
          onClose={() => setVhdxOpen(false)}
          width={520}
          footer={
            <>
              <button className="btn-ghost" onClick={() => setVhdxOpen(false)}>
                Cancel
              </button>
              <button className="btn-primary" disabled={creating} onClick={() => void createVhdx()}>
                {creating ? <Spinner size={14} /> : <HardDrive size={14} />} Create VHDX
              </button>
            </>
          }
        >
          <div className="space-y-4">
            <div>
              <label className="field-label">Folder</label>
              <div className="flex gap-2">
                <input className="field-input flex-1 font-mono text-xs" value={vhdxDir} onChange={(e) => setVhdxDir(e.target.value)} placeholder="Where to save the .vhdx" />
                <button className="btn-secondary shrink-0" onClick={async () => {
                  const p = await window.api.pickFolder('Choose a folder for the VHDX')
                  if (p) setVhdxDir(p)
                }}>
                  <FolderOpen size={15} /> Browse
                </button>
              </div>
            </div>
            <div>
              <label className="field-label">File name</label>
              <input className="field-input" value={vhdxName} onChange={(e) => setVhdxName(e.target.value)} />
            </div>
            <div>
              <label className="field-label">Size — {vhdxSize} GB</label>
              <input type="range" min={4} max={256} step={4} value={vhdxSize} onChange={(e) => setVhdxSize(Number(e.target.value))} className="w-full" />
              <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
                VHDX files grow as you use them; the size is the maximum.
              </p>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
