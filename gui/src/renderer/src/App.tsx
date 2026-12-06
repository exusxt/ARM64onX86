import type { ReactElement } from 'react'
import { AppProvider, useApp } from './state'
import TitleBar from './components/TitleBar'
import Sidebar from './components/Sidebar'
import { Toasts } from './components/Ui'
import Dashboard from './screens/Dashboard'
import Vms from './screens/Vms'
import Downloads from './screens/Downloads'
import Viewer from './screens/Viewer'
import ConsoleScreen from './screens/Console'
import SettingsScreen from './screens/Settings'
import VmForm from './screens/VmForm'

function ScreenSwitch(): ReactElement {
  const { screen } = useApp()
  switch (screen) {
    case 'dashboard':
      return <Dashboard />
    case 'vms':
      return <Vms />
    case 'downloads':
      return <Downloads />
    case 'viewer':
      return <Viewer />
    case 'console':
      return <ConsoleScreen />
    case 'settings':
      return <SettingsScreen />
    default:
      return <Dashboard />
  }
}

function Shell(): ReactElement {
  const { createVmOpen, setCreateVmOpen } = useApp()
  return (
    <div className="flex h-full flex-col">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="min-w-0 flex-1 overflow-y-auto p-6">
          <ScreenSwitch />
        </main>
      </div>
      {createVmOpen && <VmForm vm={null} onClose={() => setCreateVmOpen(false)} />}
      <Toasts />
    </div>
  )
}

export default function App(): ReactElement {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  )
}
