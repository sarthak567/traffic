// Side panels: current phase (controller timeline), latest controller decision
// with its reason, per-direction table and the sync check.
import { memo } from 'react';
import { Activity, Gauge, ListOrdered, ShieldCheck } from 'lucide-react';
import { DIRECTIONS } from './layout.js';
import { DIRECTION_COLORS, SIGNAL_COLORS } from './colors.js';
import { formatTs } from './runModel.js';
import { Panel, DirName, SignalPill, PhaseStatePill, DensityBadge, StatusIcon, phaseLabel } from './ui.jsx';

const fmt = (v, d = 0) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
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

export const PhaseCard = memo(function PhaseCard({ hud }) {
  const tl = hud.timeline;
  const dec = hud.decision;
  const state = tl?.phaseState ?? null;
  const remaining = tl?.remaining;
  const planned = state === 'green' && dec?.green ? dec.green : null;
  const progress = planned && remaining != null ? Math.min(1, Math.max(0, 1 - remaining / planned)) : null;
  const color = hud.phaseDirs.length ? DIRECTION_COLORS[hud.phaseDirs[0]] : '#94a3b8';
  return (
    <Panel title="Current phase" icon={Activity} right={<span className="text-[10px] text-slate-500">controller timeline</span>}>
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

export const DecisionCard = memo(function DecisionCard({ hud, model, onSeek }) {
  const d = hud.decision;
  const pr = d?.priorities;
  const maxP = pr ? Math.max(1e-9, ...DIRECTIONS.map((k) => Number(pr[k]) || 0)) : 1;
  return (
    <Panel
      title="Latest controller decision"
      icon={ListOrdered}
      right={d ? <span className="text-[10px] tabular-nums text-slate-500">#{d.seq} of {model.decisions.length}</span> : null}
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

export const DirectionTable = memo(function DirectionTable({ hud }) {
  return (
    <Panel title="Approaches" icon={Gauge} bodyClassName="px-0 py-1">
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
            <th className="px-3.5 py-1.5 font-medium">Dir</th>
            <th className="px-1 py-1.5 text-right font-medium">Record</th>
            <th className="px-1 py-1.5 text-right font-medium" title="Vehicle models shown approaching (and scale)">
              Shown
            </th>
            <th className="px-1 py-1.5 font-medium">Density</th>
            <th className="px-1 py-1.5 font-medium">Signal</th>
            <th className="px-3.5 py-1.5 text-right font-medium" title="Waiting time from the controller timeline">
              Wait
            </th>
          </tr>
        </thead>
        <tbody>
          {hud.perDir.map((d) => (
            <tr key={d.dir} className="border-t border-slate-800/80">
              <td className="px-3.5 py-1.5">
                <DirName dir={d.dir} />
              </td>
              <td className="px-1 py-1.5 text-right font-semibold tabular-nums text-white">{d.count}</td>
              <td className="px-1 py-1.5 text-right tabular-nums text-slate-300">
                {d.displayed}
                {d.scale > 1 ? <span className="ml-1 text-[10px] text-amber-300/90">×{d.scale}</span> : null}
              </td>
              <td className="px-1 py-1.5">
                <DensityBadge level={d.density} />
              </td>
              <td className="px-1 py-1.5">
                <SignalPill state={d.signal} />
              </td>
              <td className="px-3.5 py-1.5 text-right tabular-nums text-slate-300">{d.waiting != null ? `${fmt(d.waiting)} s` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="px-3.5 pb-1.5 pt-1 text-[10px] leading-snug text-slate-500">
        Record = true count from the measurement in effect. Shown = vehicle models approaching; ×N means 1 model = N vehicles (max 14 models per approach).
      </div>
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
