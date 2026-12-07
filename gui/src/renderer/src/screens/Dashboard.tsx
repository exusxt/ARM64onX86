import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Check, Circle, Cpu, Download, HardDrive, Loader2, MemoryStick, MonitorCog, Plus, ShieldCheck, Sparkles } from 'lucide-react'
import type { SetupPhase } from '../../../shared/types'
import { useApp } from '../state'
import { Card, Modal, Pill, Stat } from '../components/Ui'
import { StartVmButton } from '../components/StartVmButton'
import { InstallGuide } from '../components/InstallGuide'
import { WhpxStat } from '../components/WhpxStat'

/** The steps of the one-click flow, in the order the main process runs them. */
const SETUP_STEPS: Array<{ phase: SetupPhase; label: string }> = [
  { phase: 'checking', label: 'Check QEMU, the Windows image and the VM library' },
  { phase: 'qemu', label: 'Install QEMU for Windows' },
  { phase: 'iso', label: 'Get the Windows 11 ARM64 ISO' },
  { phase: 'tools', label: 'Fetch the virtio drivers and QEMU guest tools' },
  { phase: 'vm', label: 'Create the virtual machine and its disk' },
  { phase: 'starting', label: 'Boot the unattended Windows Setup' },
  { phase: 'installing', label: 'Install Windows, the drivers and the guest tools' }
]

export default function Dashboard(): ReactElement {
  const { host, vms, running, config, setup, setupLog, setupBusy, runSetup, refreshHost, setScreen, setCreateVmOpen } = useApp()
  // The one-click flow starts by asking which accelerator to use, since that is
  // the one choice that is not the same for everybody.
  const [accelPrompt, setAccelPrompt] = useState(false)
  const [useWhpx, setUseWhpx] = useState(false)
  const [dontAsk, setDontAsk] = useState(false)
  const whpxInUse = config?.whpxEnabled === true
  function startSetup(whpxEnabled: boolean): void {
    setAccelPrompt(false)
    // The choice is the setup's, not the saved one: TCG must really mean TCG.
    void runSetup({ whpxEnabled })
  }
  function askAcceleration(): void {
    if (dontAsk) {
      startSetup(whpxInUse)
      return
    }
    setUseWhpx(whpxInUse)
    setAccelPrompt(true)
  }
  const logRef = useRef<HTMLDivElement | null>(null)
  const stepIndex = SETUP_STEPS.findIndex((s) => s.phase === setup.phase)
  // The bar tracks downloads; once they are done the later steps show as full.
  const percent =
    setup.phase === 'vm' || setup.phase === 'starting' || setup.phase === 'done'
      ? 100
      : Math.round((setup.progress ?? 0) * 100)

  // Keep the newest log line in view while the flow runs.
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [setupLog])

  const readyVms = vms.filter((v) => v.diskCreated)
  const hasWindowsVm = vms.some((v) => v.os === 'windows11-arm64' && v.diskCreated)
  // Setup is offered until the app has everything it needs to boot Windows.
  const needsSetup = !host?.qemuInstalled || !hasWindowsVm || !config?.win11IsoPath

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      {accelPrompt && (
        <Modal
          title="Choose acceleration"
          width={600}
          onClose={() => setAccelPrompt(false)}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setAccelPrompt(false)}>
                Cancel
              </button>
              <button className="btn-primary" onClick={() => startSetup(useWhpx)}>
                Start setup
              </button>
            </>
          }
        >
          <p className="text-sm" style={{ color: 'var(--a64-muted)' }}>
            Windows 11 ARM64 is a different CPU architecture than this PC, so QEMU normally has to translate every
            instruction (TCG). The Windows Hypervisor Platform (WHPX) can hand part of that to Windows, which is faster
            on some machines — and slower or broken on others, especially inside another virtual machine.
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <button
              className="panel-deep p-4 text-left"
              style={{ borderColor: useWhpx ? 'var(--a64-accent)' : 'var(--a64-border)' }}
              onClick={() => setUseWhpx(false)}
            >
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Cpu size={15} /> TCG (recommended)
              </div>
              <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
                Pure emulation, multi-threaded. Works on every PC, including VMs. This is the default.
              </p>
            </button>
            <button
              className="panel-deep p-4 text-left"
              style={{ borderColor: useWhpx ? 'var(--a64-accent)' : 'var(--a64-border)' }}
              onClick={() => setUseWhpx(true)}
            >
              <div className="flex items-center gap-2 text-sm font-semibold">
                <ShieldCheck size={15} /> WHPX
              </div>
              <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
                Uses the Windows Hypervisor Platform. Needs WHPX to be installed (the Dashboard can do that) and an
                administrator restart. Faster on some bare-metal PCs, slower inside VMs.
              </p>
            </button>
          </div>
          {useWhpx && host?.whpx && !host.whpx.featureEnabled && (
            <p className="mt-3 text-xs" style={{ color: 'var(--a64-warn)' }}>
              WHPX does not look installed on this PC. Setup still runs, but the VM may fall back to TCG — you can
              install WHPX from the Dashboard tile.
            </p>
          )}
          <p className="mt-3 text-xs" style={{ color: 'var(--a64-muted)' }}>
            Setup will start Windows with {useWhpx ? 'WHPX' : 'TCG'}. The choice is saved as the default for this PC and
            can be changed later in Settings.
          </p>
          <label className="mt-3 flex items-center gap-2 text-xs" style={{ color: 'var(--a64-muted)' }}>
            <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
            Don&apos;t ask again this session (use the saved choice; change it in Settings)
          </label>
        </Modal>
      )}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Welcome to ARM64onX86</h1>
          <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
            Run Windows 11 ARM64 virtual machines on x86 Windows PCs with QEMU.
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn-secondary" onClick={() => setScreen('downloads')}>
            <Download size={15} /> Downloads
          </button>
          <button className="btn-primary" onClick={() => setCreateVmOpen(true)}>
            <Plus size={15} /> New VM
          </button>
        </div>
      </header>

      {needsSetup && (
        <Card
          title="Automatic setup"
          action={
            <button className="btn-primary" disabled={setupBusy} onClick={askAcceleration}>
              {setupBusy ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
              {setupBusy ? 'Setting up…' : 'Install Windows 11 ARM64 for me'}
            </button>
          }
        >
          <p className="text-sm" style={{ color: 'var(--a64-muted)' }}>
            One click does the whole first run: installs QEMU if it is missing, downloads the official Windows 11
            ARM64 image, creates a VM with a virtual disk, and boots the unattended install. No commands, no typing,
            no answer files to fill in.
          </p>
          {(setupBusy || setup.phase === 'error') && (
            <div className="mt-4 space-y-3">
              <div className="flex items-center gap-3">
                <div className="h-2 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--a64-panel2)' }}>
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${percent}%`,
                      background: setup.phase === 'error' ? 'var(--a64-bad)' : 'var(--a64-accent)'
                    }}
                  />
                </div>
                <span className="w-10 text-right text-xs tabular-nums" style={{ color: 'var(--a64-muted)' }}>
                  {percent}%
                </span>
              </div>

              <div>
                <p className="text-sm font-medium" style={{ color: setup.phase === 'error' ? 'var(--a64-bad)' : undefined }}>
                  {setup.message}
                </p>
                {setup.detail && (
                  <p className="mt-1 break-all text-xs" style={{ color: 'var(--a64-muted)' }}>
                    {setup.detail}
                  </p>
                )}
              </div>

              <ol className="space-y-1">
                {SETUP_STEPS.map((step, index) => {
                  const done = stepIndex > index || setup.phase === 'done'
                  const active = stepIndex === index && setup.phase !== 'done'
                  const color = done ? 'var(--a64-good)' : active ? 'var(--a64-accent)' : 'var(--a64-muted)'
                  return (
                    <li key={step.phase} className="flex items-center gap-2 text-xs" style={{ color }}>
                      {done ? (
                        <Check size={13} />
                      ) : active ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <Circle size={13} />
                      )}
                      <span>{step.label}</span>
                    </li>
                  )
                })}
              </ol>

              {setupLog.length > 0 && (
                <div
                  ref={logRef}
                  className="max-h-36 space-y-0.5 overflow-auto rounded-lg border px-2 py-1.5 text-[11px] leading-5"
                  style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)', color: 'var(--a64-muted)' }}
                >
                  {setupLog.map((line, index) => (
                    <div key={index} className="whitespace-pre-wrap break-all font-mono">
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {!setupBusy && !needsSetup && (
            <p className="mt-3 text-xs" style={{ color: 'var(--a64-good)' }}>
              Everything is ready — start the VM and watch Windows install in the built-in viewer.
            </p>
          )}
        </Card>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Host CPU"
          value={host?.cpuName ? <span title={host.cpuName}>{host.cpuName}</span> : '—'}
          sub={host ? `${host.cpuCount} logical cores` : undefined}
        />
        <Stat label="Host RAM" value={host ? `${Math.round(host.totalRamMb / 1024)} GB` : '—'} sub="available to the host" />
        <Stat
          label="QEMU"
          value={
            <span style={{ color: host?.qemuInstalled ? 'var(--a64-good)' : 'var(--a64-bad)' }}>
              {host?.qemuInstalled ? (host.qemuVersion ?? 'detected') : 'not installed'}
            </span>
          }
          sub={host?.qemuInstalled ? (host.firmwarePath ? 'UEFI firmware found' : 'firmware missing') : undefined}
        />
        <WhpxStat host={host} onChanged={() => void refreshHost()} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Your virtual machines"
          action={
            <button className="btn-secondary" onClick={() => setScreen('vms')}>
              <MonitorCog size={15} /> Manage
            </button>
          }
        >
          {vms.length === 0 ? (
            <div className="py-8 text-center">
              <MonitorCog size={32} className="mx-auto mb-3 opacity-40" />
              <p className="text-sm" style={{ color: 'var(--a64-muted)' }}>
                No VMs yet. Create one to start.
              </p>
              <button className="btn-primary mt-4" onClick={() => setCreateVmOpen(true)}>
                <Plus size={15} /> Create a VM
              </button>
            </div>
          ) : (
            <ul className="space-y-2">
              {vms.slice(0, 5).map((vm) => {
                const isRunning = running.some((r) => r.id === vm.id)
                return (
                  <li
                    key={vm.id}
                    className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5"
                    style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold">{vm.name}</span>
                        {isRunning && <Pill kind="good">running</Pill>}
                      </div>
                      <div className="text-xs" style={{ color: 'var(--a64-muted)' }}>
                        {vm.ramMb} MB · {vm.cpus} CPUs · {vm.diskSizeGb} GB
                      </div>
                    </div>
                    <StartVmButton vm={vm} />
                  </li>
                )
              })}
            </ul>
          )}
        </Card>

        <Card
          title="Environment"
          action={
            <button className="btn-secondary" onClick={() => void refreshHost()}>
              <ShieldCheck size={15} /> Re-detect
            </button>
          }
        >
          <ul className="space-y-3 text-sm">
            <li className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2" style={{ color: 'var(--a64-muted)' }}>
                <Cpu size={15} /> qemu-system-aarch64.exe
              </span>
              <Pill kind={host?.qemuInstalled ? 'good' : 'bad'}>{host?.qemuInstalled ? 'detected' : 'missing'}</Pill>
            </li>
            <li className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2" style={{ color: 'var(--a64-muted)' }}>
                <HardDrive size={15} /> qemu-img.exe
              </span>
              <Pill kind="good">ships with QEMU</Pill>
            </li>
            <li className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2" style={{ color: 'var(--a64-muted)' }}>
                <MemoryStick size={15} /> ARM64 UEFI firmware
              </span>
              <Pill kind={host?.firmwarePath ? 'good' : 'bad'}>{host?.firmwarePath ? 'found' : 'missing'}</Pill>
            </li>
            {readyVms.length > 0 && (
              <li className="border-t pt-3 text-xs" style={{ borderColor: 'var(--a64-border)', color: 'var(--a64-muted)' }}>
                {readyVms.length} VM{readyVms.length === 1 ? '' : 's'} with a virtual disk ready to boot.
              </li>
            )}
          </ul>
        </Card>
      </div>

      <InstallGuide
        config={config}
        host={host}
        vms={vms}
        setup={setup}
        busy={setupBusy}
        onRun={askAcceleration}
        onOpenViewer={(vm) => {
          setScreen('viewer')
          void window.api.vncOpen(vm.id)
        }}
        onOpenDownloads={() => setScreen('downloads')}
        onOpenConsole={() => setScreen('console')}
        onRefresh={() => void refreshHost()}
      />
    </div>
  )
}