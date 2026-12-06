// Low-poly vehicle models built from boxes and cylinders, merged into one
// geometry per (class, part) so each part renders as a single InstancedMesh.
// Local frame: +X = forward, Y up, origin at the centre of the footprint on
// the ground. Parts:
//   body   — painted panels (vertex colour white, tinted per instance with the class colour)
//   detail — glass, tyres, bumpers, rider (fixed vertex colours)
//   head   — headlights (unlit, bright)
//   tail   — tail/brake lights (unlit, per-instance brightness)
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const GLASS = '#1c2a3d';
const TYRE = '#0c0e12';
const TRIM = '#1f2630';
const RIDER = '#3a4352';

function colorize(geo, color) {
  const c = new THREE.Color(color);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

function box(w, h, d, x, y, z, color = '#ffffff') {
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate(x, y, z);
  return colorize(g, color);
}

function wheel(r, width, x, z) {
  const g = new THREE.CylinderGeometry(r, r, width, 14);
  g.rotateX(Math.PI / 2);
  g.translate(x, r, z);
  return colorize(g, TYRE);
}

function wheels4(r, width, xs, halfTrack) {
  const out = [];
  for (const x of xs) {
    out.push(wheel(r, width, x, halfTrack));
    out.push(wheel(r, width, x, -halfTrack));
  }
  return out;
}

function pair(w, h, d, x, y, zAbs, color) {
  return [box(w, h, d, x, y, zAbs, color), box(w, h, d, x, y, -zAbs, color)];
}

const BUILDERS = {
  car() {
    return {
      body: [box(4.4, 0.62, 1.8, 0, 0.61, 0), box(1.95, 0.08, 1.5, -0.3, 1.52, 0), box(1.25, 0.1, 1.7, 1.45, 0.96, 0)],
      detail: [
        box(2.3, 0.56, 1.6, -0.25, 1.2, 0, GLASS),
        ...wheels4(0.33, 0.24, [1.38, -1.38], 0.8),
        box(0.14, 0.22, 1.84, 2.18, 0.42, 0, TRIM),
        box(0.14, 0.22, 1.84, -2.18, 0.42, 0, TRIM),
      ],
      head: pair(0.06, 0.14, 0.34, 2.21, 0.74, 0.6),
      tail: pair(0.06, 0.14, 0.34, -2.21, 0.76, 0.6),
    };
  },
  motorcycle() {
    return {
      body: [box(1.2, 0.32, 0.34, 0.05, 0.72, 0), box(0.32, 0.42, 0.42, 0.68, 0.96, 0), box(0.3, 0.3, 0.3, -0.12, 1.74, 0)],
      detail: [
        wheel(0.32, 0.12, 0.72, 0),
        wheel(0.32, 0.12, -0.72, 0),
        box(0.62, 0.1, 0.3, -0.25, 0.93, 0, TRIM),
        box(0.36, 0.6, 0.44, -0.18, 1.3, 0, RIDER),
        box(0.46, 0.12, 0.62, 0.12, 1.42, 0, RIDER),
        box(0.06, 0.06, 0.72, 0.55, 1.16, 0, TRIM),
      ],
      head: [box(0.05, 0.12, 0.18, 0.86, 1.0, 0)],
      tail: [box(0.05, 0.1, 0.16, -0.62, 0.86, 0)],
    };
  },
  bus() {
    return {
      body: [box(11.5, 2.3, 2.5, 0, 1.6, 0), box(11.1, 0.24, 2.3, 0, 2.86, 0)],
      detail: [
        box(10.9, 0.82, 2.54, 0.05, 2.06, 0, GLASS),
        box(0.06, 1.25, 2.2, 5.75, 1.86, 0, GLASS),
        box(0.06, 0.7, 2.0, -5.75, 2.1, 0, GLASS),
        ...wheels4(0.52, 0.32, [3.9, -3.4], 1.1),
        box(0.16, 0.3, 2.52, 5.72, 0.55, 0, TRIM),
        box(0.16, 0.3, 2.52, -5.72, 0.55, 0, TRIM),
        box(0.08, 0.28, 1.6, 5.76, 2.62, 0, '#0b1018'),
      ],
      head: pair(0.06, 0.2, 0.42, 5.77, 0.82, 0.85),
      tail: pair(0.06, 0.24, 0.3, -5.77, 0.95, 0.95),
    };
  },
  truck() {
    return {
      body: [box(2.1, 2.2, 2.4, 3.2, 1.65, 0), box(6.1, 2.8, 2.45, -1.15, 2.15, 0)],
      detail: [
        box(8.3, 0.3, 1.9, 0, 0.62, 0, TRIM),
        box(0.06, 0.9, 2.1, 4.26, 2.2, 0, GLASS),
        box(0.9, 0.66, 2.42, 3.62, 2.24, 0, GLASS),
        box(0.12, 2.3, 2.3, 2.08, 1.85, 0, TRIM),
        ...wheels4(0.5, 0.34, [3.1, -1.9, -3.1], 1.05),
        box(0.16, 0.3, 2.42, 4.2, 0.62, 0, TRIM),
      ],
      head: pair(0.06, 0.18, 0.4, 4.27, 0.95, 0.85),
      tail: pair(0.06, 0.2, 0.3, -4.22, 1.0, 0.95),
    };
  },
};

let cache = null;

/** { car: {body, detail, head, tail}, ... } merged BufferGeometries (cached). */
export function getVehicleGeometries() {
  if (cache) return cache;
  cache = {};
  for (const [cls, build] of Object.entries(BUILDERS)) {
    const parts = build();
    cache[cls] = {};
    for (const [part, geos] of Object.entries(parts)) {
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      merged.computeBoundingSphere();
      cache[cls][part] = merged;
    }
  }
  return cache;
}
