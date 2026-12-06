// Static scenery of the four-way intersection: ground, roads, lane markings,
// stop lines, zebra crossings, sidewalks + kerbs, low-poly buildings, trees and
// street lamps. Everything is generated deterministically (seeded PRNG) and
// merged / instanced to keep draw calls low.
import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  DIRECTIONS,
  APPROACH_THETA,
  HALF_ROAD,
  LANE_WIDTH,
  STOP_LINE,
  CROSSWALK_INNER,
  CROSSWALK_OUTER,
  ROAD_END,
  SIDEWALK_WIDTH,
  SIDEWALK_HEIGHT,
  localToWorld,
} from './layout.js';
import { SCENE_COLORS } from './colors.js';
import { mulberry32 } from './engine.js';

const MARK_Y = 0.034;
const QUADRANTS = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

function colorize(geo, color) {
  const c = new THREE.Color(color);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set([c.r, c.g, c.b], i * 3);
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

/** Flat strip in a local approach frame -> world instance matrix (T * R * S). */
function stripMatrix(dir, lx, lz, sx, sz, y = MARK_Y) {
  const [x, z] = localToWorld(dir, lx, lz);
  const m = new THREE.Matrix4().makeRotationY(APPROACH_THETA[dir]);
  m.scale(new THREE.Vector3(sx, 1, sz));
  m.setPosition(x, y, z);
  return m;
}

function buildMarkings() {
  const white = [];
  const yellow = [];
  const arrows = [];
  const edgeStart = -CROSSWALK_OUTER - 0.6;
  const edgeEnd = -ROAD_END;
  const eLen = edgeStart - edgeEnd;
  const eC = (edgeStart + edgeEnd) / 2;
  for (const dir of DIRECTIONS) {
    // stop line across the two inbound lanes
    white.push(stripMatrix(dir, -STOP_LINE, HALF_ROAD / 2 + 0.1, 0.5, HALF_ROAD - 0.4));
    // zebra crossing (stripes run along the direction of travel)
    const cx = -(CROSSWALK_INNER + CROSSWALK_OUTER) / 2;
    for (let k = 0; k < 13; k++) white.push(stripMatrix(dir, cx, -6.0 + k, CROSSWALK_OUTER - CROSSWALK_INNER, 0.5));
    // edge lines
    white.push(stripMatrix(dir, eC, HALF_ROAD - 0.3, eLen, 0.15));
    white.push(stripMatrix(dir, eC, -(HALF_ROAD - 0.3), eLen, 0.15));
    // double yellow centre line
    yellow.push(stripMatrix(dir, eC, 0.17, eLen, 0.12));
    yellow.push(stripMatrix(dir, eC, -0.17, eLen, 0.12));
    // inbound lane divider: solid on the final approach, dashed further out
    const solidA = -STOP_LINE - 0.3;
    const solidB = -STOP_LINE - 26;
    white.push(stripMatrix(dir, (solidA + solidB) / 2, LANE_WIDTH, solidA - solidB, 0.15));
    for (let x = solidB - 6; x - 3 > -ROAD_END; x -= 9) white.push(stripMatrix(dir, x - 1.5, LANE_WIDTH, 3, 0.15));
    // outbound lane divider (dashed)
    for (let x = -CROSSWALK_OUTER - 2; x - 3 > -ROAD_END; x -= 9) white.push(stripMatrix(dir, x - 1.5, -LANE_WIDTH, 3, 0.15));
    // straight-ahead arrows in both inbound lanes
    for (const lane of [0, 1]) arrows.push(stripMatrix(dir, -STOP_LINE - 10, LANE_WIDTH * (0.5 + lane), 1, 1));
  }
  return { white, yellow, arrows };
}

function arrowGeometry() {
  const s = new THREE.Shape();
  s.moveTo(-2.4, -0.14);
  s.lineTo(0.4, -0.14);
  s.lineTo(0.4, -0.5);
  s.lineTo(1.7, 0);
  s.lineTo(0.4, 0.5);
  s.lineTo(0.4, 0.14);
  s.lineTo(-2.4, 0.14);
  s.closePath();
  const g = new THREE.ShapeGeometry(s);
  g.rotateX(-Math.PI / 2);
  return g;
}

function sidewalkGeometries() {
  const walks = [];
  const kerbs = [];
  const len = ROAD_END - HALF_ROAD;
  for (const [sx, sz] of QUADRANTS) {
    // along the north/south arm
    let g = new THREE.BoxGeometry(SIDEWALK_WIDTH, SIDEWALK_HEIGHT, len);
    g.translate(sx * (HALF_ROAD + SIDEWALK_WIDTH / 2), SIDEWALK_HEIGHT / 2, sz * (HALF_ROAD + len / 2));
    walks.push(g);
    // along the east/west arm
    const len2 = ROAD_END - HALF_ROAD - SIDEWALK_WIDTH;
    g = new THREE.BoxGeometry(len2, SIDEWALK_HEIGHT, SIDEWALK_WIDTH);
    g.translate(sx * (HALF_ROAD + SIDEWALK_WIDTH + len2 / 2), SIDEWALK_HEIGHT / 2, sz * (HALF_ROAD + SIDEWALK_WIDTH / 2));
    walks.push(g);
    // kerb stones on the road edge
    g = new THREE.BoxGeometry(0.24, SIDEWALK_HEIGHT + 0.04, len);
    g.translate(sx * (HALF_ROAD + 0.12), (SIDEWALK_HEIGHT + 0.04) / 2, sz * (HALF_ROAD + len / 2));
    kerbs.push(g);
    g = new THREE.BoxGeometry(len, SIDEWALK_HEIGHT + 0.04, 0.24);
    g.translate(sx * (HALF_ROAD + len / 2), (SIDEWALK_HEIGHT + 0.04) / 2, sz * (HALF_ROAD + 0.12));
    kerbs.push(g);
  }
  const walk = mergeGeometries(walks);
  const kerb = mergeGeometries(kerbs);
  walks.concat(kerbs).forEach((x) => x.dispose());
  return { walk, kerb };
}

function buildingList() {
  const rng = mulberry32(20261205);
  const colors = SCENE_COLORS.building;
  const pick = () => colors[Math.floor(rng() * colors.length) % colors.length];
  const list = [];
  for (const [sx, sz] of QUADRANTS) {
    let x = 15 + rng() * 3;
    while (x < 168) {
      const w = 10 + rng() * 10;
      const d = 9 + rng() * 9;
      const h = (x < 70 ? 8 : 6) + rng() * (x < 70 ? 24 : 16);
      list.push({ x: sx * (x + w / 2), z: sz * (13.5 + d / 2), w, d, h, color: pick() });
      x += w + 3 + rng() * 6;
    }
    let z = 35 + rng() * 3;
    while (z < 168) {
      const w = 9 + rng() * 9;
      const d = 10 + rng() * 10;
      const h = (z < 70 ? 8 : 6) + rng() * (z < 70 ? 22 : 16);
      list.push({ x: sx * (13.5 + w / 2), z: sz * (z + d / 2), w, d, h, color: pick() });
      z += d + 3 + rng() * 6;
    }
    for (const [cx, cz] of [
      [56, 58],
      [98, 54],
      [60, 102],
      [104, 104],
    ]) {
      if (rng() < 0.25) continue;
      const w = 12 + rng() * 12;
      const d = 12 + rng() * 12;
      const h = 12 + rng() * 34;
      list.push({ x: sx * (cx + rng() * 8), z: sz * (cz + rng() * 8), w, d, h, color: pick() });
    }
  }
  return { list, rng };
}

function buildingGeometry() {
  const { list, rng } = buildingList();
  const geos = [];
  const TILE_W = 16; // one texture tile = 4 window bays x 4 floors
  const TILE_H = 14.4;
  for (const b of list) {
    const g = new THREE.BoxGeometry(b.w, b.h, b.d);
    const uv = g.attributes.uv;
    for (let face = 0; face < 6; face++) {
      for (let k = 0; k < 4; k++) {
        const i = face * 4 + k;
        if (face === 2 || face === 3) {
          uv.setXY(i, 0.01, 0.01); // roof / floor: plain wall texel, no windows
          continue;
        }
        const horiz = face < 2 ? b.d : b.w;
        uv.setXY(i, uv.getX(i) * (horiz / TILE_W) + b.x * 0.013, uv.getY(i) * (b.h / TILE_H));
      }
    }
    g.translate(b.x, b.h / 2, b.z);
    geos.push(colorize(g, b.color));
    // rooftop units
    const units = 1 + Math.floor(rng() * 3);
    for (let u = 0; u < units; u++) {
      const uw = 1.5 + rng() * 3;
      const ud = 1.5 + rng() * 3;
      const uh = 0.8 + rng() * 1.8;
      const r = new THREE.BoxGeometry(uw, uh, ud);
      const ruv = r.attributes.uv;
      for (let i = 0; i < ruv.count; i++) ruv.setXY(i, 0.01, 0.01);
      r.translate(b.x + (rng() - 0.5) * (b.w - uw - 1), b.h + uh / 2, b.z + (rng() - 0.5) * (b.d - ud - 1));
      geos.push(colorize(r, '#3a4250'));
    }
  }
  const merged = mergeGeometries(geos);
  geos.forEach((g) => g.dispose());
  return merged;
}

function windowTextures() {
  const size = 256;
  const cell = size / 4;
  const rng = mulberry32(77);
  const mk = () => {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    return c;
  };
  const diffuse = mk();
  const emissive = mk();
  const d = diffuse.getContext('2d');
  const e = emissive.getContext('2d');
  d.fillStyle = '#d6dbe2';
  d.fillRect(0, 0, size, size);
  e.fillStyle = '#000000';
  e.fillRect(0, 0, size, size);
  for (let r = 0; r < 4; r++) {
    for (let col = 0; col < 4; col++) {
      const x = col * cell + 12;
      const y = r * cell + 12;
      const w = cell - 24;
      const h = cell - 22;
      d.fillStyle = '#2c3746';
      d.fillRect(x, y, w, h);
      if (rng() < 0.42) {
        const warm = ['#ffd27a', '#ffe3a3', '#ffc861', '#f9e7c0'][Math.floor(rng() * 4)];
        e.fillStyle = warm;
        e.globalAlpha = 0.55 + rng() * 0.45;
        e.fillRect(x, y, w, h);
        e.globalAlpha = 1;
      }
    }
  }
  const toTex = (canvas) => {
    const t = new THREE.CanvasTexture(canvas);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  };
  return { map: toTex(diffuse), emissiveMap: toTex(emissive) };
}

function treeMatrices() {
  const rng = mulberry32(4242);
  const out = [];
  for (const dir of DIRECTIONS) {
    for (const side of [1, -1]) {
      for (let x = -26 - (side > 0 ? 0 : 9); x > -ROAD_END + 14; x -= 18) {
        const [wx, wz] = localToWorld(dir, x + (rng() - 0.5) * 2, side * (HALF_ROAD + 2.6));
        out.push({ x: wx, z: wz, s: 0.85 + rng() * 0.45, c: Math.floor(rng() * 3) });
      }
    }
  }
  // a few trees in the corner plazas and between buildings
  for (const [sx, sz] of QUADRANTS) {
    for (let k = 0; k < 7; k++) {
      out.push({ x: sx * (40 + rng() * 90), z: sz * (34 + rng() * 4), s: 0.7 + rng() * 0.5, c: Math.floor(rng() * 3), skip: true });
    }
  }
  return out.filter((t) => !t.skip || Math.abs(t.x) > 14);
}

function lampMatrices() {
  const out = [];
  for (const dir of DIRECTIONS) {
    for (let x = -30; x > -ROAD_END + 14; x -= 36) {
      const [wx, wz] = localToWorld(dir, x, -(HALF_ROAD + 1.0));
      const m = new THREE.Matrix4().makeRotationY(APPROACH_THETA[dir]);
      m.setPosition(wx, 0, wz);
      out.push(m);
    }
  }
  return out;
}

function lampGeometries() {
  const pole = new THREE.CylinderGeometry(0.08, 0.12, 7, 8);
  pole.translate(0, 3.5, 0);
  const arm = new THREE.BoxGeometry(0.08, 0.08, 1.9);
  arm.translate(0, 6.95, 0.9);
  const body = mergeGeometries([pole.toNonIndexed(), arm.toNonIndexed()]);
  pole.dispose();
  arm.dispose();
  const head = new THREE.BoxGeometry(0.34, 0.12, 0.7);
  head.translate(0, 6.86, 1.75);
  return { body, head };
}

function useInstanceMatrices(ref, matrices, colors) {
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    matrices.forEach((m, i) => mesh.setMatrixAt(i, m));
    if (colors) colors.forEach((c, i) => mesh.setColorAt(i, c));
    mesh.count = matrices.length;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
  }, [ref, matrices, colors]);
}

function Markings() {
  const data = useMemo(() => {
    const plane = new THREE.PlaneGeometry(1, 1);
    plane.rotateX(-Math.PI / 2);
    return { plane, arrow: arrowGeometry(), ...buildMarkings() };
  }, []);
  useEffect(() => () => [data.plane, data.arrow].forEach((g) => g.dispose()), [data]);
  const white = useRef();
  const yellow = useRef();
  const arrows = useRef();
  useInstanceMatrices(white, data.white);
  useInstanceMatrices(yellow, data.yellow);
  useInstanceMatrices(arrows, data.arrows);
  return (
    <group>
      <instancedMesh ref={white} args={[data.plane, undefined, data.white.length]} receiveShadow>
        <meshStandardMaterial color={SCENE_COLORS.marking} roughness={0.7} polygonOffset polygonOffsetFactor={-2} />
      </instancedMesh>
      <instancedMesh ref={yellow} args={[data.plane, undefined, data.yellow.length]} receiveShadow>
        <meshStandardMaterial color={SCENE_COLORS.markingYellow} roughness={0.7} polygonOffset polygonOffsetFactor={-2} />
      </instancedMesh>
      <instancedMesh ref={arrows} args={[data.arrow, undefined, data.arrows.length]} receiveShadow>
        <meshStandardMaterial color={SCENE_COLORS.marking} roughness={0.7} polygonOffset polygonOffsetFactor={-2} />
      </instancedMesh>
    </group>
  );
}

function Roads() {
  const span = ROAD_END * 2;
  const w = HALF_ROAD * 2;
  return (
    <group>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, 0]} receiveShadow>
        <planeGeometry args={[1400, 1400]} />
        <meshStandardMaterial color={SCENE_COLORS.grass} roughness={1} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 0]} receiveShadow>
        <planeGeometry args={[w, span]} />
        <meshStandardMaterial color={SCENE_COLORS.asphalt} roughness={0.92} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.021, 0]} receiveShadow>
        <planeGeometry args={[span, w]} />
        <meshStandardMaterial color={SCENE_COLORS.asphalt} roughness={0.92} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.026, 0]} receiveShadow>
        <planeGeometry args={[w, w]} />
        <meshStandardMaterial color={SCENE_COLORS.junction} roughness={0.9} />
      </mesh>
    </group>
  );
}

function Sidewalks() {
  const g = useMemo(() => sidewalkGeometries(), []);
  useEffect(() => () => Object.values(g).forEach((x) => x.dispose()), [g]);
  return (
    <group>
      <mesh geometry={g.walk} receiveShadow castShadow>
        <meshStandardMaterial color={SCENE_COLORS.sidewalk} roughness={0.95} />
      </mesh>
      <mesh geometry={g.kerb} receiveShadow>
        <meshStandardMaterial color={SCENE_COLORS.kerb} roughness={0.8} />
      </mesh>
    </group>
  );
}

function Buildings() {
  const geo = useMemo(() => buildingGeometry(), []);
  const tex = useMemo(() => windowTextures(), []);
  useEffect(
    () => () => {
      geo.dispose();
      tex.map.dispose();
      tex.emissiveMap.dispose();
    },
    [geo, tex],
  );
  return (
    <mesh geometry={geo} castShadow receiveShadow>
      <meshStandardMaterial
        vertexColors
        map={tex.map}
        emissiveMap={tex.emissiveMap}
        emissive="#ffffff"
        emissiveIntensity={0.9}
        roughness={0.85}
        metalness={0.05}
      />
    </mesh>
  );
}

function Trees() {
  const data = useMemo(() => {
    const trees = treeMatrices();
    const trunk = new THREE.CylinderGeometry(0.15, 0.22, 2.4, 6);
    trunk.translate(0, 1.2, 0);
    const canopy = new THREE.IcosahedronGeometry(1.55, 0);
    canopy.translate(0, 3.5, 0);
    const trunkM = [];
    const canopyM = [];
    const canopyC = [];
    const greens = SCENE_COLORS.canopy.map((c) => new THREE.Color(c));
    for (const t of trees) {
      const m = new THREE.Matrix4().makeScale(t.s, t.s, t.s);
      m.setPosition(t.x, 0, t.z);
      trunkM.push(m);
      canopyM.push(m);
      canopyC.push(greens[t.c]);
    }
    return { trunk, canopy, trunkM, canopyM, canopyC };
  }, []);
  useEffect(() => () => [data.trunk, data.canopy].forEach((g) => g.dispose()), [data]);
  const trunkRef = useRef();
  const canopyRef = useRef();
  useInstanceMatrices(trunkRef, data.trunkM);
  useInstanceMatrices(canopyRef, data.canopyM, data.canopyC);
  return (
    <group>
      <instancedMesh ref={trunkRef} args={[data.trunk, undefined, data.trunkM.length]} castShadow>
        <meshStandardMaterial color={SCENE_COLORS.trunk} roughness={0.9} />
      </instancedMesh>
      <instancedMesh ref={canopyRef} args={[data.canopy, undefined, data.canopyM.length]} castShadow receiveShadow>
        <meshStandardMaterial color="#ffffff" roughness={0.85} flatShading />
      </instancedMesh>
    </group>
  );
}

function StreetLamps() {
  const data = useMemo(() => ({ ...lampGeometries(), matrices: lampMatrices() }), []);
  useEffect(() => () => [data.body, data.head].forEach((g) => g.dispose()), [data]);
  const bodyRef = useRef();
  const headRef = useRef();
  useInstanceMatrices(bodyRef, data.matrices);
  useInstanceMatrices(headRef, data.matrices);
  return (
    <group>
      <instancedMesh ref={bodyRef} args={[data.body, undefined, data.matrices.length]} castShadow>
        <meshStandardMaterial color={SCENE_COLORS.pole} roughness={0.6} metalness={0.4} />
      </instancedMesh>
      <instancedMesh ref={headRef} args={[data.head, undefined, data.matrices.length]}>
        <meshBasicMaterial color="#ffe2a8" toneMapped={false} />
      </instancedMesh>
    </group>
  );
}

export default memo(function Environment3D() {
  return (
    <group>
      <Roads />
      <Markings />
      <Sidewalks />
      <Buildings />
      <Trees />
      <StreetLamps />
    </group>
  );
});
