import { lazy, Suspense } from 'react'
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom'
import Layout from './components/Layout'
import ErrorBoundary from './components/ErrorBoundary'
import { ToastProvider } from './components/Toast'
import { PageSkeleton } from './components/ui'

const DashboardPage = lazy(() => import('./pages/DashboardPage'))
const MonitorPage = lazy(() => import('./pages/MonitorPage'))
const LivePage = lazy(() => import('./pages/LivePage'))
const SessionPage = lazy(() => import('./pages/SessionPage'))
const HistoryPage = lazy(() => import('./pages/HistoryPage'))
const ScenariosPage = lazy(() => import('./pages/ScenariosPage'))
const SignalPage = lazy(() => import('./pages/SignalPage'))
const SignalHistoryPage = lazy(() => import('./pages/SignalHistoryPage'))
const ModelPage = lazy(() => import('./pages/ModelPage'))
// Owned by the 3D simulation module (src/pages/SimulationPage.jsx + src/simulation/*).
const SimulationPage = lazy(() => import('./pages/SimulationPage'))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'))

function Page({ children }) {
  const { pathname } = useLocation()
  return (
    <ErrorBoundary resetKey={pathname}>
      <Suspense fallback={<PageSkeleton label="Loading page…" />}>{children}</Suspense>
    </ErrorBoundary>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<Page><DashboardPage /></Page>} />
            <Route path="monitor" element={<Page><MonitorPage /></Page>} />
          <Route path="live" element={<Page><LivePage /></Page>} />
            <Route path="sessions/:id" element={<Page><SessionPage /></Page>} />
            <Route path="history" element={<Page><HistoryPage /></Page>} />
            <Route path="scenarios" element={<Page><ScenariosPage /></Page>} />
            <Route path="signal" element={<Page><SignalPage /></Page>} />
            <Route path="signal-history" element={<Page><SignalHistoryPage /></Page>} />
            <Route path="simulation" element={<Page><SimulationPage /></Page>} />
            <Route path="simulation/:runId" element={<Page><SimulationPage /></Page>} />
            <Route path="model" element={<Page><ModelPage /></Page>} />
            <Route path="*" element={<Page><NotFoundPage /></Page>} />
          </Route>
        </Routes>
      </ToastProvider>
    </BrowserRouter>
  )
}
