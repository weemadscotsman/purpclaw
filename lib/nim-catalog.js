'use strict';

/**
 * NVIDIA NIM ADAPTER — dynamic catalogue discovery → canonical registry feed.
 *
 * Discovery: GET https://integrate.api.nvidia.com/v1/models (OpenAI-shaped).
 * Law: never hardcode model lists; cache last-known-good; a failed refresh
 * NEVER wipes the working catalogue (marked stale instead). Entitlement
 * (key works) is separate from model existence — free status stays UNKNOWN
 * because NIM does not establish it via this endpoint.
 */

const fs = require('fs');
const path = require('path');

const NIM_BASE = process.env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1';
const CACHE_FILE = path.join(__dirname, '..', 'var', 'nim-catalog.json');
const TTL_MS = 30 * 60 * 1000;
const CACHE_SCHEMA = 2;

/** Normalize one NIM catalogue entry into the canonical record shape. */
function normalize(m) {
  return {
    provider: 'nvidia',
    id: m.id,
    display_name: (m.owned_by ? m.owned_by + ' · ' : '') + m.id.split('/').pop(),
    endpoint: `${NIM_BASE}/chat/completions`,
    execution_target: 'REMOTE_API',
    context_length: Number(m.context_length) || 0, // NIM catalogue omits this; 0=unknown until probed
    modalities: ['text'],
    tool_calling: false,
    reasoning: false,
    vision: /vision|vl|vlm|fuyu|clip|neva/i.test(m.id),
    image_generation: false,
    video_generation: false,
    audio: false,
    pricing: null,
    free: 'unknown', // law: NVIDIA publishes availability, not per-model zero-cost pricing
    available_to_key: true,
    access: 'developer-credit-backed',
    latency_hint: null,
    health: 'UNKNOWN',
    source: 'nim_catalogue',
    fetched_at: new Date().toISOString(),
    stale: false,
  };
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return null; }
}

function writeCache(rec) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(rec));
  } catch {}
}

async function discover(opts = {}) {
  const cached = readCache();
  const fresh = cached && cached.schema_version === CACHE_SCHEMA
    && Date.now() - new Date(cached.fetched_at).getTime() < TTL_MS;
  if (fresh && !opts.force) return Object.assign({}, cached, { from_cache: true });

  const key = process.env.NVIDIA_API_KEY || process.env.NVAPI_KEY || process.env.NVIDIA_NIM_API_KEY;
  if (!key) {
    // No key ≠ wipe: serve last-known-good, marked stale.
    return cached ? Object.assign({}, cached, { stale: true, reason: 'no-key' })
                  : { models: [], count: 0, stale: true, reason: 'no-key' };
  }
  try {
    const res = await fetch(`${NIM_BASE}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const models = (j.data || []).map(normalize);
    const rec = { schema_version: CACHE_SCHEMA, models, count: models.length, fetched_at: new Date().toISOString(), stale: false };
    writeCache(rec);
    return rec;
  } catch (e) {
    // Refresh failed → keep last-known-good, mark stale. Never blank the shelf.
    return cached ? Object.assign({}, cached, { stale: true, reason: String(e.message).slice(0, 120) })
                  : { models: [], count: 0, stale: true, reason: String(e.message).slice(0, 120) };
  }
}

module.exports = { discover, normalize, CACHE_FILE };
