// Shared colour constants for the 3D simulation (kept local so this module is
// self-contained; values match the app-wide palette).

export const DIRECTION_COLORS = {
  north: '#38bdf8',
  south: '#f472b6',
  east: '#a3e635',
  west: '#fb923c',
};

export const SIGNAL_COLORS = {
  green: '#22c55e',
  yellow: '#eab308',
  red: '#ef4444',
};

export const CLASS_COLORS = {
  car: '#60a5fa',
  motorcycle: '#f59e0b',
  bus: '#34d399',
  truck: '#c084fc',
};

export const DENSITY_COLORS = {
  low: '#22c55e',
  medium: '#eab308',
  high: '#ef4444',
};

// Scene palette (dusk "control centre" diorama look).
export const SCENE_COLORS = {
  background: '#0b1220',
  ground: '#17231f',
  grass: '#1d2e25',
  asphalt: '#262b33',
  junction: '#23282f',
  marking: '#e5e7eb',
  markingYellow: '#facc15',
  sidewalk: '#4a5260',
  kerb: '#9aa3b0',
  pole: '#2b3340',
  housing: '#111827',
  trunk: '#5b4636',
  canopy: ['#2f6b46', '#3b7d4f', '#2a5c40'],
  building: ['#5b6678', '#667183', '#535d6e', '#6f7a8c', '#4d5768', '#7a8597'],
  window: '#fde68a',
};

export const DIRECTION_LABELS = {
  north: 'North',
  south: 'South',
  east: 'East',
  west: 'West',
};
