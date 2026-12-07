import { useState, type ReactElement } from 'react'
import { Cpu, Loader2, ShieldOff, Zap } from 'lucide-react'
import type { HostInfo, WhpxResult } from '../../../shared/types'
import { useApp } from '../state'
import { Stat } from './Ui'

/**
 * The WHPX tile on the Dashboard. WHPX is the Windows optional feature QEMU
 * needs for '-accel whpx', so the tile offers both directions of the switch
 * instead of only reporting a state nobody can change from the app.
 */
export function WhpxStat({ host, onChanged }: { host: HostInfo | null; onChanged: () => void }): ReactElement {
  const { toast } = useApp()
  const [busy, setBusy] = useState(false)
  const state = host?.whpx
  // Without a real report from Windows, 'not enabled' would be a guess.
  const enabled = state ? state.featureEnabled : Boolean(host?.whpxAvailable)
  const label = enabled ? 'available' : host?.qemuInstalled ? 'not enabled' : 'off'
  const color = enabled ? 'var(--a64-good)' : host?.qemuInstalled ? 'var(--a64-muted)' : 'var(--a64-muted)'

  async function toggle(): Promise<void> {
    setBusy(true)
    try {
      const res: WhpxResult = enabled ? await window.api.whpxUninstall() : await window.api.whpxInstall()
      toast(res.message, res.ok ? 'success' : 'error')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setBusy(false)
      onChanged()
    }
  }

  return (
    <Stat
      label="WHPX"
      value={
        <span className="flex items-center gap-2" style={{ color }}>
          <Cpu size={16} />
          {label}
        </span>
      }
      sub={
        <div className="space-y-1.5">
          <div>hardware acceleration (optional)</div>
          {state?.note && <div className="text-[11px] leading-snug">{state.note}</div>}
          <button
            className="btn-secondary mt-1 w-full !py-1 text-xs"
            disabled={busy}
            onClick={() => void toggle()}
            title={
              enabled
                ? 'Disable the Windows hypervisor platform (needs administrator rights and a restart)'
                : 'Enable the Windows hypervisor platform so QEMU can use hardware acceleration (needs administrator rights and a restart)'
            }
          >
            {busy ? (
              <Loader2 size={13} className="animate-spin" />
            ) : enabled ? (
              <ShieldOff size={13} />
            ) : (
              <Zap size={13} />
            )}
            {busy ? 'Working…' : enabled ? 'Uninstall WHPX' : 'Install WHPX (Optional)'}
          </button>
        </div>
      }
    />
  )
}
