'use strict';
/**
 * openrouter-catalog.js — dynamic OpenRouter model discovery for PURPCLAW.
 *
 * Fetches GET /api/v1/models/user (authoritative for this key's
 * preferences/guardrails) with fallback to public /api/v1/models.
 * Classifies free models from live pricing metadata (never a hardcoded list).
 * Caches last-known-good catalog to var/cache/providers/openrouter-models.json;
 * network failure never destroys the cache.
 *
 * NOTE: routing/model selection carries ZERO execution authority. Selecting
 * an OpenRouter model must never create an execution lease. CHAT stays CHAT.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const CACHE_DIR = path.join(__dirname, '..', 'var', 'cache', 'providers');
const CACHE_FILE = path.join(CACHE_DIR, 'openrouter-models.json');
const REFRESH_MS = 30 * 60 * 1000; // 30 minutes

const OPENROUTER_BASE = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';

let _catalog = null;        // last-known-good normalized catalog (in-memory)
let _fetching = null;       // in-flight fetch promise (dedupe)
let _refreshTimer = null;

function apiKey() {
  const k = process.env.OPENROUTER_API_KEY;
  return (k && k.trim()) ? k.trim() : null;
}

function isConfigured() {
  return Boolean(apiKey());
}

/** A model is free only when OpenRouter explicitly proves zero-cost inference. */
function isFreeModel(m) {
  if (typeof m.id === 'string' && m.id.endsWith(':free')) return true;
  const p = m.pricing || {};
  // Missing/invalid pricing is UNKNOWN, never zero. Prompt + completion are
  // the minimum proof fields published by OpenRouter; any other published
  // inference charge must also be zero.
  if (p.prompt === undefined || p.completion === undefined) return false;
  const priced = Object.entries(p).filter(([, value]) => value !== null && value !== undefined && value !== '');
  if (!priced.length) return false;
  return priced.every(([, value]) => {
    const n = Number(value);
    return Number.isFinite(n) && n === 0;
  });
}

/** Normalize one raw OpenRouter catalog entry into our record shape. */
function normalize(raw) {
  const params = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : [];
  const inMod = (raw.architecture && Array.isArray(raw.architecture.input_modalities))
    ? raw.architecture.input_modalities : [];
  const outMod = (raw.architecture && Array.isArray(raw.architecture.output_modality))
    ? raw.architecture.output_modality
    : (raw.architecture && Array.isArray(raw.architecture.output_modalities))
      ? raw.architecture.output_modalities : [];
  const free = isFreeModel(raw);
  return {
    id: raw.id || raw.canonical_slug,
    canonical_slug: raw.canonical_slug || raw.id,
    name: raw.name || raw.id,
    description: raw.description || '',
    context_length: Number(raw.context_length) || 0,
    pricing: raw.pricing || {},
    supported_parameters: params,
    input_modalities: inMod,
    output_modalities: outMod,
    top_provider: raw.top_provider || null,
    // deprecation/expiration metadata when OpenRouter provides it
    expires_at: raw.expires_at || null,
    deprecated: Boolean(raw.deprecated),
    free,
    toolCalling: params.includes('tools'),
    reasoning: params.includes('reasoning') || params.includes('include_reasoning'),
    vision: inMod.includes('image'),
  };
}

function httpsGetJson(url, headers, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (res.statusCode !== 200) {
            const err = new Error(`OpenRouter ${url} -> HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            err.body = typeof parsed.data === 'object' ? JSON.stringify(parsed).slice(0, 300) : body.slice(0, 300);
            return reject(err);
          }
          resolve(parsed);
        } catch (e) {
          reject(new Error(`OpenRouter non-JSON response: ${e.message}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

async function fetchCatalog() {
  const key = apiKey();
  if (!key) {
    const e = new Error('OPENROUTER_API_KEY not configured');
    e.code = 'UNCONFIGURED';
    throw e;
  }

  // Primary: authenticated /models/user (respects key's provider prefs/guardrails)
  let models = [];
  try {
    const r = await httpsGetJson(`${OPENROUTER_BASE}/models/user`, {
      Authorization: `Bearer ${key}`,
    });
    models = Array.isArray(r.data) ? r.data : [];
  } catch (err) {
    if (process.env.PURPCLAW_DEBUG) console.error(`[openrouter-catalog] /models/user failed (${err.message}); falling back to /models`);
    // Fallback: public catalog
    const r = await httpsGetJson(`${OPENROUTER_BASE}/models`, {});
    models = Array.isArray(r.data) ? r.data : [];
  }

  const records = models.map(normalize).filter((m) => m.id);

  // Synthetic Free Auto router entry — OpenRouter's own dynamic free pool.
  const freeAuto = {
    id: 'openrouter/free',
    canonical_slug: 'openrouter/free',
    name: 'OpenRouter Free Auto',
    description: 'OpenRouter automatic router over currently-available free models; honors capability filters (tools, structured output, vision).',
    context_length: 0,
    pricing: Object.fromEntries(['prompt', 'completion', 'request', 'image'].map((k) => [k, '0'])),
    supported_parameters: ['tools', 'structured_outputs'],
    input_modalities: ['text'],
    output_modalities: ['text'],
    top_provider: null,
    expires_at: null,
    deprecated: false,
    free: true,
    toolCalling: true,
    reasoning: false,
    vision: false,
    router: true,
  };

  const catalog = {
    fetchedAt: new Date().toISOString(),
    source: 'live',
    models: [freeAuto, ...records],
    counts: {
      total: records.length + 1,
      free: records.filter((m) => m.free).length + 1,
      toolCapableFree: records.filter((m) => m.free && m.toolCalling).length + 1,
    },
  };

  persistCache(catalog);
  _catalog = catalog;
  return catalog;
}

function persistCache(catalog) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(catalog, null, 2));
  } catch (e) {
    console.error(`[openrouter-catalog] cache write failed: ${e.message}`);
  }
}

function loadCachedCatalog() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Public entry point.
 * - unconfigured → { configured:false } (no network attempt)
 * - fresh in-memory or disk cache → serve it, refresh in background
 * - no cache → blocking fetch
 */
async function getCatalog() {
  if (!isConfigured()) return { configured: false, reason: 'OPENROUTER_API_KEY not set' };

  const cached = _catalog || loadCachedCatalog();
  const age = cached ? Date.now() - Date.parse(cached.fetchedAt) : Infinity;

  if (!cached || age > REFRESH_MS) {
    try {
      return await (dedup(fetchCatalog));
    } catch (e) {
      if (cached) return { ...cached, stale: true, error: e.message };
      throw e;
    }
  }

  // Background refresh when past half life
  if (age > REFRESH_MS / 2 && !_fetching) {
    dedup(fetchCatalog).catch(() => {});
  }
  return cached;
}

function dedup(fn) {
  if (!_fetching) {
    _fetching = fn().finally(() => { _fetching = null; });
  }
  return _fetching;
}

/** Force immediate refresh; returns fresh catalog or throws. */
async function refresh() {
  if (!isConfigured()) return { configured: false, reason: 'OPENROUTER_API_KEY not set' };
  return dedup(fetchCatalog);
}

// ---- SMART FREE selection -------------------------------------------------

/**
 * Pick zero-cost models matching required capabilities.
 * opts: { tools?:bool, vision?:bool, minContext?:number, limit?:number }
 * Returns candidates ordered: exact-capability matches first, then by context_length DESC.
 */
function smartFreeCandidates(catalog, opts = {}) {
  if (!catalog || !Array.isArray(catalog.models)) return [];
  let pool = catalog.models.filter((m) => m.free && !m.router);
  if (opts.router !== false) {
    // include the synthetic auto-router as the default head candidate
    const auto = catalog.models.find((m) => m.id === 'openrouter/free');
    if (auto) pool = [auto, ...pool];
  }
  if (opts.tools) pool = pool.filter((m) => m.router || m.toolCalling);
  if (opts.vision) pool = pool.filter((m) => m.router || m.vision);
  if (opts.minContext) pool = pool.filter((m) => m.router || m.context_length >= opts.minContext);
  const sorted = [...pool].sort((a, b) => (b.router - a.router) || (b.context_length - a.context_length));
  return typeof opts.limit === 'number' ? sorted.slice(0, opts.limit) : sorted;
}

module.exports = {
  isConfigured,
  getCatalog,
  refresh,
  smartFreeCandidates,
  isFreeModel,
  normalize,
  loadCachedCatalog,
  REFRESH_MS,
};
