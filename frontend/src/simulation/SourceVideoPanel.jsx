// "Source video" panel: the recorded, annotated footage of the session a
// `video_generated` run was computed from, slaved to the simulation clock.
//
// Rules (no native controls, deliberately):
//   * currentTime = offset + simTime, where offset = run start - session start,
//     so t = 0 of the replay is the first record of the run,
//   * muted, loop off, paused whenever the simulation is paused,
//   * playbackRate follows the speed control; small drift is tolerated, bigger
//     drift is corrected with a seek.
// The video is NOT a reconstruction and makes no claim about the 3D scene: the
// caption says so and the 3D column carries the matching caption.
import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Cctv, TriangleAlert, VideoOff } from 'lucide-react';
import { apiUrl } from '../lib/api';
import { formatDuration } from './runModel';

/** Drift (s) tolerated between the video's own clock and the simulation clock. */
export const DRIFT_TOLERANCE_S = 0.35;

const SYNC_TONE = {
  following: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
  paused: 'border-slate-600/60 bg-slate-700/30 text-slate-300',
  blocked: 'border-amber-500/40 bg-amber-500/10 text-amber-200',
  ended: 'border-amber-500/40 bg-amber-500/10 text-amber-200',
};

function Placeholder({ icon: Icon = VideoOff, title, children }) {
  return (
    <div className="grid h-full place-items-center px-6 text-center">
      <div className="max-w-[38ch]">
        <Icon size={22} className="mx-auto mb-2 text-slate-500" aria-hidden />
        <div className="text-[0.88rem] font-medium text-slate-200">{title}</div>
        {children ? <div className="mt-1 text-[0.8rem] leading-snug text-slate-400">{children}</div> : null}
      </div>
    </div>
  );
}

export default function SourceVideoPanel({
  session,
  sessionId,
  loading = false,
  error = null,
  offsetSeconds = 0,
  time = 0,
  playing = false,
  speed = 1,
}) {
  const videoRef = useRef(null);
  const [failed, setFailed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [videoDuration, setVideoDuration] = useState(null);

  const annotated = session?.annotated_video_url || null;
  const original = session?.video_url || session?.original_video_url || null;
  const src = annotated || original;
  const usingOriginal = !!src && !annotated;
  const offset = Number.isFinite(offsetSeconds) ? offsetSeconds : 0;
  const base = Number.isFinite(time) ? time : 0;
  const target = Math.max(0, offset + base);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !src) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
    const limit = dur ? Math.max(0, dur - 0.04) : null;
    const wanted = limit == null ? target : Math.min(target, limit);
    if (playing) {
      const rate = Number(speed) || 1;
      if (Math.abs(el.playbackRate - rate) > 1e-3) el.playbackRate = rate;
      if (Math.abs(el.currentTime - wanted) > DRIFT_TOLERANCE_S) {
        try {
          el.currentTime = wanted;
        } catch {
          /* metadata not ready yet */
        }
      }
      if (el.paused && (limit == null || el.currentTime < limit - 0.05)) {
        const p = el.play();
        if (p && typeof p.catch === 'function') p.catch(() => setBlocked(true));
      }
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - wanted) > 0.05) {
        try {
          el.currentTime = wanted;
        } catch {
          /* ignore */
        }
      }
    }
  }, [src, target, playing, speed]);

  // Leaving the page must not leave audio/video running.
  useEffect(() => {
    const el = videoRef.current;
    return () => {
      try {
        el?.pause?.();
      } catch {
        /* ignore */
      }
    };
  }, []);

  const endedBeforeRun = videoDuration != null && offset + base > videoDuration;
  const startsLate = offset > 0.5;
  const sync = blocked ? 'blocked' : endedBeforeRun ? 'ended' : playing ? 'following' : 'paused';
  const syncLabel = { following: 'FOLLOWING SIM CLOCK', paused: 'PAUSED', blocked: 'WAITING FOR PLAY', ended: 'END OF FOOTAGE' }[sync];

  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex flex-wrap items-center gap-2 px-0.5">
        <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-slate-400">
          <Cctv size={12} className="text-slate-500" aria-hidden />
          Recorded footage with detections
        </span>
        {src ? (
          <span
            className={clsx(
              'rounded border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide',
              usingOriginal ? 'border-amber-500/40 bg-amber-500/10 text-amber-200' : 'border-slate-700/60 bg-slate-800/60 text-slate-300',
            )}
          >
            {usingOriginal ? 'original · no annotations' : 'annotated'}
          </span>
        ) : null}
        <span className={clsx('ml-auto rounded border px-1.5 py-0.5 text-[9px] font-bold tracking-wide', SYNC_TONE[sync])}>{syncLabel}</span>
      </div>

      <div className="relative aspect-video overflow-hidden rounded-xl border border-slate-700/50 bg-black shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
        {loading ? (
          <Placeholder icon={Cctv} title="Loading the recorded session…">
            Reading the session so the footage can follow the simulation clock.
          </Placeholder>
        ) : error ? (
          <Placeholder icon={TriangleAlert} title="The source session could not be loaded">
            {error.message || 'The API did not return the session this run was computed from.'}
          </Placeholder>
        ) : !src ? (
          <Placeholder title={sessionId ? `Session ${sessionId} has no video` : 'No source session'}>
            {sessionId
              ? 'This run points at a video session, but no annotated or original video URL is stored for it.'
              : 'The run does not name a session id, so there is no footage to show.'}
          </Placeholder>
        ) : failed ? (
          <Placeholder title="This video could not be played in the browser">
            The file is stored ({src}) but the browser refused to decode it. The 3D scene is unaffected.
          </Placeholder>
        ) : (
          <video
            key={src}
            ref={videoRef}
            src={apiUrl(src)}
            muted
            playsInline
            preload="metadata"
            loop={false}
            controls={false}
            disablePictureInPicture
            className="h-full w-full object-contain"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              setVideoDuration(Number.isFinite(d) && d > 0 ? d : null);
            }}
            onPlay={() => setBlocked(false)}
            onError={() => setFailed(true)}
          />
        )}

        {src && !failed && !loading && !error ? (
          <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-between gap-2">
            <span className="rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-slate-200 backdrop-blur-sm">
              recorded footage — not a reconstruction of the 3D scene
            </span>
            <span className="rounded bg-black/65 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-slate-300 backdrop-blur-sm">
              {formatDuration(target)}
            </span>
          </div>
        ) : null}

        {blocked && src && !failed ? (
          <button
            type="button"
            onClick={() => {
              const el = videoRef.current;
              if (!el) return;
              const p = el.play();
              if (p && typeof p.catch === 'function') p.catch(() => setBlocked(true));
              else setBlocked(false);
            }}
            className="absolute inset-0 grid place-items-center bg-black/45 text-[0.85rem] font-medium text-white"
          >
            Click to let the browser play the footage
          </button>
        ) : null}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-0.5 text-[10px] text-slate-500">
        <span className="tabular-nums">
          run t = {base.toFixed(1)} s → footage t = {formatDuration(target)}
          {videoDuration != null ? ` of ${formatDuration(videoDuration)}` : ''}
        </span>
        <span className="tabular-nums" title="Offset between the run's t = 0 (its first record) and the start of the footage">
          offset {offset >= 0 ? '+' : '−'}
          {Math.abs(offset).toFixed(2)} s
        </span>
        <span>{playing ? `muted · ${speed}× · no loop` : 'muted · no loop · paused with the simulation'}</span>
      </div>

      {startsLate ? (
        <p className="mt-1 rounded border border-slate-700/50 bg-slate-950/40 px-2 py-1 text-[10px] leading-snug text-slate-400">
          The run starts {offset.toFixed(1)} s after the footage begins, so the player holds the frame at {formatDuration(offset)} while the
          simulation is before that point.
        </p>
      ) : null}
      {endedBeforeRun ? (
        <p className="mt-1 rounded border border-amber-500/25 bg-amber-500/[0.06] px-2 py-1 text-[10px] leading-snug text-amber-200/90">
          The footage ends at run t = {Math.max(0, (videoDuration ?? 0) - offset).toFixed(1)} s; the 3D scene continues to the end of the run.
        </p>
      ) : null}
    </div>
  );
}
