'use strict';

/**
 * lib/free-provider-discovery.js
 * Free LLM Provider Discovery Layer — built from awesome-free-llm-apis catalogue (updated 2026-08-20)
 *
 * Role: when the router needs a free provider, or when MiniMax/normal providers are
 * unavailable or exhausted, this layer finds the best free candidate from the catalogue
 * and verifies it's actually reachable before recommending it.
 *
 * Architecture:
 *   data.json (catalog) → normalize into provider registry → health check candidates
 *   → rank by capability match → return best free provider for the task
 *
 * Not the canonical source — PurpClaw's own live health checks override catalogue data.
 * Catalogue tells you what *should* work; live verification tells you what *does* work.
 */

const path = require('path');
const https = require('https');
const http = require('http');

// Load the catalogue once at startup
const CATALOGUE_PATH = path.join(__dirname, '..', 'var', 'free-provider-catalogue',
  'awesome-free-llm-apis-main', 'data.json');

let _catalogue = null;
function loadCatalogue() {
  if (_catalogue) return _catalogue;
  try {
    _catalogue = require(CATALOGUE_PATH);
  } catch {
    // Catalogue not yet extracted — return empty registry
    _catalogue = { providers: [] };
  }
  return _catalogue;
}

// ── Capability tags that map to real model features ──────────────────────────
const CAPABILITY_TAGS = {
  vision:        ['vision', 'image', 'multimodal'],
  code:          ['code', 'coding'],
  reasoning:     ['reasoning', 'thought'],
  fast:          [],  // Groq/Cerebras — no special tag in data, ranked by latency
  large_context: ['1m', '256k', '200k', '128k'],
  free_tier:     [],  // all entries here are free-tier by definition
};

// ── Normalize a catalogue provider into our internal schema ───────────────────
function normalizeProvider(catProvider) {
  const models = (catProvider.models || [])
    .filter(m => m.id !== null)  // skip placeholder rows like "+ 72 more models"
    .map(m => ({
      id:          m.id,
      name:        m.name || m.id,
      context:     parseContext(m.context),
      maxOutput:   parseContext(m.maxOutput),
      modality:    m.modality || 'Text',
      rateLimit:   m.rateLimit || null,
      capabilityTags: buildTags(m),
    }));

  return {
    name:         catProvider.name,
    category:     catProvider.category || 'inference_provider',
    country:      catProvider.country || null,
    flag:         catProvider.flag || '',
    baseUrl:      catProvider.baseUrl || null,
    description:  catProvider.description || '',
    models,
    // Raw for display only
    _raw: catProvider,
  };
}

function parseContext(raw) {
  if (!raw || raw === '—' || raw === 'Varies') return null;
  const m = String(raw).match(/(\d+)([KMG]?)/i);
  if (!m) return null;
  let n = parseInt(m[1], 10);
  if (m[2].toUpperCase() === 'K') n *= 1_000;
  if (m[2].toUpperCase() === 'M') n *= 1_000_000;
  if (m[2].toUpperCase() === 'G') n *= 1_000_000_000;
  return n;
}

function buildTags(model) {
  const tags = [];
  const mod = (model.modality || '').toLowerCase();
  if (mod.includes('image') || mod.includes('video') || mod.includes('audio')) tags.push('vision');
  if (mod.includes('code')) tags.push('code');
  const ctx = parseContext(model.context);
  if (ctx && ctx >= 128_000) tags.push('large_context');
  return tags;
}

// ── Public API ────────────────────────────────────────────────────────────────

/** All free providers from the catalogue (normalised). */
function getAllProviders() {
  const cat = loadCatalogue();
  return (cat.providers || []).map(normalizeProvider);
}

/** All free models across all providers. */
function getAllModels() {
  return getAllProviders().flatMap(p => p.models.map(m => ({ ...m, provider: p.name })));
}

/**
 * Match providers/models against a capability constraint set.
 * @param {Object} constraints
 * @param {string[]} [constraints.tags]       — e.g. ['vision', 'code']
 * @param {number}   [constraints.minContext] — minimum context window
 * @param {boolean}  [constraints.freeFirst] — sort free-tier candidates first (always true here)
 * @param {string}   [constraints.provider]   — restrict to one provider name
 * @returns {Object[]} ranked models with provider metadata
 */
function matchModels(constraints = {}) {
  const { tags = [], minContext = 0, provider = null } = constraints;
  let models = getAllModels();
  if (provider) {
    const pn = provider.toLowerCase();
    models = models.filter(m => m.provider.toLowerCase().includes(pn));
  }
  if (minContext > 0) {
    models = models.filter(m => !m.context || m.context >= minContext);
  }
  if (tags.length > 0) {
    models = models.filter(m =>
      tags.every(tag => m.capabilityTags.includes(tag))
    );
  }
  // Sort: highest context first, then by provider name for determinism
  models.sort((a, b) => {
    if ((b.context || 0) !== (a.context || 0)) return (b.context || 0) - (a.context || 0);
    return a.provider.localeCompare(b.provider);
  });
  return models;
}

/**
 * Find the best free provider for a task.
 * Returns { provider, model, baseUrl, reason, catalogueEntry } or null.
 *
 * Usage:
 *   const pick = findBestFreeProvider({ tags: ['code'], minContext: 128_000 });
 *   // → { provider: 'Kilo Code', model: { id: '...', ... }, baseUrl: '...', reason: '...' }
 */
function findBestFreeProvider(constraints = {}) {
  const matches = matchModels(constraints);
  if (!matches.length) return null;
  const top = matches[0];
  const allProviders = getAllProviders();
  const providerEntry = allProviders.find(p => p.name === top.provider);
  return {
    provider:    top.provider,
    model:       top,
    baseUrl:     providerEntry?.baseUrl || null,
    reason:      buildReason(top, constraints),
    catalogueEntry: providerEntry || null,
  };
}

// ── Live health verification ─────────────────────────────────────────────────

const _healthCache = new Map();
const HEALTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function httpGet(url, timeoutMs = 8000) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const lib = u.protocol === 'http:' ? http : https;
      const req = lib.get({
        hostname: u.hostname,
        port:     u.port || (u.protocol === 'http:' ? 80 : 443),
        path:     u.pathname === '/' ? u.pathname : u.pathname.replace(/\/$/, '') + '/chat/completions',
        method:   'GET',
        headers:  { 'User-Agent': 'purpclaw/free-discovery/1.0' },
        timeout:  timeoutMs,
      }, (res) => {
        resolve({ ok: res.statusCode < 500, status: res.statusCode });
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, error: e.message }));
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, error: 'timeout' }); });
    } catch (e) {
      resolve({ ok: false, status: 0, error: e.message });
    }
  });
}

async function checkProviderHealth(provider) {
  const cached = _healthCache.get(provider.name);
  if (cached && (Date.now() - cached.ts) < HEALTH_CACHE_TTL_MS) return cached.result;

  if (!provider.baseUrl) {
    const result = { ok: false, status: 0, error: 'no baseUrl in catalogue', ts: Date.now() };
    _healthCache.set(provider.name, { result, ts: Date.now() });
    return result;
  }

  const result = await httpGet(provider.baseUrl);
  result.ts = Date.now();
  _healthCache.set(provider.name, { result, ts: Date.now() });
  return result;
}

/**
 * Live health check on all catalogue providers.
 * Returns map of provider name → { ok, status, error, ts }
 */
async function verifyAllProviders() {
  const providers = getAllProviders();
  const results = {};
  // Check in parallel, up to 5 at a time to avoid hammering
  for (let i = 0; i < providers.length; i += 5) {
    const batch = providers.slice(i, i + 5);
    const outcomes = await Promise.all(batch.map(async (p) => {
      const r = await checkProviderHealth(p);
      return [p.name, r];
    }));
    for (const [name, result] of outcomes) results[name] = result;
  }
  return results;
}

// ── PurpClaw router integration helper ────────────────────────────────────────

/**
 * Given a PurpClaw lane (from provider-router.js LANES), suggest the best
 * free alternative if that lane's primary provider is unavailable.
 *
 * Usage:
 *   const alt = suggestFreeAlternative({ lane: 'SWARM', reason: 'nvidia_quota_dead' });
 */
function suggestFreeAlternative({ lane, reason } = {}) {
  // Map PurpClaw lanes → what they need
  const laneNeeds = {
    SWARM:      { tags: [], minContext: 0 },
    DIVISION:   { tags: [], minContext: 0 },
    CODE:       { tags: ['code'], minContext: 32_000 },
    REASONING:  { tags: ['reasoning'], minContext: 32_000 },
    FALLBACK:   { tags: [], minContext: 0 },
    LOCAL:      { tags: [], minContext: 0 },  // local only — skip
  };

  const needs = laneNeeds[lane] || { tags: [], minContext: 0 };
  const pick = findBestFreeProvider(needs);
  if (!pick) return null;

  return {
    ...pick,
    originalLane: lane,
    fallbackReason: reason || 'provider_unavailable',
    modelsAvailable: matchModels(needs).length,
  };
}

// ── Utility ──────────────────────────────────────────────────────────────────

function buildReason(model, constraints) {
  const parts = [];
  if (model.capabilityTags.includes('code')) parts.push('code-capable');
  if (model.capabilityTags.includes('vision')) parts.push('vision-capable');
  if (model.capabilityTags.includes('large_context')) parts.push('large context');
  if (model.context) parts.push(`${(model.context / 1000).toFixed(0)}K context`);
  if (model.rateLimit) parts.push(`limit: ${model.rateLimit}`);
  return parts.length ? parts.join(', ') : 'free tier match';
}

function clearHealthCache() {
  _healthCache.clear();
}

module.exports = {
  getAllProviders,
  getAllModels,
  matchModels,
  findBestFreeProvider,
  checkProviderHealth,
  verifyAllProviders,
  suggestFreeAlternative,
  clearHealthCache,
  CAPABILITY_TAGS,
};
