import type { ReactElement } from 'react'
import { LayoutDashboard, MonitorCog, Download, Terminal, Settings, Cpu, Monitor } from 'lucide-react'
import { useApp, type Screen } from '../state'

const NAV: Array<{ id: Screen; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'vms', label: 'Virtual Machines', icon: MonitorCog },
  { id: 'downloads', label: 'Downloads', icon: Download },
  { id: 'viewer', label: 'VM Viewer', icon: Monitor },
  { id: 'console', label: 'Console', icon: Terminal },
  { id: 'settings', label: 'Settings', icon: Settings }
]

export default function Sidebar(): ReactElement {
  const { screen, setScreen, host, running } = useApp()
  const runningCount = running.length

  return (
    <aside
      className="flex w-56 shrink-0 flex-col border-r"
      style={{ borderColor: 'var(--a64-border)', background: 'var(--a64-deep)' }}
    >
      <nav className="flex-1 space-y-1 p-3">
        {NAV.map((item) => {
          const Icon = item.icon
          const active = screen === item.id
          return (
            <button
              key={item.id}
              onClick={() => setScreen(item.id)}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors ${
                active ? 'text-slate-950' : 'text-a64-muted hover:bg-a64-panel2 hover:text-a64-text'
              }`}
              style={active ? { background: 'linear-gradient(135deg, var(--a64-accent), var(--a64-accent2))' } : undefined}
            >
              <Icon size={17} />
              <span className="flex-1 text-left">{item.label}</span>
              {item.id === 'vms' && runningCount > 0 && (
                <span className="chip" style={{ background: 'var(--a64-panel)', color: 'var(--a64-good)' }}>
                  {runningCount} running
                </span>
              )}
            </button>
          )
        })}
      </nav>

      <div className="border-t p-3" style={{ borderColor: 'var(--a64-border)' }}>
        <div className="panel-deep flex items-center gap-3 p-3">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
            style={{ background: 'var(--a64-panel2)' }}
          >
            <Cpu size={17} style={{ color: host?.qemuInstalled ? 'var(--a64-good)' : 'var(--a64-bad)' }} />
          </div>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold">
              {host?.qemuInstalled ? (host.qemuVersion ?? 'QEMU detected') : 'QEMU not installed'}
            </div>
            <div
              className="truncate text-[11px]"
              style={{ color: host?.qemuInstalled ? 'var(--a64-good)' : 'var(--a64-bad)' }}
            >
              {host?.qemuInstalled ? (host.firmwarePath ? 'UEFI firmware ready' : 'Firmware missing') : 'Install QEMU first'}
            </div>
          </div>
        </div>
      </div>
    </aside>
  )
}
