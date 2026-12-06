// Geometry of the simulated four-way intersection (pure JS, no React/three).
// Units are metres. Shared by the micro-simulation engine and the 3D scene.
//
// World coordinate convention (three.js, Y up):
//   north road along -Z, south road along +Z, east road along +X, west road along -X.
//   Top-down view with north at the top of the screen has east on the right.
//
// "north approach" = vehicles coming FROM the north, driving south (+Z) toward
// the junction; they wait at the north stop line. Same idea for the others.
//
// TRAFFIC DRIVES ON THE RIGHT. Every approach is described in one shared local
// frame (the "west approach" frame): vehicles move along local +X toward the
// junction centre at the origin, the inbound lanes are on local +Z (the
// driver's right-hand side), the outbound lanes of the same road on local -Z.
// `localToWorld` rotates that frame into place for each approach.

export const DIRECTIONS = ['north', 'south', 'east', 'west'];

export const LANE_WIDTH = 3.5;
export const LANES_PER_DIRECTION = 2;
/** Half the road width (2 lanes in + 2 lanes out) = half size of the junction box. */
export const HALF_ROAD = LANE_WIDTH * LANES_PER_DIRECTION; // 7 m
/** Zebra crossing band, measured as distance from the junction centre. */
export const CROSSWALK_INNER = 8.0;
export const CROSSWALK_OUTER = 11.0;
/** Stop line distance from the junction centre. */
export const STOP_LINE = 12.0;
/** Far end of every road arm (distance from the centre). */
export const ROAD_END = 190;
export const SIDEWALK_WIDTH = 4.0;
export const SIDEWALK_HEIGHT = 0.18;

// Engine 1-D coordinate `s`: position of a vehicle's FRONT bumper along its
// path, measured from its stop line (s < 0 approaching, s >= 0 past the line).
/** Front bumper position where new vehicles appear (far end of the arm). */
export const SPAWN_S = -(ROAD_END - STOP_LINE - 10); // -168
/** The vehicle front enters the junction (conflict) box here. */
export const BOX_ENTRY_S = STOP_LINE - HALF_ROAD; // 5
/** The vehicle rear has left the junction box once s - length > BOX_EXIT_S. */
export const BOX_EXIT_S = STOP_LINE + HALF_ROAD; // 19
/** Vehicles are removed once their rear passes this point on the far arm. */
export const DESPAWN_S = STOP_LINE + ROAD_END - 12; // 190

/** Rotation (radians about +Y) that maps the local approach frame to world. */
export const APPROACH_THETA = {
  west: 0, // heading +X
  north: -Math.PI / 2, // heading +Z (south)
  east: Math.PI, // heading -X (west)
  south: Math.PI / 2, // heading -Z (north)
};

/** Local approach-frame point (lx along travel, lz to the right) -> world [x, z]. */
export function localToWorld(dir, lx, lz) {
  const th = APPROACH_THETA[dir];
  const c = Math.cos(th);
  const s = Math.sin(th);
  return [lx * c + lz * s, -lx * s + lz * c];
}

/** Lateral offset (local z) of the centre of inbound lane `lane` (0 = inner, 1 = kerb side). */
export function laneOffset(lane) {
  return LANE_WIDTH * (0.5 + lane);
}

/** Perpendicular approaches conflict for straight-through movements. */
export function conflicts(a, b) {
  const ns = (d) => d === 'north' || d === 'south';
  return ns(a) !== ns(b);
}

// Vehicle classes: dimensions (m) and kinematics used by the engine.
export const VEHICLE_SPECS = {
  car: { length: 4.4, width: 1.8, height: 1.6, v0: 12.5, accel: 2.6 },
  motorcycle: { length: 2.1, width: 0.8, height: 1.9, v0: 13.5, accel: 3.2 },
  bus: { length: 11.5, width: 2.5, height: 3.1, v0: 10.5, accel: 1.7 },
  truck: { length: 8.5, width: 2.45, height: 3.5, v0: 10.5, accel: 1.8 },
};

export const VEHICLE_CLASSES = ['car', 'motorcycle', 'bus', 'truck'];

/** Max vehicle models rendered per approach (spec §11). */
export const MAX_MODELS_PER_APPROACH = 14;

/**
 * Visualisation scaling (spec §11): at most 14 models per approach. If the
 * record count exceeds 14, each model represents k = ceil(count / 14) real
 * vehicles and ceil(count / k) models are shown, so models * k - count is in
 * [0, k) — the displayed fleet never over- or under-states the record by a
 * whole model.
 */
export function scaleCount(count) {
  const c = Math.max(0, Math.round(Number(count) || 0));
  if (c === 0) return { count: 0, scale: 1, target: 0 };
  const scale = Math.max(1, Math.ceil(c / MAX_MODELS_PER_APPROACH));
  return { count: c, scale, target: Math.ceil(c / scale) };
}
