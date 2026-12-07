import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import clsx from 'clsx'
import {
  Box,
  BrainCircuit,
  Cctv,
  ChartGantt,
  ChartLine,
  Database,
  FileSpreadsheet,
  LayoutDashboard,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  X,
} from 'lucide-react'
import { getHealth } from '../lib/api'
import { useApi, useInterval, useLocalStorage, useMediaQuery } from '../lib/hooks'
import { BrandMark, TrafficLightIcon } from './icons'
import { Dot } from './ui'

// ---------------------------------------------------------------------------
// Backend health context (polled every 20 s, shared by all pages)
// ---------------------------------------------------------------------------
const HealthContext = createContext({ health: null, error: null, loading: true, reload: () => {} })
export const useHealth = () => useContext(HealthContext)

const NAV = [
  {
    group: 'Monitoring',
    items: [
      { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
      { to: '/monitor', label: 'Video monitoring', icon: Cctv },
      { to: '/live', label: 'Live camera', icon: Cctv },
      { to: '/history', label: 'Traffic history', icon: ChartLine },
      { to: '/scenarios', label: 'Scenarios', icon: FileSpreadsheet },
    ],
  },
  {
    group: 'Signal control',
    items: [
      { to: '/signal', label: 'Adaptive control', icon: TrafficLightIcon },
      { to: '/signal-history', label: 'Signal history', icon: ChartGantt },
      { to: '/simulation', label: '3D simulation', icon: Box },
    ],
  },
  {
    group: 'Model',
    items: [{ to: '/model', label: 'Model & dataset', icon: BrainCircuit }],
  },
]

const TITLES = [
  ['/sessions/', 'Session analytics'],
  ['/monitor', 'Video monitoring'],
  ['/live', 'Live camera'],
  ['/history', 'Traffic history'],
  ['/scenarios', 'Scenarios'],
  ['/signal-history', 'Signal history'],
  ['/signal', 'Adaptive signal control'],
  ['/simulation', '3D simulation'],
  ['/model', 'Model & dataset'],
]

function useSectionTitle() {
  const { pathname } = useLocation()
  if (pathname === '/') return 'Dashboard'
  const hit = TITLES.find(([p]) => pathname.startsWith(p))
  return hit ? hit[1] : ''
}

function NavItem({ item, collapsed, onNavigate }) {
  const Icon = item.icon
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      title={collapsed ? item.label : undefined}
      className={({ isActive }) =>
        clsx(
          'focus-ring group relative flex items-center rounded-lg text-[0.9rem] font-medium',
          'transition-[background-color,color] duration-100',
          collapsed ? 'h-10 w-10 justify-center' : 'h-9.5 gap-3 px-3',
          isActive ? 'bg-slate-800/80 text-ink' : 'text-muted hover:bg-slate-800/40 hover:text-ink',
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && (
            <span
              aria-hidden
              className={clsx(
                'absolute rounded-full bg-go',
                collapsed ? 'left-0 top-1/2 h-5 w-[3px] -translate-y-1/2' : 'inset-y-2 left-0 w-[3px]',
              )}
              style={{ boxShadow: '0 0 10px rgba(34,197,94,0.65)' }}
            />
          )}
          <Icon size={18} strokeWidth={isActive ? 2.2 : 1.9} className="shrink-0" />
          {!collapsed && <span className="truncate">{item.label}</span>}
        </>
      )}
    </NavLink>
  )
}

function Sidebar({ collapsed: collapsedPref, onToggle, mobileOpen, onCloseMobile }) {
  const isDesktop = useMediaQuery('(min-width: 768px)')
  const collapsed = collapsedPref && isDesktop
  return (
    <>
      {mobileOpen && !isDesktop && (
        <div className="fixed inset-0 z-30 bg-black/60" onClick={onCloseMobile} aria-hidden />
      )}
      <aside
        className={clsx(
          'fixed inset-y-0 left-0 z-40 flex flex-col border-r border-line bg-[#0b1120]/95 backdrop-blur transition-[width,transform] duration-200',
          collapsed ? 'w-[68px]' : isDesktop ? 'w-[236px]' : 'w-[248px]',
          mobileOpen || isDesktop ? 'translate-x-0' : '-translate-x-full',
        )}
        aria-label="Main navigation"
      >
        <div className={clsx('flex h-16 items-center border-b border-line', collapsed ? 'justify-center' : 'gap-2.5 px-4')}>
          <BrandMark size={30} />
          {!collapsed && (
            <div className="min-w-0 leading-tight">
              <div className="font-display text-[1.06rem] font-semibold text-ink">Traffic AI Control</div>
              <div className="flex min-w-0 items-center gap-1.5 text-[0.72rem] text-faint">
                <span className="truncate">CNN monitoring & adaptive signals</span>
                <span className="shrink-0 rounded bg-slate-800/70 px-1 py-px text-[0.66rem] text-slate-300 tnum">v1.0</span>
              </div>
            </div>
          )}
          {!isDesktop && (
            <button
              type="button"
              className="focus-ring ml-auto rounded-md p-1.5 text-muted transition-colors duration-100 hover:text-ink"
              onClick={onCloseMobile}
              aria-label="Close navigation"
            >
              <X size={18} />
            </button>
          )}
        </div>

        <nav className={clsx('flex-1 overflow-y-auto py-4', collapsed ? 'px-3.5' : 'px-3')}>
          {NAV.map((g) => (
            <div key={g.group} className="mb-5">
              {collapsed ? (
                <div className="mx-auto mb-2 h-px w-6 bg-line" />
              ) : (
                <div className="mb-1.5 px-3 text-[0.72rem] font-medium text-faint">{g.group}</div>
              )}
              <div className="space-y-0.5">
                {g.items.map((it) => (
                  <NavItem key={it.to} item={it} collapsed={collapsed} onNavigate={onCloseMobile} />
                ))}
              </div>
            </div>
          ))}
        </nav>

        {isDesktop && (
          <div className={clsx('border-t border-line p-3', collapsed && 'flex flex-col items-center gap-2')}>
            <button
              type="button"
              onClick={onToggle}
              className={clsx(
                'focus-ring flex items-center gap-2.5 rounded-lg text-[0.84rem] text-muted transition-[background-color,color] duration-100 hover:bg-slate-800/50 hover:text-ink',
                collapsed ? 'h-10 w-10 justify-center' : 'h-9 w-full px-3',
              )}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
              {!collapsed && 'Collapse'}
            </button>
            <div
              className={clsx('mt-2 flex items-center gap-1.5 text-[0.7rem] text-faint', collapsed ? 'justify-center' : 'px-3')}
              title="Traffic AI Control, version 1.0.0"
            >
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-go/70" />
              <span className="tnum">{collapsed ? 'v1' : 'v1.0.0'}</span>
              {!collapsed && <span className="ml-auto truncate">CNN detector</span>}
            </div>
          </div>
        )}
      </aside>
    </>
  )
}

function HealthIndicator() {
  const { health, error, loading, reload } = useHealth()
  const online = !!health && !error
  const model = health?.model || {}
  const dbKind = health?.db?.url_kind
  const status = loading && !health ? 'checking' : online ? 'online' : 'offline'
  const color = status === 'online' ? '#22c55e' : status === 'offline' ? '#ef4444' : '#8a96aa'

  return (
    <div className="flex min-w-0 items-center gap-2 text-[0.8rem]">
      {online && (
        <>
          <span
            className="hidden max-w-[220px] items-center gap-1.5 truncate rounded-full border border-line px-2.5 py-1 text-slate-300 lg:inline-flex"
            title={model.path || ''}
          >
            <BrainCircuit size={13} className="text-faint" aria-hidden />
            <span className="truncate">{model.name || 'model'}</span>
          </span>
          <span
            className={clsx(
              'hidden rounded-full px-2.5 py-1 font-medium xl:inline-flex',
              model.fine_tuned ? 'bg-go/12 text-green-300' : 'bg-caution/12 text-yellow-300',
            )}
            title={model.fine_tuned ? 'Using the fine-tuned traffic detector' : 'Using COCO-pretrained fallback weights'}
          >
            {model.fine_tuned ? 'Fine-tuned' : 'COCO pretrained'}
          </span>
          {model.device !== undefined && model.device !== null && (
            <span className="hidden rounded-full border border-line px-2.5 py-1 text-slate-300 xl:inline-flex">
              {String(model.device) === 'cpu' ? 'CPU' : `GPU ${model.device}`}
            </span>
          )}
          {dbKind && (
            <span className="hidden items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-slate-300 md:inline-flex">
              <Database size={13} className="text-faint" aria-hidden />
              {dbKind === 'postgresql' ? 'PostgreSQL' : dbKind === 'sqlite' ? 'SQLite' : dbKind}
              {health?.storage ? <span className="text-faint">/ {health.storage}</span> : null}
            </span>
          )}
        </>
      )}
      <button
        type="button"
        onClick={() => reload()}
        className="focus-ring inline-flex items-center gap-2 rounded-full border border-line bg-slate-900/60 px-2.5 py-1 text-slate-200 transition-colors duration-100 hover:border-line-strong hover:text-ink"
        title={error ? error.message : 'Backend status — click to re-check'}
      >
        <Dot color={color} pulse={status === 'online'} />
        {status === 'online' ? 'Backend online' : status === 'offline' ? 'Backend offline' : 'Checking…'}
      </button>
    </div>
  )
}

export default function Layout() {
  const [collapsed, setCollapsed] = useLocalStorage('traffic-ai.sidebar-collapsed', false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const healthState = useApi(() => getHealth(), [])
  useInterval(() => healthState.reload({ silent: true }), 20000)
  const healthValue = useMemo(
    () => ({ health: healthState.data, error: healthState.error, loading: healthState.loading, reload: healthState.reload }),
    [healthState.data, healthState.error, healthState.loading, healthState.reload],
  )
  const title = useSectionTitle()
  const location = useLocation()

  useEffect(() => {
    setMobileOpen(false)
  }, [location.pathname])

  return (
    <HealthContext.Provider value={healthValue}>
      <div className="min-h-screen">
        <Sidebar
          collapsed={collapsed}
          onToggle={() => setCollapsed((c) => !c)}
          mobileOpen={mobileOpen}
          onCloseMobile={() => setMobileOpen(false)}
        />
        <div className={clsx('flex min-h-screen flex-col transition-[padding] duration-200', collapsed ? 'md:pl-[68px]' : 'md:pl-[236px]')}>
          <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-line bg-night/80 px-4 backdrop-blur-md md:px-7">
            <button
              type="button"
              className="focus-ring rounded-md p-1.5 text-muted transition-colors duration-100 hover:text-ink md:hidden"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
            >
              <Menu size={20} />
            </button>
            <div className="min-w-0 flex-1">
              <div className="truncate font-display text-[1.02rem] font-semibold text-ink">{title}</div>
              <div className="hidden truncate text-[0.74rem] text-faint sm:block">
                AI-powered intelligent traffic monitoring and adaptive signal control using CNN
              </div>
            </div>
            <HealthIndicator />
          </header>
          <main
            className={clsx(
              'mx-auto w-full flex-1 px-4 py-6 md:px-7 md:py-7',
              location.pathname.startsWith('/simulation') ? 'max-w-none' : 'max-w-[1600px]',
            )}
          >
            <Outlet />
          </main>
        </div>
      </div>
    </HealthContext.Provider>
  )
}
