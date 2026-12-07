import { useEffect, useState, type ReactElement } from 'react'
import { FolderOpen, Copy } from 'lucide-react'
import type { OsPreset, VmConfig } from '../../../shared/types'
import {
  DISK_INTERFACE_LABELS,
  DISPLAY_LABELS,
  GPU_LABELS,
  NET_LABELS,
  OS_PRESET_LABELS
} from '../../../shared/types'
import { Modal } from '../components/Ui'
import { useApp } from '../state'

const DISK_SIZES = [32, 64, 100, 128, 256]

/** Random password for the unattended local account (no ambiguous glyphs). */
function generatePassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = new Uint8Array(14)
  crypto.getRandomValues(bytes)
  let out = ''
  for (const b of bytes) out += chars[b % chars.length]
  return out + '!9'
}
const RAM_SIZES = [2048, 3072, 4096, 6144, 8192, 12288, 16384]
const CPU_COUNTS = [2, 4, 6, 8]

interface Props {
  vm: VmConfig | null
  onClose: () => void
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export default function VmForm({ vm, onClose }: Props): ReactElement {
  const { config, toast, refreshVms } = useApp()
  const editing = vm !== null
  const [name, setName] = useState(vm?.name ?? 'Windows 11 ARM64')
  const [os, setOs] = useState<OsPreset>(vm?.os ?? 'windows11-arm64')
  const [ramMb, setRamMb] = useState(vm?.ramMb ?? 4096)
  const [cpus, setCpus] = useState(vm?.cpus ?? 4)
  const [diskSizeGb, setDiskSizeGb] = useState(vm?.diskSizeGb ?? 64)
  const [diskPath, setDiskPath] = useState(vm?.diskPath ?? '')
  const [isoPath, setIsoPath] = useState<string | null>(vm?.isoPath ?? null)
  const [vhdxPath, setVhdxPath] = useState<string | null>(vm?.vhdxPath ?? null)
  const [vhdxInterface, setVhdxInterface] = useState(vm?.vhdxInterface ?? 'virtio')
  const [firmwarePath, setFirmwarePath] = useState<string | null>(vm?.firmwarePath ?? null)
  const [display, setDisplay] = useState(vm?.display ?? 'vnc')
  const [gpu, setGpu] = useState(vm?.gpu ?? 'ramfb')
  const [network, setNetwork] = useState(vm?.network ?? 'user')
  const [accel] = useState(vm?.accel ?? 'auto')
  const [diskInterface, setDiskInterface] = useState(vm?.diskInterface ?? 'usb')
  const [unattended, setUnattended] = useState<boolean>(vm?.unattended ?? (os === 'windows11-arm64'))
  // Which image of sources\install.wim Setup applies. 6 is Windows 11 Pro on
  // the official multi-edition ARM64 ISO; single-edition media only have 1.
  const [imageIndex, setImageIndex] = useState<number>(vm?.imageIndex ?? 6)
  const [installed, setInstalled] = useState<boolean>(vm?.installed === true)
  const unattendUser = vm?.unattendUser ?? 'a64user'
  // Generated up front (not left blank) so the credentials shown in the form
  // are exactly the ones written into the answer file.
  const [unattendPassword] = useState(() => vm?.unattendPassword ?? generatePassword())
  const [extraArgs, setExtraArgs] = useState(vm?.extraArgs ?? '')
  const [busy, setBusy] = useState(false)

  const slug = name.trim().replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'vm'
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const autoDiskPath = `${config?.defaultVmDir ?? ''}\\${slug}-${stamp}.qcow2`

  // Automatic setup only makes sense for Windows guests.
  useEffect(() => {
    if (os !== 'windows11-arm64') setUnattended(false)
  }, [os])

  async function pickIso(): Promise<void> {
    const p = await window.api.pickFile({
      title: 'Choose a Windows install ISO',
      filters: [{ name: 'ISO images', extensions: ['iso'] }]
    })
    if (p) setIsoPath(p)
  }

  async function save(): Promise<void> {
    if (!name.trim()) {
      toast('Please give the VM a name.', 'error')
      return
    }
    setBusy(true)
    const base: VmConfig = editing
      ? {
          ...vm!,
          name: name.trim(),
          os,
          ramMb,
          cpus,
          diskSizeGb,
          diskPath: diskPath.trim() || autoDiskPath,
          isoPath,
          vhdxPath,
          vhdxInterface,
          firmwarePath,
          display,
          gpu,
          network,
          accel,
          diskInterface,
          unattended,
          imageIndex,
          unattendUser: unattendUser.trim() || 'a64user',
          unattendPassword,
          installed,
          extraArgs
        }
      : {
          id: newId(),
          name: name.trim(),
          os,
          ramMb,
          cpus,
          diskPath: diskPath.trim() || autoDiskPath,
          diskSizeGb,
          diskCreated: false,
          isoPath,
          vhdxPath,
          vhdxInterface,
          firmwarePath,
          display,
          gpu,
          network,
          accel,
          diskInterface,
          unattended,
          imageIndex,
          unattendUser: unattendUser.trim() || 'a64user',
          unattendPassword,
          installed: false,
          extraArgs,
          createdAt: new Date().toISOString()
        }
    try {
      const res = editing ? await window.api.saveVm(base) : await window.api.createVm(base)
      if (!res.ok) toast(res.message, 'error')
      else {
        toast(res.message, 'success')
        await refreshVms()
        onClose()
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={editing ? `Edit ${vm!.name}` : 'New virtual machine'}
      onClose={onClose}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Working…' : editing ? 'Save changes' : 'Create VM'}
          </button>
        </>
      }
      width={760}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="field-label">Name</label>
          <input className="field-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Windows 11 ARM64" />
        </div>

        <div>
          <label className="field-label">Operating system</label>
          <select className="field-input" value={os} onChange={(e) => setOs(e.target.value as OsPreset)}>
            {Object.entries(OS_PRESET_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label">Disk size</label>
          <select className="field-input" value={diskSizeGb} onChange={(e) => setDiskSizeGb(Number(e.target.value))}>
            {DISK_SIZES.map((s) => (
              <option key={s} value={s}>
                {s} GB
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="field-label">
            Memory — {ramMb} MB
          </label>
          <input type="range" min={1024} max={16384} step={512} value={ramMb} onChange={(e) => setRamMb(Number(e.target.value))} className="w-full" />
          <div className="mt-1 flex flex-wrap gap-1.5">
            {RAM_SIZES.map((r) => (
              <button key={r} className="btn-ghost !px-2 !py-0.5 text-xs" onClick={() => setRamMb(r)}>
                {r / 1024} GB
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="field-label">
            CPU cores — {cpus}
          </label>
          <input type="range" min={1} max={16} step={1} value={cpus} onChange={(e) => setCpus(Number(e.target.value))} className="w-full" />
          <div className="mt-1 flex flex-wrap gap-1.5">
            {CPU_COUNTS.map((c) => (
              <button key={c} className="btn-ghost !px-2 !py-0.5 text-xs" onClick={() => setCpus(c)}>
                {c}
              </button>
            ))}
          </div>
        </div>

        <div className="sm:col-span-2">
          <label className="field-label">Virtual disk file</label>
          <div className="flex gap-2">
            <input
              className="field-input flex-1"
              value={diskPath || autoDiskPath}
              onChange={(e) => setDiskPath(e.target.value)}
              placeholder={autoDiskPath}
            />
            <button
              className="btn-secondary shrink-0"
              onClick={async () => {
                const p = await window.api.pickFolder('Choose a folder for the virtual disk')
                if (p) setDiskPath(`${p}\\${slug}-${stamp}.qcow2`)
              }}
            >
              <FolderOpen size={15} /> Choose
            </button>
          </div>
          <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
            A qcow2 disk is created when you save. If the file already exists it is used as-is.
          </p>
        </div>

        <div className="sm:col-span-2">
          <label className="field-label">Windows install ISO</label>
          <div className="flex gap-2">
            <input className="field-input flex-1" value={isoPath ?? ''} onChange={(e) => setIsoPath(e.target.value || null)} placeholder="Optional — attach a Windows 11 ARM64 ISO" />
            <button className="btn-secondary shrink-0" onClick={() => void pickIso()}>
              <FolderOpen size={15} /> Browse
            </button>
            {isoPath && (
              <button className="btn-ghost shrink-0" onClick={() => setIsoPath(null)}>
                Clear
              </button>
            )}
          </div>
          <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
            Downloaded ISOs land in the Downloads screen’s folder; browse there if the app does not detect it.
          </p>
        </div>

        <div className="sm:col-span-2">
          <label className="field-label">Additional data VHDX (optional)</label>
          <div className="flex gap-2">
            <input className="field-input flex-1" value={vhdxPath ?? ''} onChange={(e) => setVhdxPath(e.target.value || null)} placeholder="Attach a provisioned VHDX as a second disk" />
            <button className="btn-secondary shrink-0" onClick={async () => {
              const p = await window.api.pickFile({ title: 'Choose a VHDX image', filters: [{ name: 'VHDX disk images', extensions: ['vhdx'] }] })
              if (p) setVhdxPath(p)
            }}>
              <FolderOpen size={15} /> Browse
            </button>
            {vhdxPath && (
              <button className="btn-ghost shrink-0" onClick={() => setVhdxPath(null)}>
                Clear
              </button>
            )}
          </div>
          <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
            Create one from the Downloads screen. Inside Windows, run <code className="font-mono">mount-disk.ps1</code> to
            format it; on the host, double-click the VHDX to read the files.
          </p>
          <div className="mt-2">
            <label className="field-label">VHDX interface</label>
            <select className="field-input" value={vhdxInterface} onChange={(e) => setVhdxInterface(e.target.value as typeof vhdxInterface)}>
              {Object.entries(DISK_INTERFACE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label className="field-label">Display</label>
          <select className="field-input" value={display} onChange={(e) => setDisplay(e.target.value as typeof display)}>
            {Object.entries(DISPLAY_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label">Network</label>
          <select className="field-input" value={network} onChange={(e) => setNetwork(e.target.value as typeof network)}>
            {Object.entries(NET_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="field-label">Acceleration</label>
          <p className="text-sm" style={{ color: 'var(--a64-muted)' }}>
            TCG (multi-threaded emulation). Hardware virtualisation cannot host an ARM64 guest on an x86 PC, so this VM
            is always emulated.
          </p>
        </div>

        <div>
          <label className="field-label">Display adapter</label>
          <select className="field-input" value={gpu} onChange={(e) => setGpu(e.target.value as typeof gpu)}>
            {Object.entries(GPU_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs" style={{ color: 'var(--a64-muted)' }}>
            {gpu === 'virtio-gpu'
              ? 'Full resolution once Windows has run the guest tools (virtual GPU driver). Until then the console can stay black - keep a VM on ramfb while Windows installs.'
              : 'Driverless 1024x768 framebuffer: the console is never black, but text is not at native resolution.'}
          </p>
        </div>

        <div>
          <label className="field-label">Disk interface</label>
          <select className="field-input" value={diskInterface} onChange={(e) => setDiskInterface(e.target.value as typeof diskInterface)}>
            {Object.entries(DISK_INTERFACE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>

        {editing && os === 'windows11-arm64' && (
          <label className="flex items-start gap-2 text-sm sm:col-span-2" style={{ color: 'var(--a64-muted)' }}>
            <input type="checkbox" className="mt-1" checked={installed} onChange={(e) => setInstalled(e.target.checked)} />
            <span>
              <span className="font-semibold" style={{ color: 'var(--a64-fg)' }}>
                Windows is already installed
              </span>{' '}
              — boot from the virtual disk instead of the install ISO. This is set automatically after Setup restarts.
            </span>
          </label>
        )}

        {os === 'windows11-arm64' && (
          <div className="sm:col-span-2">
            <label className="field-label">Automatic setup</label>
            <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5" style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-panel2)' }}>
              <div>
                <div className="text-sm font-semibold">Fully automatic Windows install</div>
                <div className="text-xs" style={{ color: 'var(--a64-muted)' }}>
                  Setup partitions the disk, creates a local account and installs the QEMU guest tools — no typing inside
                  Windows.
                </div>
              </div>
              <button
                className="relative h-6 w-11 shrink-0 rounded-full"
                style={{ background: unattended ? 'var(--a64-accent)' : 'var(--a64-panel2)', border: '1px solid var(--a64-border)' }}
                onClick={() => setUnattended((v) => !v)}
                title={unattended ? 'Automatic setup is on' : 'Automatic setup is off'}
              >
                <span
                  className="absolute top-0.5 rounded-full bg-white transition-all"
                  style={{ left: unattended ? 'calc(100% - 20px)' : '2px', width: 18, height: 18 }}
                />
              </button>
            </div>
            {unattended && (
              <div className="mt-2 flex items-center gap-2 text-xs" style={{ color: 'var(--a64-muted)' }}>
                <label className="shrink-0" htmlFor="vm-image-index">
                  Edition (install.wim index)
                </label>
                <input
                  id="vm-image-index"
                  type="number"
                  min={1}
                  max={30}
                  className="field-input w-20"
                  value={imageIndex}
                  onChange={(e) => setImageIndex(Math.max(1, Math.min(30, Number(e.target.value) || 6)))}
                />
                <span>6 = Windows 11 Pro on the official multi-edition ISO, 1 = a single-edition image.</span>
              </div>
            )}
            {unattended && (
              <p className="mt-1.5 text-xs" style={{ color: 'var(--a64-muted)' }}>
                Account:{' '}
                <code className="font-mono">{unattendUser}</code> /{' '}
                <code className="font-mono">{unattendPassword}</code>{' '}
                <button
                  className="inline-flex items-center gap-1 align-middle"
                  style={{ color: 'var(--a64-accent)' }}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(`${unattendUser}\n${unattendPassword}`)
                      toast('Credentials copied to clipboard', 'success')
                    } catch {
                      toast('Could not copy to clipboard', 'error')
                    }
                  }}
                >
                  <Copy size={12} /> Copy
                </button>
              </p>
            )}
          </div>
        )}

        <div className="sm:col-span-2">
          <label className="field-label">UEFI firmware (optional — leave empty for auto-detect)</label>
          <div className="flex gap-2">
            <input className="field-input flex-1" value={firmwarePath ?? ''} onChange={(e) => setFirmwarePath(e.target.value || null)} placeholder="edk2-aarch64-code.fd from your QEMU install" />
            <button
              className="btn-secondary shrink-0"
              onClick={async () => {
                const p = await window.api.pickFile({ title: 'Choose the ARM64 UEFI firmware', filters: [{ name: 'Firmware', extensions: ['fd'] }] })
                if (p) setFirmwarePath(p)
              }}
            >
              <FolderOpen size={15} /> Browse
            </button>
          </div>
        </div>

        <div className="sm:col-span-2">
          <label className="field-label">Extra QEMU arguments (one per line)</label>
          <textarea className="field-input font-mono" rows={3} value={extraArgs} onChange={(e) => setExtraArgs(e.target.value)} placeholder="-device nec-usb-xhci&#10;-vga virtio" />
        </div>
      </div>
    </Modal>
  )
}
