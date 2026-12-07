import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { AppConfig, HostInfo, RunningVm, SetupEvent, VmConfig } from '../../shared/types'

export type Screen = 'dashboard' | 'vms' | 'downloads' | 'viewer' | 'console' | 'settings'

interface Toast {
  id: number
  kind: 'info' | 'error' | 'success'
  message: string
}

interface AppState {
  screen: Screen
  setScreen: (s: Screen) => void
  config: AppConfig | null
  host: HostInfo | null
  vms: VmConfig[]
  running: RunningVm[]
  refresh: () => Promise<void>
  refreshHost: () => Promise<void>
  refreshVms: () => Promise<void>
  refreshRunning: () => Promise<void>
  createVmOpen: boolean
  setCreateVmOpen: (open: boolean) => void
  /** Progress of the one-click Windows setup flow. */
  setup: SetupEvent
  /** Timestamped lines of the running setup flow, newest last. */
  setupLog: string[]
  setupBusy: boolean
  runSetup: (options?: { whpxEnabled?: boolean }) => Promise<void>
  toast: (message: string, kind?: Toast['kind']) => void
  toasts: Toast[]
}

/** Phases during which the setup card stays open with live progress. */
const SETUP_BUSY_PHASES: SetupEvent['phase'][] = ['checking', 'qemu', 'iso', 'tools', 'vm', 'starting', 'installing']

const AppContext = createContext<AppState | null>(null)

export function AppProvider({ children }: { children: ReactNode }): ReactElement {
  const [screen, setScreen] = useState<Screen>('dashboard')
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [host, setHost] = useState<HostInfo | null>(null)
  const [vms, setVms] = useState<VmConfig[]>([])
  const [running, setRunning] = useState<RunningVm[]>([])
  const [createVmOpen, setCreateVmOpen] = useState(false)
  const [setup, setSetup] = useState<SetupEvent>({ phase: 'idle', message: '', progress: null, vmId: null })
  const [setupLog, setSetupLog] = useState<string[]>([])
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastId = useRef(0)

  const refreshHost = useCallback(async () => {
    try {
      setHost(await window.api.detectQemu())
    } catch {
      // Detection asks Windows / DISM and can fail; never leave the promise
      // unhandled, the next refresh retries.
    }
  }, [])

  const refreshVms = useCallback(async () => {
    try {
      setVms(await window.api.listVms())
    } catch {
      // Transient IPC failure: keep the list that is shown.
    }
  }, [])

  const refreshRunning = useCallback(async () => {
    try {
      setRunning(await window.api.runningVms())
    } catch {
      // Transient IPC failure: keep the list that is shown.
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      setConfig(await window.api.config())
    } catch {
      // Keep the previous config when the main process is busy.
    }
    await Promise.all([refreshHost(), refreshVms(), refreshRunning()])
  }, [refreshHost, refreshVms, refreshRunning])

  const toast = useCallback((message: string, kind: Toast['kind'] = 'info') => {
    const id = ++toastId.current
    setToasts((t) => [...t, { id, kind, message }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000)
  }, [])

  const runSetup = useCallback(
    async (options?: { whpxEnabled?: boolean }) => {
      const res = await window.api.runSetup(options)
      if (!res.ok) toast(res.message, 'error')
    },
    [toast]
  )

  useEffect(() => {
    void refresh()
    void window.api.setupStatus().then(setSetup)
    // The main process sends this after QEMU is installed or updated, so the
    // Dashboard stops reporting "not installed"/"firmware missing" without a
    // manual re-detect or an app restart.
    const offHost = window.api.onHostChanged(() => {
      void refreshHost()
    })
    const offQemu = window.api.onQemuEvent((ev) => {
      void refreshRunning()
      if (ev.type === 'error' && ev.message) toast(ev.message, 'error')
      // The install state changed (or a VM started/stopped): reload the list.
      if (ev.type === 'installed' || ev.type === 'started' || ev.type === 'stopped') void refreshVms()
      // The unattended install of the drivers + guest tools is done: say so,
      // since the user is not supposed to do anything else.
      if (ev.type === 'guestAgent' && ev.message) toast(ev.message, 'success')
    })
    const offSetup = window.api.onSetupEvent((ev) => {
      setSetup(ev)
      // Text log of the flow: a new line per step, the running download line is
      // rewritten in place so byte/speed updates do not flood the list.
      if (ev.message) {
        const clock = new Date().toLocaleTimeString([], { hour12: false })
        const line = `${clock}  ${ev.message}${ev.detail ? ` — ${ev.detail}` : ''}`
        setSetupLog((log) => {
          const previous = log[log.length - 1] ?? ''
          if (ev.phase === 'checking') return [line]
          if (previous.includes(ev.message)) return [...log.slice(0, -1), line]
          return [...log.slice(-200), line]
        })
      }
      if (ev.phase === 'done') {
        void refreshVms()
        void refreshRunning()
        toast(ev.message, 'success')
      } else if (ev.phase === 'installing') {
        // Setup is running inside the VM for many minutes: show it.
        if (ev.vmId) setScreen('viewer')
      } else if (ev.phase === 'error' && ev.message) {
        toast(ev.message, 'error')
      }
    })
    return () => {
      offHost()
      offQemu()
      offSetup()
    }
  }, [refresh, refreshHost, refreshVms, refreshRunning, toast])

  const value = useMemo<AppState>(
    () => ({
      screen,
      setScreen,
      config,
      host,
      vms,
      running,
      refresh,
      refreshHost,
      refreshVms,
      refreshRunning,
      createVmOpen,
      setCreateVmOpen,
      setup,
      setupLog,
      setupBusy: SETUP_BUSY_PHASES.includes(setup.phase),
      runSetup,
      toast,
      toasts
    }),
    [screen, config, host, vms, running, refresh, refreshHost, refreshVms, refreshRunning, createVmOpen, setup, setupLog, runSetup, toast, toasts]
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp(): AppState {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>.')
  return ctx
}
