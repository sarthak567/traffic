// One mast-arm traffic light per approach. The lamp state is read every frame
// from the engine, whose signal per approach comes from the backend run's
// signal history at the current sim time (the simulation never decides it).
import { memo, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { DIRECTIONS, APPROACH_THETA, STOP_LINE, HALF_ROAD, LANE_WIDTH } from './layout.js';
import { SIGNAL_COLORS, SCENE_COLORS } from './colors.js';

// Local approach frame: vehicles drive along +X, inbound lanes on +Z, kerb at z = HALF_ROAD.
const POLE_X = -STOP_LINE - 1.4;
const POLE_Z = HALF_ROAD + 1.1;
const POLE_H = 6.5;
const ARM_Y = 6.2;
const HEAD_Z = LANE_WIDTH; // above the divider between the two inbound lanes
const HEAD_Y = 5.15;
const LAMP_DY = 0.42;
const LAMPS = [
  ['red', HEAD_Y + LAMP_DY],
  ['yellow', HEAD_Y],
  ['green', HEAD_Y - LAMP_DY],
];
const UNLIT = { red: '#2a0b0b', yellow: '#2a2208', green: '#0a2412' };

let glowTexture = null;
function getGlowTexture() {
  if (glowTexture) return glowTexture;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,255,255,0.75)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.18)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  glowTexture = new THREE.CanvasTexture(canvas);
  glowTexture.colorSpace = THREE.SRGBColorSpace;
  return glowTexture;
}

const TrafficLight = memo(function TrafficLight({ dir, playback }) {
  const lampMats = useRef({});
  const glow = useRef();
  const glowMat = useRef();
  const applied = useRef(null);
  const tex = useMemo(() => getGlowTexture(), []);
  const lit = useMemo(() => Object.fromEntries(Object.entries(SIGNAL_COLORS).map(([k, v]) => [k, new THREE.Color(v)])), []);
  const unlit = useMemo(() => Object.fromEntries(Object.entries(UNLIT).map(([k, v]) => [k, new THREE.Color(v)])), []);

  useFrame(() => {
    const sig = playback.engine.approaches[dir]?.signal ?? 'red';
    if (sig === applied.current) return;
    applied.current = sig;
    for (const [name] of LAMPS) {
      const m = lampMats.current[name];
      if (!m) continue;
      const on = name === sig;
      m.color.copy(on ? lit[name] : unlit[name]);
      m.emissive.copy(lit[name]);
      m.emissiveIntensity = on ? 4.5 : 0.04;
    }
    const y = LAMPS.find(([n]) => n === sig)?.[1] ?? HEAD_Y;
    if (glow.current) glow.current.position.set(POLE_X - 0.32, y, HEAD_Z);
    if (glowMat.current) glowMat.current.color.copy(lit[sig] || lit.red);
  }, 0);

  return (
    <group rotation={[0, APPROACH_THETA[dir], 0]}>
      {/* pole + base */}
      <mesh position={[POLE_X, POLE_H / 2, POLE_Z]} castShadow>
        <cylinderGeometry args={[0.13, 0.16, POLE_H, 12]} />
        <meshStandardMaterial color={SCENE_COLORS.pole} roughness={0.6} metalness={0.4} />
      </mesh>
      <mesh position={[POLE_X, 0.25, POLE_Z]} castShadow>
        <cylinderGeometry args={[0.3, 0.34, 0.5, 12]} />
        <meshStandardMaterial color={SCENE_COLORS.pole} roughness={0.7} />
      </mesh>
      {/* mast arm over the inbound lanes */}
      <mesh position={[POLE_X, ARM_Y, (POLE_Z + HEAD_Z - 0.9) / 2]} castShadow>
        <boxGeometry args={[0.14, 0.14, POLE_Z - HEAD_Z + 0.9]} />
        <meshStandardMaterial color={SCENE_COLORS.pole} roughness={0.6} metalness={0.4} />
      </mesh>
      <mesh position={[POLE_X, (ARM_Y + HEAD_Y + 0.7) / 2, HEAD_Z]}>
        <boxGeometry args={[0.06, ARM_Y - HEAD_Y - 0.7, 0.06]} />
        <meshStandardMaterial color={SCENE_COLORS.pole} />
      </mesh>
      {/* housing + backplate */}
      <mesh position={[POLE_X, HEAD_Y, HEAD_Z]} castShadow>
        <boxGeometry args={[0.42, 1.38, 0.52]} />
        <meshStandardMaterial color={SCENE_COLORS.housing} roughness={0.5} metalness={0.2} />
      </mesh>
      <mesh position={[POLE_X + 0.23, HEAD_Y, HEAD_Z]}>
        <boxGeometry args={[0.04, 1.72, 0.86]} />
        <meshStandardMaterial color="#0b0f17" roughness={0.8} />
      </mesh>
      {LAMPS.map(([name, y]) => (
        <group key={name}>
          <mesh position={[POLE_X - 0.215, y, HEAD_Z]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.16, 0.16, 0.05, 20]} />
            <meshStandardMaterial
              ref={(m) => {
                if (m) lampMats.current[name] = m;
              }}
              color={UNLIT[name]}
              emissive={SIGNAL_COLORS[name]}
              emissiveIntensity={0.04}
              roughness={0.3}
              toneMapped={false}
            />
          </mesh>
          {/* visor */}
          <mesh position={[POLE_X - 0.34, y + 0.19, HEAD_Z]}>
            <boxGeometry args={[0.26, 0.03, 0.4]} />
            <meshStandardMaterial color={SCENE_COLORS.housing} />
          </mesh>
        </group>
      ))}
      <sprite ref={glow} position={[POLE_X - 0.32, HEAD_Y + LAMP_DY, HEAD_Z]} scale={[2.6, 2.6, 1]}>
        <spriteMaterial
          ref={glowMat}
          map={tex}
          color={SIGNAL_COLORS.red}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          transparent
          opacity={0.95}
          toneMapped={false}
        />
      </sprite>
    </group>
  );
});

export default memo(function TrafficLights3D({ playback }) {
  return DIRECTIONS.map((dir) => <TrafficLight key={dir} dir={dir} playback={playback} />);
});
