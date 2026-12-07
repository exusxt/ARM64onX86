import { useState, type ReactElement } from 'react'
import { Ban, Cpu, Download, FolderOpen, Loader2, ShieldOff, Zap } from 'lucide-react'
import type { HostInfo, WhpxResult } from '../../../shared/types'
import { useApp } from '../state'
import { Stat } from './Ui'

/**
 * The WHPX tile on the Dashboard. Two things have to be right before QEMU can
 * accelerate: the Windows feature (DISM, needs administrator rights and a
 * restart) and a QEMU build compiled with WHPX - the official installer has
 * none, qemu.weilnetz.de also publishes '-whpx' builds. The tile reports both
 * and offers each switch, instead of a state nobody can change from the app.
 */
export function WhpxStat({ host, onChanged }: { host: HostInfo | null; onChanged: () => void }): ReactElement {
  const { toast } = useApp()
  const [busy, setBusy] = useState<'feature' | 'download' | 'file' | null>(null)
  const state = host?.whpx
  // Unknown is reported as unknown: only DISM knows whether the feature is on.
  const featureEnabled = state?.managed ? state.featureEnabled : false
  const featureUnknown = state ? !state.managed : true
  const buildOk = state?.qemuSupportsWhpx ?? false
  const ready = featureEnabled && buildOk
  const color = ready ? 'var(--a64-good)' : featureUnknown && !buildOk ? 'var(--a64-bad)' : 'var(--a64-muted)'
  const label = ready ? 'ready' : !buildOk ? 'not usable' : featureEnabled ? 'feature on' : 'not enabled'

  async function run(kind: 'feature' | 'download' | 'file'): Promise<void> {
    setBusy(kind)
    try {
      const res: WhpxResult =
        kind === 'feature'
          ? featureEnabled
            ? await window.api.whpxUninstall()
            : await window.api.whpxInstall()
          : await window.api.whpxQemuBuild(kind)
      toast(res.message, res.ok ? 'success' : 'error')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setBusy(null)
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
          <div className="text-[11px] leading-snug">
            Windows feature: {featureUnknown ? 'unknown (needs this app elevated)' : featureEnabled ? 'enabled' : 'not enabled'}
          </div>
          <div className="text-[11px] leading-snug">
            QEMU build: {buildOk ? 'supports WHPX' : 'no WHPX support'}
          </div>
          {state?.note && <div className="text-[11px] leading-snug">{state.note}</div>}
          <button
            className="btn-secondary mt-1 w-full !py-1 text-xs"
            disabled={busy !== null || featureUnknown}
            onClick={() => void run('feature')}
            title={
              featureUnknown
                ? 'Restart ARM64onX86 as administrator to see and change the Windows feature'
                : featureEnabled
                  ? 'Disable the Windows hypervisor platform (needs administrator rights and a restart)'
                  : 'Enable the Windows hypervisor platform (needs administrator rights and a restart)'
            }
          >
            {busy === 'feature' ? (
              <Loader2 size={13} className="animate-spin" />
            ) : featureEnabled ? (
              <ShieldOff size={13} />
            ) : (
              <Zap size={13} />
            )}
            {busy === 'feature'
              ? 'Working…'
              : featureUnknown
                ? 'WHPX feature: unknown'
                : featureEnabled
                  ? 'Uninstall WHPX'
                  : 'Install WHPX (Optional)'}
          </button>
          {!buildOk && (
            <>
              <button
                className="btn-primary w-full !py-1 text-xs"
                disabled={busy !== null}
                onClick={() => void run('download')}
                title="qemu.weilnetz.de publishes QEMU builds with WHPX support; the official installer has none"
              >
                {busy === 'download' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                {busy === 'download' ? 'Installing…' : 'Install WHPX-enabled QEMU'}
              </button>
              <button
                className="btn-secondary w-full !py-1 text-xs"
                disabled={busy !== null}
                onClick={() => void run('file')}
                title="Pick a qemu-w64-setup-...-whpx.exe you downloaded yourself"
              >
                {busy === 'file' ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
                Use a WHPX build I downloaded
              </button>
            </>
          )}
          {!buildOk && state?.whpxBuildDownloaded && (
            <div className="text-[11px] leading-snug">The download folder already holds a WHPX build.</div>
          )}
          {buildOk && !featureEnabled && (
            <div className="flex items-start gap-1 text-[11px] leading-snug">
              <Ban size={11} className="mt-0.5 shrink-0" />
              <span>QEMU with WHPX is installed; the Windows feature still has to be enabled.</span>
            </div>
          )}
        </div>
      }
    />
  )
}
