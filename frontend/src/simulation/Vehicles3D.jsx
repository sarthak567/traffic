// Renders the engine's vehicles as instanced low-poly models (one InstancedMesh
// per class and part). Reads the engine every frame — no React re-renders.
// Positions are interpolated between the last two fixed steps for smooth motion
// (render-only; the simulation state itself is untouched).
import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { getVehicleGeometries } from './vehicleGeometry.js';
import { CLASS_COLORS } from './colors.js';
import { VEHICLE_CLASSES, DIRECTIONS, APPROACH_THETA, STOP_LINE, laneOffset } from './layout.js';

const CAPACITY = 240; // per class
const PARTS = ['body', 'detail', 'head', 'tail'];

export default memo(function Vehicles3D({ playback }) {
  const geos = useMemo(() => getVehicleGeometries(), []);
  const materials = useMemo(
    () => ({
      body: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.28 }),
      detail: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.15 }),
      head: new THREE.MeshBasicMaterial({ color: new THREE.Color(1.0, 0.92, 0.72), toneMapped: false }),
      tail: new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }),
    }),
    [],
  );
  useEffect(() => () => Object.values(materials).forEach((m) => m.dispose()), [materials]);

  const meshes = useRef({});
  const tmp = useMemo(
    () => ({
      m: new THREE.Matrix4(),
      c: new THREE.Color(),
      brake: new THREE.Color(1.0, 0.1, 0.06),
      dim: new THREE.Color(0.3, 0.025, 0.02),
      white: new THREE.Color(1, 1, 1),
      classColor: Object.fromEntries(VEHICLE_CLASSES.map((c) => [c, new THREE.Color(CLASS_COLORS[c])])),
      rot: Object.fromEntries(DIRECTIONS.map((d) => [d, [Math.cos(APPROACH_THETA[d]), Math.sin(APPROACH_THETA[d])]])),
      counts: {},
    }),
    [],
  );

  useLayoutEffect(() => {
    for (const cls of VEHICLE_CLASSES) {
      const set = meshes.current[cls];
      if (!set) continue;
      // create instanceColor buffers up-front so the shaders compile with them
      set.body?.setColorAt(0, tmp.white);
      set.tail?.setColorAt(0, tmp.white);
      for (const p of PARTS) if (set[p]) set[p].count = 0;
    }
  }, [tmp]);

  useFrame(() => {
    const eng = playback.engine;
    const alpha = eng.alphaFor(playback.time);
    const counts = tmp.counts;
    for (const cls of VEHICLE_CLASSES) counts[cls] = 0;
    const m = tmp.m;
    eng.forEachVehicle((v) => {
      const set = meshes.current[v.cls];
      if (!set) return;
      const i = counts[v.cls];
      if (i >= CAPACITY) return;
      counts[v.cls] = i + 1;
      const s = v.ps + (v.s - v.ps) * alpha;
      const lx = -STOP_LINE + s - v.len / 2;
      let lz = laneOffset(v.lane);
      if (v.cls === 'motorcycle') lz += v.id % 2 ? 0.6 : -0.6;
      const [c, sn] = tmp.rot[v.dir];
      // rotation about +Y by the approach angle, then translation
      m.set(c, 0, sn, lx * c + lz * sn, 0, 1, 0, 0, -sn, 0, c, -lx * sn + lz * c, 0, 0, 0, 1);
      for (const p of PARTS) set[p].setMatrixAt(i, m);
      tmp.c.copy(tmp.classColor[v.cls]).multiplyScalar(0.78 + 0.36 * v.tint);
      set.body.setColorAt(i, tmp.c);
      const braking = v.a < -0.8 || (!v.passed && v.v < 0.25);
      set.tail.setColorAt(i, braking ? tmp.brake : tmp.dim);
    });
    for (const cls of VEHICLE_CLASSES) {
      const set = meshes.current[cls];
      if (!set) continue;
      for (const p of PARTS) {
        const mesh = set[p];
        mesh.count = counts[cls];
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
    }
  }, 0);

  return (
    <group>
      {VEHICLE_CLASSES.map((cls) =>
        PARTS.map((part) => (
          <instancedMesh
            key={`${cls}-${part}`}
            ref={(el) => {
              if (!el) return;
              if (!meshes.current[cls]) meshes.current[cls] = {};
              meshes.current[cls][part] = el;
            }}
            args={[geos[cls][part], materials[part], CAPACITY]}
            castShadow={part === 'body' || part === 'detail'}
            receiveShadow={part === 'body'}
            frustumCulled={false}
          />
        )),
      )}
    </group>
  );
});
