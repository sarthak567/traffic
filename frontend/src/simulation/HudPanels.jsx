// Side panels: current phase (controller timeline), per-approach backend state
// ("rendered N of M"), the latest controller decision, the authoritative state
// fetched from the backend for one instant, and the sync check.
//
// Every number that describes traffic comes from the stored run (timeline /
// signal history / decisions) or from the `/state` endpoint. The only numbers
// computed here are the frontend's own: the three.js model count per approach
// and the difference between a backend queue and that model count.
import { memo } from 'react';
import clsx from 'clsx';
import { Activity, Gauge, ListOrdered, RefreshCw, Server, ShieldCheck, TriangleAlert } from 'lucide-react';
import { DIRECTIONS, MAX_MODELS_PER_APPROACH } from './layout.js';
import { DIRECTION_COLORS, SIGNAL_COLORS } from './colors.js';
import { formatTs, parseTs } from './runModel.js';
import { DIFF_THRESHOLD_VEHICLES } from './authoritative.js';
import { Panel, DirName, SignalPill, PhaseStatePill, StatusIcon, phaseLabel } from './ui.jsx';

const fmt = (v, d = 0) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
/** 12 -> "12", 12.5 -> "12.5" */
const num = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v) % 1 ? Number(v).toFixed(d) : String(Number(v)));
const signed = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}`);

const TYPE_LABEL = {
  initial: 'Initial',
  extend: 'Extend green',
  hold: 'Hold green',
  switch: 'Switch phase',
  starvation: 'Starvation guard',
  gap_out: 'Gap out',
  early_termination: 'Early termination',
  fixed_cycle: 'Fixed cycle',
};

/** Marks a value as coming from the API rather than from the browser. */
export function BackendBadge({ children = 'backend', title }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-sky-300"
      title={title || 'Value returned by the API — not computed in the browser'}
    >
      <Server size={9} aria-hidden />
      {children}
    </span>
  );
}

function Stat({ label, value, strong = false, title }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-1" title={title}>
      <span className="shrink-0 text-slate-500">{label}</span>
      <span className={clsx('truncate tabular-nums', strong ? 'font-semibold text-slate-100' : 'text-slate-300')}>{value}</span>
    </div>
  );
}

export const PhaseCard = memo(function PhaseCard({ hud }) {
  const tl = hud.timeline;
  const dec = hud.decision;
  const state = tl?.phaseState ?? null;
  const remaining = tl?.remaining;
  const planned = state === 'green' && dec?.green ? dec.green : null;
  const progress = planned && remaining != null ? Math.min(1, Math.max(0, 1 - remaining / planned)) : null;
  const color = hud.phaseDirs.length ? DIRECTION_COLORS[hud.phaseDirs[0]] : '#94a3b8';
  return (
    <Panel
      title="Current phase"
      icon={Activity}
      right={<BackendBadge title="Phase, remaining and per-approach signals come from the run's stored controller timeline">timeline</BackendBadge>}
    >
      {tl ? (
        <>
          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="truncate text-xl font-semibold leading-tight" style={{ color }}>
                {state === 'all_red' && !hud.phaseDirs.length ? 'All-red clearance' : phaseLabel(tl.phase)}
              </div>
              <div className="mt-1 flex items-center gap-2 text-xs text-slate-400">
                <PhaseStatePill state={state} />
                <span>t = {fmt(tl.t)} s sample</span>
              </div>
            </div>
            <div className="text-right">
              <div className="text-3xl font-semibold tabular-nums leading-none text-white">
                {remaining != null ? Math.max(0, Math.round(remaining)) : '—'}
                <span className="ml-0.5 text-sm font-normal text-slate-400">s</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-400">{state === 'green' ? 'green remaining' : state ? `${state.replace('_', '-')} remaining` : ''}</div>
            </div>
          </div>
          {progress != null ? (
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-800">
              <div className="h-full rounded-full" style={{ width: `${progress * 100}%`, background: SIGNAL_COLORS.green }} />
            </div>
          ) : null}
          <div className="mt-3 grid grid-cols-4 gap-1.5">
            {hud.perDir.map((d) => (
              <div key={d.dir} className="rounded-lg border border-slate-700/40 bg-slate-950/40 px-2 py-1.5 text-center">
                <DirName dir={d.dir} short className="text-xs" />
                <div className="mt-1 flex justify-center">
                  <span
                    className="h-3 w-3 rounded-full"
                    style={{ background: SIGNAL_COLORS[d.signal], boxShadow: `0 0 10px ${SIGNAL_COLORS[d.signal]}` }}
                    title={d.signal}
                  />
                </div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="text-sm text-slate-400">This run has no controller timeline.</div>
      )}
    </Panel>
  );
});

/**
 * Per-approach backend state + total. `rendered N of M`: N = three.js vehicle
 * models on that approach (<= 14), M = the backend queue for this second.
 */
export const ApproachStatePanel = memo(function ApproachStatePanel({ hud }) {
  const tl = hud.timeline;
  const totals = hud.totals;
  const phaseText = tl?.phase ? phaseLabel(tl.phase) : tl?.phaseState === 'all_red' ? 'All-red clearance' : 'No phase';
  const anyRecordFallback = hud.perDir.some((d) => d.queueSource === 'record');
  return (
    <Panel
      title="Approach state"
      icon={Gauge}
      right={<BackendBadge title="Queues, waiting, priorities, phase and remaining are read from the run's stored controller timeline">{tl ? `t = ${fmt(tl.t)} s` : 'no timeline'}</BackendBadge>}
      bodyClassName="px-3 py-2.5"
    >
      <div className="grid grid-cols-2 gap-1.5">
        {hud.perDir.map((d) => {
          const M = d.queueOrRecord;
          return (
            <div key={d.dir} className="min-w-0 rounded-lg border border-slate-700/40 bg-slate-950/40 px-2 py-1.5">
              <div className="flex items-center gap-1">
                <DirName dir={d.dir} className="text-[11px]" />
                <span className="ml-auto">
                  <SignalPill state={d.signal} />
                </span>
              </div>
              <div className="mt-1 space-y-0.5 text-[10px] leading-tight">
                <Stat
                  label="Queue"
                  strong
                  value={d.queue != null ? num(d.queue) : M != null ? `${num(M)}†` : '—'}
                  title={d.queue != null ? 'Backend queue at this second (run timeline)' : 'This run has no queue column; the stored measurement count is shown'}
                />
                <Stat label="Waiting" value={d.waiting != null ? `${num(d.waiting)} s` : '—'} title="Backend waiting time for this approach" />
                <Stat label="Priority" value={fmt(d.priority, 1)} title="Controller priority score recorded with the timeline sample" />
                <Stat label="Record" value={fmt(d.count)} title="Vehicles in the stored measurement the models follow" />
              </div>
              <div
                className="mt-1 truncate rounded bg-slate-900/70 px-1 py-0.5 text-[10px] tabular-nums text-slate-400"
                title={`${d.rendered} three.js models draw this approach at t = ${fmt(hud.t, 1)} s; the backend queue is ${M != null ? num(M) : 'unknown'} vehicle(s). The 14-model cap is a drawing limit, not the queue.`}
              >
                rendered <b className="text-slate-100">{d.rendered}</b> of <b className="text-slate-100">{M != null ? num(M) : '—'}</b>
                {d.scale > 1 ? <span className="ml-1 text-amber-300/90">1:{d.scale}</span> : null}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-1.5 rounded-lg border border-slate-700/60 bg-slate-900/70 px-2 py-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">Total</span>
          <span className="ml-auto truncate text-[10px] text-slate-500">
            {phaseText}
            {tl?.remaining != null ? ` · ${Math.max(0, Math.round(tl.remaining))} s left` : ''}
          </span>
        </div>
        <div className="mt-1 grid grid-cols-3 gap-1 text-[10px] tabular-nums">
          <div>
            <div className="text-[9px] uppercase tracking-wide text-slate-500">Queue</div>
            <div className="font-semibold text-slate-100">{totals.queue != null ? num(totals.queue) : '—'}</div>
          </div>
          <div>
            <div className="text-[9px] uppercase tracking-wide text-slate-500">Waiting</div>
            <div className="font-semibold text-slate-100">{totals.waiting != null ? `${num(totals.waiting)} s` : '—'}</div>
          </div>
          <div>
            <div className="text-[9px] uppercase tracking-wide text-slate-500">Priority</div>
            <div className="font-semibold text-slate-100">{totals.priority != null ? fmt(totals.priority, 1) : '—'}</div>
          </div>
        </div>
        <div className="mt-1 truncate text-[10px] tabular-nums text-slate-400" title={`All four approaches: ${totals.rendered} three.js models for a backend total of ${totals.queue != null ? num(totals.queue) : 'unknown'} vehicles`}>
          rendered <b className="text-slate-100">{totals.rendered}</b> of <b className="text-slate-100">{totals.queue != null ? num(totals.queue) : '—'}</b>
          <span className="ml-1 text-slate-500">
            (cap {MAX_MODELS_PER_APPROACH}/approach)
          </span>
        </div>
      </div>

      <p className="mt-1.5 text-[10px] leading-snug text-slate-500">
        Queue, waiting, priority, phase and remaining are copied per approach from the run&apos;s stored controller timeline at t ={' '}
        {fmt(hud.t, 1)} s (the total is their sum — nothing is interpolated or recomputed). <b className="text-slate-400">rendered N of M</b>:
        N = three.js models on that approach (max {MAX_MODELS_PER_APPROACH}); M = the backend queue in vehicles, so above{' '}
        {MAX_MODELS_PER_APPROACH} vehicles one model stands for several (1:N).{' '}
        {anyRecordFallback ? '† this run stores no queue column for that second; the stored measurement count is shown.' : ''}
      </p>
    </Panel>
  );
});

export const DecisionCard = memo(function DecisionCard({ hud, model, onSeek }) {
  const d = hud.decision;
  const pr = d?.priorities;
  const maxP = pr ? Math.max(1e-9, ...DIRECTIONS.map((k) => Number(pr[k]) || 0)) : 1;
  return (
    <Panel
      title="Latest controller decision"
      icon={ListOrdered}
      right={
        <div className="flex items-center gap-1">
          {d ? <span className="text-[10px] tabular-nums text-slate-500">#{d.seq} of {model.decisions.length}</span> : null}
          <BackendBadge title="Decisions are stored with the run" />
        </div>
      }
    >
      {d ? (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-sky-300">{TYPE_LABEL[d.type] || d.type}</span>
            <span className="text-sm font-semibold" style={{ color: DIRECTION_COLORS[String(d.direction).split('_')[0]] || '#e2e8f0' }}>
              {phaseLabel(d.direction)}
            </span>
            {d.green != null ? <span className="text-sm text-slate-300">· green {fmt(d.green, d.green % 1 ? 1 : 0)} s</span> : null}
            <button
              type="button"
              className="ml-auto text-[11px] tabular-nums text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline"
              onClick={() => onSeek(d.t)}
              title="Jump to this decision"
            >
              {formatTs(model.timestampAt(d.t), { date: false })} · {Math.max(0, hud.t - d.t).toFixed(0)} s ago
            </button>
          </div>
          <p className="rounded-lg border border-slate-700/40 bg-slate-950/40 px-2.5 py-2 text-[13px] leading-snug text-slate-200">
            {d.reason || 'No reason text recorded for this decision.'}
          </p>
          {pr ? (
            <div className="space-y-1">
              {DIRECTIONS.map((k) => (
                <div key={k} className="flex items-center gap-2 text-[11px]">
                  <span className="w-12 shrink-0">
                    <DirName dir={k} className="text-[11px]" />
                  </span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                    <div className="h-full rounded-full" style={{ width: `${((Number(pr[k]) || 0) / maxP) * 100}%`, background: DIRECTION_COLORS[k] }} />
                  </div>
                  <span className="w-12 text-right tabular-nums text-slate-400">{fmt(pr[k], 1)}</span>
                </div>
              ))}
              <div className="text-[10px] text-slate-500">Priority score per direction at decision time</div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="text-sm text-slate-400">No decision yet — the controller starts with an all-red interval.</div>
      )}
    </Panel>
  );
});

const STATE_BADGE = {
  ok: ['MATCHES SCENE', 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'],
  mismatch: ['DISAGREES', 'border-red-500/40 bg-red-500/10 text-red-300'],
  partial: ['STATE ONLY', 'border-slate-600/60 bg-slate-700/30 text-slate-300'],
  error: ['UNAVAILABLE', 'border-red-500/40 bg-red-500/10 text-red-300'],
  loading: ['ASKING…', 'border-slate-600/60 bg-slate-700/30 text-slate-300'],
  idle: ['IDLE', 'border-slate-600/60 bg-slate-700/30 text-slate-400'],
};

/**
 * The backend's own answer for one instant. Never reconciled: if the queue it
 * returns differs from what the scene draws by more than half a vehicle (per
 * approach, in the scene's own scale), the panel says so.
 */
export const AuthoritativeStatePanel = memo(function AuthoritativeStatePanel({
  runId,
  probedT,
  simT,
  state,
  comparison,
  loading,
  error,
  onProbe,
}) {
  const hasComparison = !!comparison && comparison.rows.some((r) => r.delta != null || r.signalConflict);
  const status = error ? 'error' : loading ? 'loading' : state ? (!hasComparison ? 'partial' : comparison.ok ? 'ok' : 'mismatch') : 'idle';
  const differing = comparison ? new Set([...(comparison.exceeding || []), ...(comparison.signalConflicts || [])]).size : 0;
  const [baseLabel, cls] = STATE_BADGE[status] || STATE_BADGE.idle;
  const label = status === 'mismatch' ? `DIFFERS ${differing}/${DIRECTIONS.length}` : baseLabel;
  const stale = state && probedT != null && simT != null && Math.abs(simT - probedT) > 0.5;
  const endpoint = runId ? `/api/signal-runs/${runId}/state` : '/api/signal-runs/{id}/state';

  return (
    <Panel
      title="Authoritative state"
      icon={ShieldCheck}
      right={
        <div className="flex items-center gap-1">
          <BackendBadge title="Values returned by the backend for the probed instant">GET /state</BackendBadge>
          <span className={clsx('rounded border px-1.5 py-0.5 text-[9px] font-bold tracking-wide', cls)}>{label}</span>
          <button
            type="button"
            onClick={onProbe}
            className="rounded border border-slate-700/60 bg-slate-800/60 p-1 text-slate-300 hover:border-slate-500/70 hover:text-white"
            aria-label="Query the authoritative state now"
            title={`Query ${endpoint}?t=… now`}
          >
            <RefreshCw size={11} aria-hidden />
          </button>
        </div>
      }
      bodyClassName="px-3 py-2.5"
    >
      {error ? (
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-red-200">
            {endpoint}
            {probedT != null ? `?t=${probedT.toFixed(2)}` : ''} failed
          </p>
          <p className="rounded-lg border border-red-500/25 bg-red-500/[0.06] px-2 py-1.5 text-[11px] leading-snug text-red-200/90">
            {error.message || 'The request failed.'}
          </p>
          <p className="text-[10px] leading-snug text-slate-400">
            The panel does not fall back to a frontend-computed state. Expected:{' '}
            <span className="font-mono text-slate-300">GET {endpoint}?t=&lt;sim second&gt;</span> →{' '}
            <span className="font-mono text-slate-300">
              {'{'} run_id, t, timestamp, phase, phase_state, remaining, record_index, signals, queues, waiting, priorities, seq {'}'}
            </span>{' '}
            with keys <span className="font-mono text-slate-300">north/south/east/west</span>, answering the nearest stored timeline sample at
            or before <span className="font-mono text-slate-300">t</span> (422 outside the timeline). Contract documented in{' '}
            <span className="font-mono text-slate-300">simulation/authoritative.js</span>.
          </p>
          <button
            type="button"
            onClick={onProbe}
            className="rounded-md border border-slate-700/60 bg-slate-800/60 px-2 py-1 text-[11px] text-slate-200 hover:border-slate-500/70 hover:text-white"
          >
            Retry
          </button>
        </div>
      ) : loading && !state ? (
        <p className="flex items-center gap-2 text-[11px] text-slate-400">
          <RefreshCw size={12} className="animate-spin" aria-hidden />
          Asking the backend for t = {probedT != null ? probedT.toFixed(1) : '—'} s…
        </p>
      ) : state ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-slate-400">
            <span className="tabular-nums">
              t = <b className="text-slate-100">{state.t != null ? fmt(state.t, 1) : '—'}</b> s
            </span>
            {state.timestamp ? (
              <span className="truncate font-mono text-slate-500" title={state.timestamp}>
                {formatTs(parseTs(state.timestamp), { date: false })}
              </span>
            ) : null}
            <span className="ml-auto flex items-center gap-1">
              <PhaseStatePill state={state.phaseState} />
              <span className="tabular-nums">{state.remaining != null ? `${Math.max(0, Math.round(state.remaining))} s left` : '—'}</span>
            </span>
          </div>
          <div className="truncate text-[10px] text-slate-500">
            phase {state.phase ? phaseLabel(state.phase) : state.phaseState === 'all_red' ? 'all-red clearance' : '—'}
            {state.recordIndex != null ? ` · record #${state.recordIndex}` : ''}
            {state.seq != null ? ` · decision #${state.seq}` : ''}
          </div>

          <table className="w-full text-[10px]">
            <thead>
              <tr className="text-left uppercase tracking-wide text-slate-500">
                <th className="py-0.5 pr-1 font-medium">Dir</th>
                <th className="px-0.5 py-0.5 font-medium">Sig</th>
                <th className="px-0.5 py-0.5 text-right font-medium" title="Backend queue (vehicles)">Q</th>
                <th className="px-0.5 py-0.5 text-right font-medium" title="Backend waiting time">Wait</th>
                <th className="px-0.5 py-0.5 text-right font-medium" title="Backend priority score">Prio</th>
                <th className="px-0.5 py-0.5 text-right font-medium" title="Three.js models on this approach when the probe was sent">Scene</th>
                <th className="py-0.5 pl-0.5 text-right font-medium" title="Backend queue minus what the scene stands for (vehicles)">Δ</th>
              </tr>
            </thead>
            <tbody>
              {DIRECTIONS.map((dir) => {
                const row = state.perDir[dir];
                const cmp = comparison?.rows.find((r) => r.dir === dir);
                const bad = cmp?.exceeds || cmp?.signalConflict;
                return (
                  <tr key={dir} className={clsx('border-t border-slate-800/80', bad && 'bg-red-500/[0.06]')}>
                    <td className="py-0.5 pr-1">
                      <DirName dir={dir} short />
                    </td>
                    <td className="px-0.5 py-0.5">
                      <SignalPill state={row.signal} />
                    </td>
                    <td className="px-0.5 py-0.5 text-right font-semibold tabular-nums text-white">{num(row.queue)}</td>
                    <td className="px-0.5 py-0.5 text-right tabular-nums text-slate-300">{row.waiting != null ? `${num(row.waiting)}s` : '—'}</td>
                    <td className="px-0.5 py-0.5 text-right tabular-nums text-slate-400">{fmt(row.priority, 1)}</td>
                    <td className="px-0.5 py-0.5 text-right tabular-nums text-slate-400" title={cmp ? `${cmp.models ?? '—'} models × ${cmp.scale}` : undefined}>
                      {cmp?.models != null ? `${cmp.models}${cmp.scale > 1 ? `×${cmp.scale}` : ''}` : '—'}
                    </td>
                    <td
                      className={clsx('py-0.5 pl-0.5 text-right tabular-nums', cmp?.exceeds ? 'font-semibold text-red-300' : 'text-slate-400')}
                      title={cmp ? `backend ${cmp.backendQueue != null ? num(cmp.backendQueue) : '—'} − scene ${cmp.sceneVehicles != null ? num(cmp.sceneVehicles) : '—'} = ${signed(cmp.delta)} veh (tolerance ±${num(cmp.threshold)} veh)` : undefined}
                    >
                      {signed(cmp?.delta)}
                    </td>
                  </tr>
                );
              })}
              <tr className="border-t border-slate-700/80 font-semibold text-slate-200">
                <td className="py-0.5 pr-1">Σ</td>
                <td />
                <td className="px-0.5 py-0.5 text-right tabular-nums">{num(state.totals.queue)}</td>
                <td className="px-0.5 py-0.5 text-right tabular-nums">{state.totals.waiting != null ? `${num(state.totals.waiting)}s` : '—'}</td>
                <td className="px-0.5 py-0.5 text-right tabular-nums">{fmt(state.totals.priority, 1)}</td>
                <td className="px-0.5 py-0.5 text-right tabular-nums">{comparison?.sceneTotal != null ? num(comparison.sceneTotal) : '—'}</td>
                <td className="py-0.5 pl-0.5 text-right tabular-nums">
                  {comparison && comparison.backendTotal != null && comparison.sceneTotal != null ? signed(comparison.backendTotal - comparison.sceneTotal) : '—'}
                </td>
              </tr>
            </tbody>
          </table>

          {comparison?.signalConflicts?.length ? (
            <p className="flex items-start gap-1.5 rounded border border-red-500/30 bg-red-500/[0.07] px-2 py-1 text-[10px] leading-snug text-red-200">
              <TriangleAlert size={11} className="mt-0.5 shrink-0" aria-hidden />
              Lamp disagreement at {comparison.signalConflicts.join(', ')}: the scene draws the run&apos;s history, the backend says otherwise. Not
              reconciled here.
            </p>
          ) : null}
          {comparison?.exceeding?.length ? (
            <p className="flex items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/[0.07] px-2 py-1 text-[10px] leading-snug text-amber-200">
              <TriangleAlert size={11} className="mt-0.5 shrink-0" aria-hidden />
              Queue differs from the scene at {comparison.exceeding.join(', ')} (worst {signed(comparison.worst?.delta)} veh, tolerance ±
              {num(comparison.worst?.threshold)} veh). Both numbers are shown — nothing was reconciled. The scene&apos;s models follow the
              run&apos;s stored measurement, the queue column is the controller&apos;s own count after green discharge, so a difference of a
              few vehicles is expected there and is not hidden or averaged away.
            </p>
          ) : null}
          {state && comparison?.tolerated ? (
            <p className="rounded border border-slate-700/50 bg-slate-950/40 px-2 py-1 text-[10px] leading-snug text-slate-400">
              The backend answered without per-approach queues, so no vehicle comparison is possible — the values above are shown as returned.
            </p>
          ) : null}
          {state && !comparison?.tolerated && !hasComparison ? (
            <p className="rounded border border-slate-700/50 bg-slate-950/40 px-2 py-1 text-[10px] leading-snug text-slate-400">
              No scene comparison for this answer: the probe covers the run&apos;s stored timeline up to t ={' '}
              {state.t != null ? fmt(state.t, 1) : '—'} s while the scene is at t = {simT != null ? simT.toFixed(1) : '—'} s.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
            <span>
              probed at t = {probedT != null ? probedT.toFixed(1) : '—'} s · tolerance ±{DIFF_THRESHOLD_VEHICLES} vehicle per approach
              (×1:N scale)
            </span>
            <button type="button" onClick={onProbe} className="rounded border border-slate-700/60 bg-slate-800/60 px-1.5 py-0.5 text-slate-300 hover:text-white">
              Query again
            </button>
          </div>
          {stale ? (
            <p className="rounded border border-amber-500/25 bg-amber-500/[0.06] px-2 py-1 text-[10px] leading-snug text-amber-200/90">
              The simulation has moved to t = {simT.toFixed(1)} s — the values above are still the backend&apos;s answer for t ={' '}
              {probedT.toFixed(1)} s. Scrub or query again.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-[11px] leading-snug text-slate-400">
            Queries <span className="font-mono text-slate-300">GET {endpoint}?t=&lt;sim second&gt;</span> when you scrub, seek, step or pause, and
            compares the answer with the scene. Not queried yet.
          </p>
          <button
            type="button"
            onClick={onProbe}
            className="rounded-md border border-slate-700/60 bg-slate-800/60 px-2 py-1 text-[11px] text-slate-200 hover:border-slate-500/70 hover:text-white"
          >
            Query t = {simT != null ? simT.toFixed(1) : '0.0'} s now
          </button>
        </div>
      )}
    </Panel>
  );
});

const STATUS_BADGE = {
  ok: ['IN SYNC', 'text-emerald-300 bg-emerald-500/15 border-emerald-500/40'],
  adjusting: ['IN SYNC · FILLING', 'text-amber-200 bg-amber-500/15 border-amber-500/40'],
  mismatch: ['MISMATCH', 'text-red-300 bg-red-500/15 border-red-500/40'],
};

export const SyncPanel = memo(function SyncPanel({ hud }) {
  const s = hud.sync;
  const [label, cls] = STATUS_BADGE[s.status] || STATUS_BADGE.ok;
  return (
    <Panel
      title="Sync check"
      icon={ShieldCheck}
      right={<span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold tracking-wide ${cls}`}>{label}</span>}
      bodyClassName="px-0 py-1"
    >
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
            <th className="px-3.5 py-1.5 font-medium">Dir</th>
            <th className="px-1 py-1.5 text-right font-medium" title="Record count → expected models (scale)">
              Record → models
            </th>
            <th className="px-1 py-1.5 text-right font-medium">Shown</th>
            <th className="px-1 py-1.5" />
            <th className="px-1 py-1.5 font-medium" title="Backend controller timeline">
              Backend
            </th>
            <th className="px-1 py-1.5 font-medium" title="Lamp displayed in 3D">
              Lamp
            </th>
            <th className="px-3.5 py-1.5" />
          </tr>
        </thead>
        <tbody>
          {s.rows.map((r) => (
            <tr key={r.dir} className="border-t border-slate-800/80">
              <td className="px-3.5 py-1.5">
                <DirName dir={r.dir} short />
              </td>
              <td className="px-1 py-1.5 text-right tabular-nums text-slate-300">
                {r.recordCount} → {r.expectedModels}
                {r.scale > 1 ? <span className="text-[10px] text-slate-500"> ×{r.scale}</span> : null}
              </td>
              <td className="px-1 py-1.5 text-right tabular-nums text-white">{r.displayedModels}</td>
              <td className="px-1 py-1.5">
                <span title={r.countStatus === 'adjusting' ? 'Vehicles still entering from the far end of the road' : r.countStatus}>
                  <StatusIcon status={r.countStatus} />
                </span>
              </td>
              <td className="px-1 py-1.5">
                <SignalPill state={r.backendSignal} />
              </td>
              <td className="px-1 py-1.5">
                <SignalPill state={r.displayedSignal} />
              </td>
              <td className="px-3.5 py-1.5">
                <StatusIcon status={r.signalStatus} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="space-y-1 border-t border-slate-800/80 px-3.5 py-2 text-[12px] text-slate-300">
        <div className="flex items-center gap-2">
          <StatusIcon status={s.record.status} size={14} />
          <span>
            Record used: sim #{s.record.sim ?? '—'} · controller timeline #{s.record.timeline ?? '—'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <StatusIcon status={s.safety.redLineCrossings === 0 && s.safety.boxEntriesOnRed === 0 ? 'ok' : 'mismatch'} size={14} />
          <span>
            Red-light entries by simulated vehicles: <b className="tabular-nums">{s.safety.redLineCrossings + s.safety.boxEntriesOnRed}</b>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <StatusIcon status={s.safety.conflictSteps === 0 ? 'ok' : 'mismatch'} size={14} />
          <span>
            Conflicting vehicles inside the junction: <b className="tabular-nums">{s.safety.conflictSteps}</b>
          </span>
        </div>
      </div>
      <p className="px-3.5 pb-2 text-[10px] leading-snug text-slate-500">
        Lamps follow the run’s signal history; vehicle counts follow the latest record ≤ current time. The simulation never decides signals —
        the same run always replays identically. <span className="text-amber-300/80">⟳</span> = models still driving in from the far end after the record
        changed.
      </p>
    </Panel>
  );
});
