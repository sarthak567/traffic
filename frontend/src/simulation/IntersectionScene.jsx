// React Three Fiber scene: intersection + traffic lights + vehicles + labels.
// The frame loop advances the deterministic playback clock (priority -1, i.e.
// before the renderers read the engine state in the same frame).
import { Component, memo, useEffect, useMemo, useRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import Environment3D from './Environment3D.jsx';
import TrafficLights3D from './TrafficLights3D.jsx';
import Vehicles3D from './Vehicles3D.jsx';
import { DIRECTIONS, STOP_LINE, localToWorld } from './layout.js';
import { DIRECTION_COLORS, DENSITY_COLORS, SIGNAL_COLORS, DIRECTION_LABELS, SCENE_COLORS } from './colors.js';

export const CAMERA_PRESETS = {
  iso: { label: 'Isometric', position: [68, 62, 68], target: [0, 0, 0] },
  top: { label: 'Top-down', position: [0, 158, 0.01], target: [0, 0, 0] },
  street: { label: 'Street level', position: [-5.2, 3.0, -64], target: [-3.2, 1.6, 0] },
  overview: { label: 'Overview', position: [-120, 105, 125], target: [0, 0, 0] },
};

function SimDriver({ playback }) {
  useFrame((_, delta) => playback.tick(delta), -1);
  return null;
}

const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

function CameraRig({ preset }) {
  const camera = useThree((s) => s.camera);
  const controls = useThree((s) => s.controls);
  const anim = useRef(null);
  const v = useMemo(() => ({ p: new THREE.Vector3(), t: new THREE.Vector3() }), []);

  useEffect(() => {
    if (!controls || !preset) return;
    const cfg = CAMERA_PRESETS[preset.name] || CAMERA_PRESETS.iso;
    anim.current = {
      fromP: camera.position.clone(),
      fromT: controls.target.clone(),
      toP: new THREE.Vector3(...cfg.position),
      toT: new THREE.Vector3(...cfg.target),
      t: 0,
    };
  }, [preset, controls, camera]);

  useFrame((_, delta) => {
    if (!controls) return;
    const a = anim.current;
    if (a) {
      a.t = Math.min(1, a.t + delta / 0.9);
      const k = ease(a.t);
      v.p.lerpVectors(a.fromP, a.toP, k);
      v.t.lerpVectors(a.fromT, a.toT, k);
      camera.position.copy(v.p);
      controls.target.copy(v.t);
      controls.update();
      if (a.t >= 1) anim.current = null;
    } else {
      // keep the orbit target near the junction
      const tg = controls.target;
      const cx = THREE.MathUtils.clamp(tg.x, -90, 90);
      const cy = THREE.MathUtils.clamp(tg.y, 0, 12);
      const cz = THREE.MathUtils.clamp(tg.z, -90, 90);
      if (cx !== tg.x || cy !== tg.y || cz !== tg.z) {
        const dx = cx - tg.x;
        const dy = cy - tg.y;
        const dz = cz - tg.z;
        tg.set(cx, cy, cz);
        camera.position.x += dx;
        camera.position.y += dy;
        camera.position.z += dz;
      }
    }
  });
  return null;
}

function Lights() {
  return (
    <>
      <hemisphereLight args={['#c9d6ff', '#1a2433', 1.05]} />
      <ambientLight intensity={0.22} />
      <directionalLight
        position={[-70, 110, -45]}
        intensity={2.3}
        color="#fff1dc"
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-95}
        shadow-camera-right={95}
        shadow-camera-top={95}
        shadow-camera-bottom={-95}
        shadow-camera-near={10}
        shadow-camera-far={320}
        shadow-bias={-0.0004}
        shadow-normalBias={0.04}
        shadow-radius={4}
      />
      <directionalLight position={[80, 40, 90]} intensity={0.35} color="#9db4ff" />
    </>
  );
}

const SIGNAL_TEXT = { green: 'GREEN', yellow: 'YELLOW', red: 'RED' };

function ApproachLabel({ info }) {
  const [x, z] = localToWorld(info.dir, -STOP_LINE - 26, 4.2);
  const sig = info.signal || 'red';
  return (
    <Html position={[x, 8, z]} center zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
      <div
        className="min-w-[124px] select-none rounded-lg border bg-slate-950/80 px-2.5 py-1.5 text-[11px] leading-tight text-slate-200 shadow-lg backdrop-blur-sm"
        style={{ borderColor: `${DIRECTION_COLORS[info.dir]}66` }}
      >
        <div className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full" style={{ background: DIRECTION_COLORS[info.dir] }} />
          <span className="font-semibold uppercase tracking-wide" style={{ color: DIRECTION_COLORS[info.dir] }}>
            {DIRECTION_LABELS[info.dir]}
          </span>
          <span
            className="ml-auto rounded px-1 text-[9px] font-bold uppercase"
            style={{ color: DENSITY_COLORS[info.density] || '#94a3b8', background: `${DENSITY_COLORS[info.density] || '#94a3b8'}22` }}
          >
            {info.density || '—'}
          </span>
        </div>
        <div className="mt-1 tabular-nums">
          <span className="text-sm font-semibold text-white">{info.count}</span>
          <span className="text-slate-400"> vehicles (record)</span>
        </div>
        <div className="mt-1 flex items-center gap-1.5">
          <span
            className="rounded px-1.5 py-px text-[10px] font-bold"
            style={{ color: '#0b1220', background: SIGNAL_COLORS[sig] }}
          >
            {SIGNAL_TEXT[sig]}
          </span>
          {info.active && info.phaseState === 'green' && info.remaining != null ? (
            <span className="tabular-nums text-slate-300">{Math.max(0, Math.round(info.remaining))} s left</span>
          ) : info.waiting ? (
            <span className="tabular-nums text-slate-400">wait {Math.round(info.waiting)} s</span>
          ) : null}
          {info.scale > 1 ? <span className="ml-auto text-[10px] text-slate-400">1:{info.scale}</span> : null}
        </div>
      </div>
    </Html>
  );
}

const Labels = memo(function Labels({ perDir }) {
  return perDir.map((info) => <ApproachLabel key={info.dir} info={info} />);
});

class CanvasBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full items-center justify-center p-6 text-center text-sm text-slate-400">
          <div>
            <div className="mb-1 font-semibold text-slate-200">3D view unavailable</div>
            WebGL could not be initialised in this browser ({String(this.state.error?.message || this.state.error)}).
            The panels and sync check still work.
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function IntersectionScene({ playback, perDir, cameraPreset, showLabels = true }) {
  return (
    <CanvasBoundary>
      <Canvas
        shadows="percentage"
        dpr={[1, 2]}
        gl={{ antialias: true, powerPreference: 'high-performance' }}
        camera={{ position: CAMERA_PRESETS.iso.position, fov: 38, near: 1, far: 1200 }}
        onCreated={({ gl }) => gl.setClearColor(SCENE_COLORS.background)}
      >
        <color attach="background" args={[SCENE_COLORS.background]} />
        <fog attach="fog" args={[SCENE_COLORS.background, 170, 430]} />
        <SimDriver playback={playback} />
        <Lights />
        <Environment3D />
        <TrafficLights3D playback={playback} />
        <Vehicles3D playback={playback} />
        {showLabels ? <Labels perDir={perDir} /> : null}
        <OrbitControls
          makeDefault
          enableDamping
          dampingFactor={0.08}
          minDistance={10}
          maxDistance={320}
          maxPolarAngle={Math.PI / 2 - 0.035}
          target={[0, 0, 0]}
        />
        <CameraRig preset={cameraPreset} />
      </Canvas>
    </CanvasBoundary>
  );
}

export { DIRECTIONS };
