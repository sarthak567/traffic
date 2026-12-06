// Shared visual vocabulary for the whole app (2D pages AND the 3D simulation).
// Colours here carry meaning: direction, signal state, vehicle class, density.
// Keep these values in sync with docs/SPEC.md and the 3D scene.

export const DIRECTIONS = ['north', 'south', 'east', 'west']

export const DIRECTION_COLORS = {
  north: '#38bdf8',
  south: '#f472b6',
  east: '#a3e635',
  west: '#fb923c',
}

export const DIRECTION_LABELS = { north: 'North', south: 'South', east: 'East', west: 'West' }
export const DIRECTION_SHORT = { north: 'N', south: 'S', east: 'E', west: 'W' }

export const SIGNAL_STATES = ['green', 'yellow', 'red']
export const SIGNAL_COLORS = {
  green: '#22c55e',
  yellow: '#eab308',
  red: '#ef4444',
}

export const CLASSES = ['car', 'motorcycle', 'bus', 'truck']
export const CLASS_COLORS = {
  car: '#60a5fa',
  motorcycle: '#f59e0b',
  bus: '#34d399',
  truck: '#c084fc',
}
export const CLASS_LABELS = { car: 'Car', motorcycle: 'Motorcycle', bus: 'Bus', truck: 'Truck' }

export const DENSITY_LEVELS = ['low', 'medium', 'high']
export const DENSITY_COLORS = {
  low: '#22c55e',
  medium: '#eab308',
  high: '#ef4444',
}
export const DENSITY_SCORE = { low: 0, medium: 1, high: 2 }

export const CONGESTION_LABELS = {
  free_flow: 'Free flow',
  moderate: 'Moderate',
  congested: 'Congested',
}
export const CONGESTION_COLORS = {
  free_flow: DENSITY_COLORS.low,
  moderate: DENSITY_COLORS.medium,
  congested: DENSITY_COLORS.high,
}

export const SEVERITY_COLORS = {
  info: '#60a5fa',
  warning: '#eab308',
  critical: '#ef4444',
}

// Two-source comparison colours (history page) — chosen outside the data hues above.
export const COMPARE_COLORS = ['#e7ecf3', '#8ea2ff']

// Neutral UI tokens (match src/index.css @theme).
export const UI = {
  bg: '#0a0f1a',
  panel: 'rgba(15, 23, 42, 0.7)',
  border: 'rgba(148, 163, 184, 0.14)',
  grid: 'rgba(148, 163, 184, 0.10)',
  axis: '#64748b',
  text: '#e7ecf3',
  muted: '#8a96aa',
  faint: '#5d687b',
  accent: '#8ea2ff',
  road: '#1b2232',
  roadEdge: '#2a3346',
  marking: '#cbd5e1',
}

/** Colour for a direction or a two-phase group like "north_south". */
export function directionColor(dir) {
  if (!dir) return UI.muted
  if (DIRECTION_COLORS[dir]) return DIRECTION_COLORS[dir]
  const first = String(dir).split('_')[0]
  return DIRECTION_COLORS[first] || UI.muted
}

export function directionLabel(dir) {
  if (!dir) return '—'
  if (DIRECTION_LABELS[dir]) return DIRECTION_LABELS[dir]
  return String(dir)
    .split('_')
    .map((p) => DIRECTION_LABELS[p] || p)
    .join(' + ')
}

export const theme = {
  DIRECTIONS,
  DIRECTION_COLORS,
  DIRECTION_LABELS,
  SIGNAL_COLORS,
  CLASSES,
  CLASS_COLORS,
  DENSITY_COLORS,
  SEVERITY_COLORS,
  UI,
}

export default theme
