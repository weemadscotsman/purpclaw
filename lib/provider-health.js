'use strict';

/**
 * HEALTH TAXONOMY — granular per-model health, replacing boolean ok/not-ok.
 *
 * States: ONLINE | DEGRADED | RATE_LIMITED | AUTH_REQUIRED | QUOTA_EXHAUSTED
 *         | OFFLINE | UNKNOWN
 *
 * Law: one model failing is not a provider failing; one provider failing is
 * not total inference failure. UNKNOWN models stay selectable (never punished
 * for never having been tried). Records decay back to UNKNOWN after TTL.
 */

const STATES = ['ONLINE', 'DEGRADED', 'RATE_LIMITED', 'AUTH_REQUIRED', 'QUOTA_EXHAUSTED', 'OFFLINE', 'UNKNOWN'];
const DECAY_MS = 5 * 60 * 1000; // 5 min without news → back to UNKNOWN

/** Map an HTTP status / error string to the taxonomy. */
function classify(err) {
  if (!err) return 'ONLINE';
  const status = err.status || err.statusCode || 0;
  const msg = String(err.message || err.body || err).toLowerCase();
  if (status === 401 || status === 403) return 'AUTH_REQUIRED';
  if (status === 402) return 'QUOTA_EXHAUSTED';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'OFFLINE';
  // Billing patterns FIRST: "insufficient credits" contains no rate-limit
  // signal, but quota wording can co-occur with limit wording in provider msgs.
  if (/credit|balance|billing|insufficient/i.test(msg)) return 'QUOTA_EXHAUSTED';
  if (/rate.?limit|quota/i.test(msg)) return 'RATE_LIMITED';
  if (/unauthorized|invalid.*key|api key|forbidden/i.test(msg)) return 'AUTH_REQUIRED';
  if (/timeout|econnrefused|enotfound|fetch failed|network/i.test(msg)) return 'OFFLINE';
  return 'DEGRADED';
}

const _state = new Map(); // `${provider}::${id}` → {state, at, detail}

function record(providerId, state, detail) {
  const prev = _state.get(providerId) || { state: 'UNKNOWN', at: 0, detail: null, lastSuccess: 0, lastFailure: 0 };
  const isFail = state !== 'ONLINE' && state !== 'UNKNOWN';
  _state.set(providerId, {
    state: STATES.includes(state) ? state : 'DEGRADED',
    at: Date.now(),
    detail: detail || null,
    lastSuccess: (prev.lastSuccess || 0) + (state === 'ONLINE' ? 1 : 0),
    lastFailure: (prev.lastFailure || 0) + (isFail ? 1 : 0),
  });
}

function recordFromError(providerId, err) { record(providerId, classify(err), String(err && (err.message || err)).slice(0, 200)); }
function recordSuccess(providerId) { record(providerId, 'ONLINE'); }

function get(providerId) {
  const rec = _state.get(providerId);
  if (!rec) return 'UNKNOWN';
  if (Date.now() - rec.at > DECAY_MS) return 'UNKNOWN'; // stale news isn't truth
  return rec.state;
}

/** Only these states block a model from selection; everything else stays in. */
const BLOCKING = new Set(['RATE_LIMITED', 'AUTH_REQUIRED', 'QUOTA_EXHAUSTED', 'OFFLINE']);
function isSelectable(state) { return !BLOCKING.has(state); }

function snapshot() {
  const out = {};
  for (const [k, v] of _state) {
    const s = Date.now() - v.at > DECAY_MS ? 'UNKNOWN' : v.state;
    out[k] = { state: s, at: v.at, detail: v.detail, lastSuccess: v.lastSuccess || 0, lastFailure: v.lastFailure || 0 };
  }
  return out;
}

module.exports = { STATES, classify, recordSuccess, recordFromError, record, get, isSelectable, snapshot };
