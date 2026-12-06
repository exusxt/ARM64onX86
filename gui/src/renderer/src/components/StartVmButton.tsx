import { useState, type ReactElement } from 'react'
import { Copy, Play, Rocket } from 'lucide-react'
import type { VmConfig } from '../../../shared/types'
import { Modal, Spinner } from '../components/Ui'
import { useApp } from '../state'

/**
 * Start button for a VM. A first boot with automatic setup asks for
 * confirmation (the install replaces the disk contents) and shows the account
 * credentials; every boot opens the embedded console so the guest appears in
 * the app window instead of a separate one. Booting is never gated behind a
 * guest-tools download: the answer-file ISO is built with or without it.
 */
export function StartVmButton({ vm, size = 14 }: { vm: VmConfig; size?: number }): ReactElement {
  const { toast, refreshRunning, setScreen } = useApp()
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [toolsMissing, setToolsMissing] = useState(false)

  async function boot(): Promise<boolean> {
    const r = await window.api.startVm(vm.id)
    toast(r.message, r.ok ? 'success' : 'error')
    if (r.ok) {
      await refreshRunning()
      // The embedded console lives in this window; without this the user would
      // have to find the Viewer by hand and a gtk window would pop up instead.
      if (vm.display === 'vnc') setScreen('viewer')
    }
    return r.ok
  }

  async function handleClick(): Promise<void> {
    if (!vm.unattended || vm.installed) {
      setBusy(true)
      try {
        await boot()
      } finally {
        setBusy(false)
      }
      return
    }
    const status = await window.api.downloadStatus()
    setToolsMissing(status['guest-tools']?.phase !== 'done')
    setOpen(true)
  }

  async function confirmStart(): Promise<void> {
    setOpen(false)
    setBusy(true)
    try {
      await boot()
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button className="btn-primary" disabled={busy} onClick={() => void handleClick()}>
        {busy ? <Spinner size={size} /> : <Play size={size} />} Start
      </button>

      {open && (
        <Modal
          title="Hands-free Windows install"
          onClose={() => setOpen(false)}
          width={580}
          footer={
            <>
              <button className="btn-ghost" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button className="btn-primary" onClick={() => void confirmStart()}>
                <Rocket size={14} /> Start automatic install
              </button>
            </>
          }
        >
          <div className="space-y-4 text-sm">
            <p style={{ color: 'var(--a64-muted)' }}>
              This VM installs Windows on its own. The first boot takes a while: Setup creates a partition, installs
              Windows, makes a local account and installs the QEMU guest tools, then reboots into a ready desktop. No
              product key is needed (Windows 11 Pro, unactivated).
            </p>
            <p className="text-xs" style={{ color: 'var(--a64-good)' }}>
              Nothing to type or click: the app presses the “Press any key to boot from CD” prompt for you and, when
              Setup restarts, switches the VM to boot from its virtual disk. The install then continues on its own.
            </p>
            <div className="rounded-lg border px-3 py-2" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
              <div className="text-[11px] font-medium uppercase tracking-wider" style={{ color: 'var(--a64-muted)' }}>
                Local account for this VM
              </div>
              <div className="mt-1 flex items-center gap-2">
                <span className="font-mono text-xs">
                  {vm.unattendUser} <span style={{ color: 'var(--a64-muted)' }}>/</span> {vm.unattendPassword}
                </span>
                <button
                  className="inline-flex items-center gap-1 text-[11px]"
                  style={{ color: 'var(--a64-accent)' }}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(`${vm.unattendUser}\n${vm.unattendPassword}`)
                      toast('Credentials copied to clipboard', 'success')
                    } catch {
                      toast('Could not copy to clipboard', 'error')
                    }
                  }}
                >
                  <Copy size={12} /> Copy
                </button>
              </div>
            </div>
            {toolsMissing && (
              <p className="text-xs" style={{ color: 'var(--a64-muted)' }}>
                The QEMU guest tools installer isn’t downloaded yet. The install still works — tools can be added later
                from the Downloads screen.
              </p>
            )}
            <p className="text-xs" style={{ color: 'var(--a64-muted)' }}>
              The console opens inside the app window. Keep ARM64onX86 open during the first boot; later boots go
              straight to the installed Windows desktop.
            </p>
          </div>
        </Modal>
      )}
    </>
  )
}
