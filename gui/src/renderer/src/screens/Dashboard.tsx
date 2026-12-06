import type { ReactElement } from 'react'
import { Cpu, Download, HardDrive, Loader2, MemoryStick, MonitorCog, Plus, ShieldCheck, Sparkles } from 'lucide-react'
import { useApp } from '../state'
import { Card, Pill, Stat } from '../components/Ui'
import { StartVmButton } from '../components/StartVmButton'

export default function Dashboard(): ReactElement {
  const { host, vms, running, config, setup, setupBusy, runSetup, refreshHost, setScreen, setCreateVmOpen } = useApp()

  const readyVms = vms.filter((v) => v.diskCreated)
  const hasWindowsVm = vms.some((v) => v.os === 'windows11-arm64' && v.diskCreated)
  // Setup is offered until the app has everything it needs to boot Windows.
  const needsSetup = !host?.qemuInstalled || !hasWindowsVm || !config?.win11IsoPath

  return (
    <div className="mx-auto max-w-5xl space-y-6">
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
            <button className="btn-primary" disabled={setupBusy} onClick={() => void runSetup()}>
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
          {setupBusy && (
            <div className="mt-4 space-y-2">
              <div className="h-2 w-full overflow-hidden rounded-full" style={{ background: 'var(--a64-panel2)' }}>
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${Math.round((setup.progress ?? 0) * 100)}%`, background: 'var(--a64-accent)' }}
                />
              </div>
              <p className="text-xs" style={{ color: 'var(--a64-muted)' }}>
                {setup.message}
              </p>
            </div>
          )}
          {setup.phase === 'error' && !setupBusy && (
            <p className="mt-3 text-xs" style={{ color: 'var(--a64-bad)' }}>
              {setup.message}
            </p>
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
              {host?.qemuVersion ?? 'not installed'}
            </span>
          }
          sub={host?.qemuInstalled ? (host.firmwarePath ? 'UEFI firmware found' : 'firmware missing') : undefined}
        />
        <Stat
          label="WHPX"
          value={
            <span style={{ color: host?.whpxAvailable ? 'var(--a64-good)' : 'var(--a64-muted)' }}>
              {host?.whpxAvailable ? 'available' : 'not enabled'}
            </span>
          }
          sub="hardware acceleration"
        />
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
    </div>
  )
}
