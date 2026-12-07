// Thin client for the FastAPI backend (docs/SPEC.md §8).
// In development the base is '' and Vite proxies /api, /media, /static.
// In production set VITE_API_URL to the backend origin.

export const API_BASE = String(import.meta.env.VITE_API_URL || '').replace(/\/+$/, '')

/** Absolute URL for an API path or a stored media URL (`/media/...`, `/static/...`). */
export function apiUrl(path) {
  if (!path) return ''
  if (/^(https?:|blob:|data:)/i.test(path)) return path
  return API_BASE + (path.startsWith('/') ? path : `/${path}`)
}
export const mediaUrl = apiUrl

export class ApiError extends Error {
  constructor(message, status = 0, body = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

/** Turn FastAPI error bodies (`{detail: str}` or 422 `{detail:[{loc,msg}]}`) into one readable line. */
function describeError(body, status, fallback) {
  const detail = body && typeof body === 'object' ? body.detail ?? body.message ?? body.error : body
  if (Array.isArray(detail)) {
    return detail
      .map((d) => {
        if (typeof d === 'string') return d
        const loc = Array.isArray(d.loc) ? d.loc.filter((p) => p !== 'body').join('.') : ''
        return loc ? `${loc}: ${d.msg}` : d.msg
      })
      .join('; ')
  }
  if (typeof detail === 'string' && detail.trim()) return detail
  if (status === 0) return 'Cannot reach the backend. Check that the API server is running on port 8000.'
  if (status === 404) return 'Not found.'
  if (status >= 500) return `The backend returned an error (${status}).`
  return fallback || `Request failed (${status}).`
}

function parseBody(text, contentType) {
  if (!text) return null
  if (contentType && contentType.includes('application/json')) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export async function request(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const init = { method, headers: { Accept: 'application/json', ...headers }, signal }
  if (body !== undefined && body !== null) {
    if (body instanceof FormData) {
      init.body = body
    } else {
      init.body = JSON.stringify(body)
      init.headers['Content-Type'] = 'application/json'
    }
  }
  let res
  try {
    res = await fetch(apiUrl(path), init)
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new ApiError(describeError(null, 0), 0)
  }
  const text = await res.text()
  const data = parseBody(text, res.headers.get('content-type'))
  if (!res.ok) throw new ApiError(describeError(data, res.status, res.statusText), res.status, data)
  return data
}

/**
 * Multipart upload with progress (fetch cannot report upload progress).
 * onProgress receives a fraction 0..1. Returns the parsed JSON response.
 */
export function upload(path, formData, { onProgress, signal, method = 'POST' } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, apiUrl(path))
    xhr.setRequestHeader('Accept', 'application/json')
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      const data = parseBody(xhr.responseText, xhr.getResponseHeader('content-type'))
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1)
        resolve(data)
      } else {
        reject(new ApiError(describeError(data, xhr.status, xhr.statusText), xhr.status, data))
      }
    }
    xhr.onerror = () => reject(new ApiError(describeError(null, 0), 0))
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'))
    if (signal) {
      if (signal.aborted) return xhr.abort()
      signal.addEventListener('abort', () => xhr.abort(), { once: true })
    }
    xhr.send(formData)
  })
}

export const api = {
  get: (path, opts) => request(path, { ...opts, method: 'GET' }),
  post: (path, body, opts) => request(path, { ...opts, method: 'POST', body }),
  put: (path, body, opts) => request(path, { ...opts, method: 'PUT', body }),
  del: (path, opts) => request(path, { ...opts, method: 'DELETE' }),
  upload,
}

/** Accept a bare array or a wrapped list (`{items|results|data|<key>: [...]}`). */
export function asList(res, ...keys) {
  if (Array.isArray(res)) return res
  if (!res || typeof res !== 'object') return []
  for (const k of [...keys, 'items', 'results', 'data']) {
    if (Array.isArray(res[k])) return res[k]
  }
  return []
}

const enc = encodeURIComponent

// ---- Endpoint helpers (spec §8) -------------------------------------------
export const getHealth = (opts) => api.get('/api/health', opts)
export const getModel = (opts) => api.get('/api/model', opts)
export const getDashboard = (opts) => api.get('/api/dashboard', opts)

export const analyzeVideo = (formData, onProgress, signal) =>
  upload('/api/analyze-video', formData, { onProgress, signal })
export const listSessions = async (opts) => asList(await api.get('/api/sessions', opts), 'sessions')
export const getSession = (id, opts) => api.get(`/api/sessions/${enc(id)}`, opts)
export const getSessionMeasurements = async (id, opts) =>
  asList(await api.get(`/api/sessions/${enc(id)}/measurements`, opts), 'measurements')
export const getSessionAlerts = async (id, opts) =>
  asList(await api.get(`/api/sessions/${enc(id)}/alerts`, opts), 'alerts')
export const deleteSession = (id) => api.del(`/api/sessions/${enc(id)}`)
export const sessionCsvUrl = (id) => apiUrl(`/api/sessions/${enc(id)}/records.csv`)

export const getTrafficRecords = async (sourceType, sourceId, opts) =>
  asList(
    await api.get(`/api/traffic-records?source_type=${enc(sourceType)}&source_id=${enc(sourceId)}`, opts),
    'records',
  )
export const postTrafficRecords = (body) => api.post('/api/traffic-records', body)

export const listScenarios = async (opts) => asList(await api.get('/api/scenarios', opts), 'scenarios')
export const getScenario = (id, opts) => api.get(`/api/scenarios/${enc(id)}`, opts)
export const getScenarioMeasurements = async (id, opts) =>
  asList(await api.get(`/api/scenarios/${enc(id)}/measurements`, opts), 'measurements')
export const scenarioCsvUrl = (id) => apiUrl(`/api/scenarios/${enc(id)}/download`)
export const deleteScenario = (id) => api.del(`/api/scenarios/${enc(id)}`)
export const uploadScenario = (formData, onProgress) =>
  upload('/api/scenarios/upload', formData, { onProgress })
export const generateScenario = (body) => api.post('/api/scenarios/generate', body)
export const getScenarioPresets = async (opts) =>
  asList(await api.get('/api/scenarios/presets', opts), 'presets')
export const combineScenarios = (body) => api.post('/api/scenarios/combine', body)

/**
 * Pair two per-road files into one junction scenario.
 * FormData fields: horizontal (East–West road), vertical (North–South road), scenario_name (optional).
 * Returns { scenario, validation, preview, merged } — the upload envelope plus
 * merged: {records, start_ts, end_ts, matched_timestamps, missing}.
 */
export const pairScenarios = (formData, onProgress) =>
  upload('/api/scenarios/pair', formData, { onProgress })

export const getSignalDefaults = (opts) => api.get('/api/signal-control/defaults', opts)
export const runSignalControl = (body) =>
  api.post('/api/signal-control', { compare_baseline: true, save: true, ...body })
export const listSignalRuns = async (opts) => asList(await api.get('/api/signal-runs', opts), 'runs')
export const getSignalRun = (id, opts) => api.get(`/api/signal-runs/${enc(id)}`, opts)
export const deleteSignalRun = (id) => api.del(`/api/signal-runs/${enc(id)}`)

/** Measurements for a source, where kind is 'session' | 'scenario'. */
export const getSourceMeasurements = (kind, id, opts) =>
  kind === 'session' ? getSessionMeasurements(id, opts) : getScenarioMeasurements(id, opts)
export const sourceCsvUrl = (kind, id) => (kind === 'session' ? sessionCsvUrl(id) : scenarioCsvUrl(id))

export default api

// ---- live camera ---------------------------------------------------------
export const startLive = (body) => api.post('/api/live/start', body)
export const liveStatus = (sessionId) => api.get(`/api/live/status/${sessionId}`)
export const stopLive = (sessionId) => api.post(`/api/live/stop/${sessionId}`)
export const livePreviewUrl = (sessionId) => apiUrl(`/api/live/preview/${sessionId}`)
