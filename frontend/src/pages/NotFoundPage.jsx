import { Cctv, LayoutDashboard, MapPinOff } from 'lucide-react'
import { Button, Panel } from '../components/ui'
import { useDocumentTitle } from '../lib/hooks'

export default function NotFoundPage() {
  useDocumentTitle('Page not found')
  return (
    <div className="mx-auto mt-6 w-full max-w-xl sm:mt-10">
      <Panel bodyClassName="p-0">
        <div className="flex flex-col items-center px-6 py-12 text-center">
          <div aria-hidden className="font-display text-[3.25rem] font-semibold leading-none tracking-tight text-slate-700 tnum">
            404
          </div>
          <div className="mb-3 mt-5 grid h-12 w-12 place-items-center rounded-full border border-line bg-slate-800/50">
            <MapPinOff size={22} className="text-muted" aria-hidden />
          </div>
          <h1 className="font-display text-[1.3rem] font-semibold text-ink">This road doesn&apos;t exist</h1>
          <p className="mt-2 max-w-sm text-[0.9rem] leading-relaxed text-muted">
            The page you opened is not part of the control centre. Check the address, or head back to a known route.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <Button variant="primary" icon={LayoutDashboard} to="/">
              Back to dashboard
            </Button>
            <Button variant="secondary" icon={Cctv} to="/monitor">
              Video monitoring
            </Button>
          </div>
          <p className="mt-6 text-[0.78rem] leading-relaxed text-faint">
            Available sections: Dashboard, Video monitoring, Traffic history, Scenarios, Adaptive control, Signal history, 3D simulation and Model.
          </p>
        </div>
      </Panel>
    </div>
  )
}
