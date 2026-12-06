// Formatting helpers. API timestamps are ISO 8601 without timezone (local wall time).

export function toDate(value) {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') return new Date(value)
  let s = String(value).trim()
  // "2026-12-05 10:00:00" -> ISO; trim microseconds beyond ms precision.
  if (/^\d{4}-\d{2}-\d{2} \d/.test(s)) s = s.replace(' ', 'T')
  s = s.replace(/(\.\d{3})\d+/, '$1')
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

const pad = (n) => String(n).padStart(2, '0')
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 10:00:05 */
export function fmtTime(value) {
  const d = toDate(value)
  if (!d) return '—'
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 10:00 */
export function fmtHM(value) {
  const d = toDate(value)
  if (!d) return '—'
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 5 Dec 2026 */
export function fmtDate(value) {
  const d = toDate(value)
  if (!d) return '—'
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

/** 5 Dec 2026, 10:00:05 */
export function fmtDateTime(value, { seconds = true } = {}) {
  const d = toDate(value)
  if (!d) return '—'
  const t = seconds ? fmtTime(d) : fmtHM(d)
  return `${fmtDate(d)}, ${t}`
}

/** "5 Dec, 10:00" — compact for lists */
export function fmtShortDateTime(value) {
  const d = toDate(value)
  if (!d) return '—'
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${fmtHM(d)}`
}

/** "3 min ago" */
export function fmtRelative(value, now = Date.now()) {
  const d = toDate(value)
  if (!d) return '—'
  const s = Math.round((now - d.getTime()) / 1000)
  if (Math.abs(s) < 45) return 'just now'
  const m = Math.round(s / 60)
  if (Math.abs(m) < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (Math.abs(h) < 24) return `${h} h ago`
  const days = Math.round(h / 24)
  if (Math.abs(days) < 14) return `${days} d ago`
  return fmtDate(d)
}

export function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

export function fmtNum(value, digits = 0) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** Smart number: integers without decimals, small floats with up to 3. */
export function fmtAuto(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  if (Number.isInteger(n)) return n.toLocaleString('en-US')
  const abs = Math.abs(n)
  const digits = abs >= 100 ? 1 : abs >= 1 ? 2 : 3
  return n.toLocaleString('en-US', { maximumFractionDigits: digits })
}

/** Fraction 0..1 -> "31.0%" */
export function fmtPct(fraction, digits = 1) {
  if (!isNum(Number(fraction)) || fraction === null || fraction === undefined) return '—'
  return `${(Number(fraction) * 100).toFixed(digits)}%`
}

/** Already a percentage -> "+12.4%" */
export function fmtSignedPct(pct, digits = 1) {
  if (pct === null || pct === undefined || !isNum(Number(pct))) return '—'
  const n = Number(pct)
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`
}

/** Seconds -> "4 min 12 s" / "38 s" / "1 h 02 min" */
export function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined || !isNum(Number(seconds))) return '—'
  const s = Math.max(0, Number(seconds))
  if (s < 60) return `${s < 10 && !Number.isInteger(s) ? s.toFixed(1) : Math.round(s)} s`
  const m = Math.floor(s / 60)
  const rest = Math.round(s % 60)
  if (m < 60) return rest ? `${m} min ${rest} s` : `${m} min`
  const h = Math.floor(m / 60)
  return `${h} h ${pad(m % 60)} min`
}

/** Seconds offset -> "m:ss" (sim clock) */
export function fmtClock(seconds) {
  if (!isNum(Number(seconds))) return '—'
  const s = Math.max(0, Math.round(Number(seconds)))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`
}

export function fmtBytes(bytes) {
  if (!isNum(bytes)) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = bytes
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

/** "heavy_north_south" -> "Heavy north south" */
export function humanize(key) {
  if (key === null || key === undefined) return ''
  const s = String(key)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** Local datetime-local value ("2026-12-05T10:00:00") from a Date. */
export function toLocalInput(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Normalise a datetime-local input value to ISO with seconds. */
export function fromLocalInput(value) {
  if (!value) return ''
  return /T\d{2}:\d{2}$/.test(value) ? `${value}:00` : value
}

export function shortId(id) {
  if (!id) return '—'
  return String(id)
}
