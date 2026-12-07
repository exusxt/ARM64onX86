import { useState, type ReactElement } from 'react'
import { FolderOpen, HardDrive, Pencil, Plus, Square, Trash2 } from 'lucide-react'
import type { VmConfig } from '../../../shared/types'
import { OS_PRESET_LABELS } from '../../../shared/types'
import { Card, Pill, Spinner } from '../components/Ui'
import { StartVmButton } from '../components/StartVmButton'
import { useApp } from '../state'
import { accelLabel } from '../shared/accel'
import VmForm from './VmForm'

export default function Vms(): ReactElement {
  const { vms, running, refreshVms, refreshRunning, toast, setCreateVmOpen, config } = useApp()
  const [editVm, setEditVm] = useState<VmConfig | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const runningIds = new Set(running.map((r) => r.id))

  // What QEMU will actually use: the app-wide WHPX switch decides 'auto'.
  const showAccel = (vm: VmConfig): string => accelLabel(vm.accel, config?.whpxEnabled ?? false)

  async function stop(vm: VmConfig): Promise<void> {
    setBusyId(vm.id)
    try {
      const r = await window.api.stopVm(vm.id)
      toast(r.message, r.ok ? 'success' : 'error')
      await refreshRunning()
    } finally {
      setBusyId(null)
    }
  }

  async function createDisk(vm: VmConfig): Promise<void> {
    setBusyId(vm.id)
    try {
      const r = await window.api.createDisk(vm)
      toast(r.message, r.ok ? 'success' : 'error')
      await refreshVms()
    } finally {
      setBusyId(null)
    }
  }

  async function remove(vm: VmConfig): Promise<void> {
    const withDisk = vm.diskCreated
      ? confirm(`Delete the virtual disk file for ${vm.name} too?\n\n${vm.diskPath}\n\nThis cannot be undone.`)
      : false
    const r = await window.api.deleteVm(vm.id, { deleteDisk: withDisk })
    toast(r.message, r.ok ? 'success' : 'error')
    await refreshVms()
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Virtual machines</h1>
          <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
            Create, edit and boot ARM64 guests. Each VM has its own virtual disk.
          </p>
        </div>
        <button className="btn-primary" onClick={() => setCreateVmOpen(true)}>
          <Plus size={15} /> New VM
        </button>
      </header>

      {vms.length === 0 ? (
        <Card>
          <div className="py-14 text-center">
            <HardDrive size={40} className="mx-auto mb-4 opacity-30" />
            <p className="text-lg font-semibold">No virtual machines yet</p>
            <p className="mt-1 text-sm" style={{ color: 'var(--a64-muted)' }}>
              Create one and it will appear here.
            </p>
            <button className="btn-primary mt-5" onClick={() => setCreateVmOpen(true)}>
              <Plus size={15} /> Create your first VM
            </button>
          </div>
        </Card>
      ) : (
        <ul className="space-y-3">
          {vms.map((vm) => {
            const isRunning = runningIds.has(vm.id)
            const isBusy = busyId === vm.id
            return (
              <li key={vm.id} className="panel p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-base font-semibold">{vm.name}</span>
                      {isRunning ? <Pill kind="good">running</Pill> : <Pill kind="muted">stopped</Pill>}
                      <Pill kind="accent">{OS_PRESET_LABELS[vm.os]}</Pill>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
                      <span>{vm.ramMb} MB RAM</span>
                      <span>{vm.cpus} CPUs</span>
                      <span>{vm.diskSizeGb} GB disk</span>
                      <span>{vm.display}</span>
                      <span>{showAccel(vm)}</span>
                      <span className="max-w-[420px] truncate" title={vm.diskPath}>
                        {vm.diskPath}
                      </span>
                    </div>
                    {vm.isoPath && (
                      <div className="mt-1 truncate text-xs" style={{ color: 'var(--a64-muted)' }}>
                        ISO: {vm.isoPath}
                      </div>
                    )}
                    {!vm.diskCreated && (
                      <div className="mt-2">
                        <Pill kind="warn">no disk yet</Pill>
                      </div>
                    )}
                    {!vm.isoPath && config?.win11IsoPath && (
                      <div className="mt-2">
                        <Pill kind="accent">boots the Windows ISO downloaded in the Downloads screen</Pill>
                      </div>
                    )}
                    {!vm.isoPath && !config?.win11IsoPath && (
                      <div className="mt-2">
                        <Pill kind="warn">no OS image — download a Windows 11 ISO or attach one in Edit</Pill>
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {!vm.diskCreated && (
                      <button className="btn-secondary" disabled={isBusy} onClick={() => void createDisk(vm)}>
                        {isBusy ? <Spinner size={13} /> : <HardDrive size={14} />} Create disk
                      </button>
                    )}
                    {isRunning ? (
                      <button className="btn-danger" disabled={isBusy} onClick={() => void stop(vm)}>
                        <Square size={13} /> Stop
                      </button>
                    ) : (
                      <span className="inline-flex">
                        <StartVmButton vm={vm} />
                      </span>
                    )}
                    <button className="btn-secondary" onClick={() => setEditVm(vm)}>
                      <Pencil size={14} /> Edit
                    </button>
                    <button
                      className="btn-secondary"
                      title="Open the VM folder"
                      onClick={() => {
                        const dir = vm.diskPath.slice(0, Math.max(vm.diskPath.lastIndexOf('\\'), vm.diskPath.lastIndexOf('/')))
                        void window.api.openFolder(dir || '.')
                      }}
                    >
                      <FolderOpen size={14} />
                    </button>
                    <button className="btn-danger" onClick={() => void remove(vm)}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {editVm && <VmForm vm={editVm} onClose={() => setEditVm(null)} />}
    </div>
  )
}
