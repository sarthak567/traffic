// Playback clock around the deterministic engine. The render loop calls
// tick(realDelta); React UI subscribes via useSyncExternalStore and receives a
// fresh snapshot at most ~10x per second while playing (and immediately after
// every control action). Visual state depends only on sim time, never on the
// frame rate: engine.advanceTo(t) always runs whole 0.1 s steps from t = 0.
import { createEngine } from './engine.js';
import { engineInputFromModel } from './runModel.js';

export const SPEEDS = [0.5, 1, 2, 4, 8];
const EMIT_INTERVAL_MS = 100;

export class Playback {
  constructor(model) {
    this.model = model;
    this.duration = model.duration;
    this.engine = createEngine(engineInputFromModel(model));
    this.time = 0;
    this.playing = false;
    this.speed = 1;
    this.version = 0;
    this.listeners = new Set();
    this.lastEmit = 0;
    this.snapshot = this.makeSnapshot();
    this.subscribe = this.subscribe.bind(this);
    this.getSnapshot = this.getSnapshot.bind(this);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getSnapshot() {
    return this.snapshot;
  }

  makeSnapshot() {
    this.version += 1;
    return {
      version: this.version,
      time: this.time,
      engineTime: this.engine.time,
      playing: this.playing,
      speed: this.speed,
      atStart: this.time <= 1e-9,
      ended: this.time >= this.duration - 1e-9,
    };
  }

  emit() {
    this.lastEmit = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.snapshot = this.makeSnapshot();
    for (const fn of this.listeners) fn();
  }

  /** Called every animation frame with the real elapsed seconds. */
  tick(realDelta) {
    if (!this.playing) return;
    const dt = Math.min(Math.max(realDelta, 0), 0.25); // tab switches never cause huge jumps
    this.time = Math.min(this.duration, this.time + dt * this.speed);
    this.engine.advanceTo(this.time);
    if (this.time >= this.duration) {
      this.playing = false;
      this.emit();
      return;
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastEmit >= EMIT_INTERVAL_MS) this.emit();
  }

  play() {
    if (this.time >= this.duration - 1e-9) {
      this.time = 0;
      this.engine.advanceTo(0);
    }
    this.playing = true;
    this.emit();
  }

  pause() {
    this.playing = false;
    this.emit();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Stop and return to t = 0 (engine reset). */
  reset() {
    this.playing = false;
    this.time = 0;
    this.engine.reset();
    this.emit();
  }

  /** Jump to sim time t: backwards = engine reset + fast-forward with the same fixed step. */
  seek(t) {
    this.time = Math.max(0, Math.min(Number(t) || 0, this.duration));
    this.engine.advanceTo(this.time);
    this.emit();
  }

  setSpeed(speed) {
    if (!SPEEDS.includes(speed)) return;
    this.speed = speed;
    this.emit();
  }

  dispose() {
    this.playing = false;
    this.listeners.clear();
  }
}
