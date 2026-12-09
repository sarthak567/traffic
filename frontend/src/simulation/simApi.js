// Tiny self-contained fetch helper for the 3D simulation page (SPEC §8).
// Relative URLs (proxied by Vite in dev) unless VITE_API_URL is set.

const BASE = String(import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

async function request(path, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      signal,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const e = new Error('Backend not reachable. Start the FastAPI server on port 8000 and retry.');
    e.offline = true;
    throw e;
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    let detail = data?.detail ?? data?.message ?? (text && text.length < 300 ? text : null);
    if (Array.isArray(detail)) detail = detail.map((d) => d?.msg || JSON.stringify(d)).join('; ');
    else if (detail && typeof detail === 'object') detail = JSON.stringify(detail);
    const e = new Error(detail || `Request failed (HTTP ${res.status})`);
    e.status = res.status;
    if (res.status >= 502 && res.status <= 504) e.offline = true;
    throw e;
  }
  return data;
}

const asList = (data, ...keys) => {
  if (Array.isArray(data)) return data;
  for (const k of keys) if (Array.isArray(data?.[k])) return data[k];
  return [];
};

export const simApi = {
  listRuns: (signal) => request('/api/signal-runs', { signal }).then((d) => asList(d, 'runs', 'items', 'results')),
  getRun: (runId, signal) => request(`/api/signal-runs/${encodeURIComponent(runId)}`, { signal }),
  /**
   * Authoritative state of a stored run at one sim second (SPEC §7/§8).
   * Contract documented in authoritative.js — the page never invents a value
   * when this endpoint is missing; it shows the error instead.
   */
  getRunState: (runId, t, signal) =>
    request(`/api/signal-runs/${encodeURIComponent(runId)}/state?t=${encodeURIComponent(Number(t).toFixed(2))}`, { signal }),
  /** One session (video source of a `video_generated` run: annotated video + start time). */
  getSession: (sessionId, signal) => request(`/api/sessions/${encodeURIComponent(sessionId)}`, { signal }),
  listSessions: (signal) => request('/api/sessions', { signal }).then((d) => asList(d, 'sessions', 'items', 'results')),
  listScenarios: (signal) => request('/api/scenarios', { signal }).then((d) => asList(d, 'scenarios', 'items', 'results')),
  /** Run the adaptive controller (with fixed-time baseline) and save the run. */
  runController: (sourceType, sourceId) =>
    request('/api/signal-control', {
      method: 'POST',
      body: { source_type: sourceType, source_id: sourceId, compare_baseline: true },
    }),
};
