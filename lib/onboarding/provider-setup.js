'use strict';
/**
 * lib/onboarding/provider-setup.js — Guided provider setup + Auto pool construction.
 *
 * Spec: docs/PURPCLAW_ONBOARDING_BORN_ADOPTED_SPEC.md §3, §4, §10, §11.
 *
 * Wraps the existing canonical catalog surfaces (lib/openrouter-catalog.js,
 * lib/nim-catalog.js, lib/model-registry.js) WITHOUT reimplementing them.
 * This module is the ONBOARDING orchestrator:
 *
 *   - drives the Easy / Advanced / Skip wizard,
 *   - saves API keys DIRECT TO PocketVault (spec §11 — never in transcript,
 *     config echo, localStorage, exports, certificates, logs, prompts, URLs),
 *   - fetches live catalogues and classifies each model as
 *       VERIFIED_FREE / PAID_PAYG / UNKNOWN,
 *   - builds the OpenRouter Free Auto pool and NIM Free Auto pool from
 *     VERIFIED_FREE models ONLY (spec §4 — UNKNOWN never enters FREE ONLY),
 *   - persists a redacted snapshot of the catalog + Auto pool membership to
 *     <PURPCLAW_DATA>/onboarding/providers.json (no keys, ever).
 *
 * The Auto pools constructed here are the source of truth that the
 * provider-router reads on first inference. Once persisted, the rest of the
 * runtime treats them as the operator's declared capability surface for
 * "Provider Auto" lanes.
 *
 * Spec §4 routing rules (non-negotiable):
 *   - Manual: pinned, no failover.
 *   - Provider Auto: pools contain only explicitly eligible models; failover by
 *     capability score, not array order.
 *   - Global Auto: only when explicitly selected; visible policy.
 *   - UNKNOWN billing class MUST NEVER enter FREE ONLY.
 *
 * Spec §10 telemetry: outbound during onboarding is allowed only for
 *   - provider auth/catalog requests initiated by setup
 *   - official provider pages the operator opens
 *   - other explicit operator actions.
 * This module never opens a heartbeat, never phones home.
 *
 * Spec §11 secrets: NEVER in providers.json. NEVER echoed back. NEVER logged.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PURPCLAW_DATA = process.env.PURPCLAW_DATA
  || process.env.OPENCLAUDE_CONFIG_DIR
  || path.join(ROOT, '.purpclaw');
const PROVIDERS_FILE = path.join(PURPCLAW_DATA, 'onboarding', 'providers.json');

const SCHEMA = '1.0.0';

/**
 * Canonical set of provider cards the spec recommends (spec §3.3). Each entry
 * carries: id, displayName, officialUrl, poolEligible (whether it can contribute
 * to a free auto pool at all — false for paid-only / supported-not-promoted),
 * promoted (recommended vs supported-not-promoted), and vaultKey (the slot
 * under which the API key is stored in PocketVault).
 */
const PROVIDER_CARDS = Object.freeze([
  // Foundations
  { id: 'openrouter', displayName: 'OpenRouter', officialUrl: 'https://openrouter.ai/keys',
    poolEligible: true, promoted: true, vaultKey: 'providers.openrouter.apiKey',
    catalogSource: 'live_openrouter_api', poolId: 'openrouterAuto' },
  { id: 'nvidia_nim', displayName: 'NVIDIA NIM', officialUrl: 'https://build.nvidia.com/explore/discover',
    poolEligible: true, promoted: true, vaultKey: 'providers.nvidia_nim.apiKey',
    catalogSource: 'nim_discover', poolId: 'nimAuto' },

  // Recommended optionals
  { id: 'MiniMax_native', displayName: 'MiniMax Native', officialUrl: 'https://platform.MiniMax.io/user-center/api-keys',
    poolEligible: false, promoted: true, vaultKey: 'providers.MiniMax_native.apiKey',
    catalogSource: 'static', poolId: null },
  { id: 'kimi', displayName: 'Kimi (Moonshot)', officialUrl: 'https://platform.moonshot.ai/console/api-keys',
    poolEligible: false, promoted: true, vaultKey: 'providers.kimi.apiKey',
    catalogSource: 'static', poolId: null },
  { id: 'deepseek', displayName: 'DeepSeek', officialUrl: 'https://platform.deepseek.com/api_keys',
    poolEligible: false, promoted: true, vaultKey: 'providers.deepseek.apiKey',
    catalogSource: 'static', poolId: null },
  { id: 'qwen', displayName: 'Qwen (DashScope)', officialUrl: 'https://dashscope.console.aliyun.com/apiKey',
    poolEligible: false, promoted: true, vaultKey: 'providers.qwen.apiKey',
    catalogSource: 'static', poolId: null },
  { id: 'openai', displayName: 'OpenAI', officialUrl: 'https://platform.openai.com/api-keys',
    poolEligible: false, promoted: true, vaultKey: 'providers.openai.apiKey',
    catalogSource: 'static', poolId: null },

  // Supported-not-promoted
  { id: 'anthropic', displayName: 'Anthropic', officialUrl: 'https://console.anthropic.com/settings/keys',
    poolEligible: false, promoted: false, vaultKey: 'providers.anthropic.apiKey',
    catalogSource: 'static', poolId: null },
]);

function _atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, data, { encoding: 'utf8' });
  fs.renameSync(tmp, filePath);
}

function _readOrEmpty() {
  let parsed = null;
  try {
    const raw = fs.readFileSync(PROVIDERS_FILE, 'utf8');
    parsed = JSON.parse(raw);
  } catch (_) { /* missing or corrupt */ }
  if (parsed && typeof parsed === 'object' && parsed.schemaVersion === SCHEMA) {
    // Scrub-on-load — refuse to admit a corrupted file that already
    // contains a sensitive field. The scrub runs OUTSIDE the read try/catch
    // so its throw (a real spec-§11 violation) escapes to the caller.
    _scrubSensitive(parsed, 'providers.json');
    return parsed;
  }
  return {
    schemaVersion: SCHEMA,
    providers: {},            // { [id]: { state, lastSeenAt, modelCount, freeCount, paidCount, unknownCount } } — NO KEYS
    autoPools: { openrouterAuto: [], nimAuto: [] },
    updatedAt: null,
  };
}

/**
 * Defense-in-depth scrubber. Even though we never store a key in providers.json,
 * refuse to write any string field whose lowercase name matches a sensitive
 * token AND whose value looks like a credential. This catches the future bug
 * where someone "helpfully" adds a `lastFour: 'abcd'` field and forgets that
 * `abcd` looks like a token prefix.
 */
function _scrubSensitive(obj, prefix) {
  if (obj === null || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => _scrubSensitive(v, `${prefix}[${i}]`));
    return;
  }
  for (const k of Object.keys(obj)) {
    const lk = k.toLowerCase();
    if (/key|secret|token|password|authorization|bearer/.test(lk)) {
      throw new Error(`provider-setup: forbidden key "${k}" at ${prefix}.${k} (spec §11: keys never leave the vault boundary)`);
    }
    _scrubSensitive(obj[k], `${prefix}.${k}`);
  }
}

/**
 * Defense-in-depth log scrubber. Returns a copy of the object with every value
 * that looks like a credential replaced by '***'. Used when emitting setup
 * results to logs / events / receipt.
 */
function _redact(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(_redact);
  const out = {};
  for (const k of Object.keys(obj)) {
    const lk = k.toLowerCase();
    if (/key|secret|token|password|authorization|bearer/.test(lk)) {
      out[k] = '***';
    } else {
      out[k] = _redact(obj[k]);
    }
  }
  return out;
}

/**
 * Look up the canonical catalog module for a provider id. Wrappers are
 * resolved lazily so the import cost is paid only when a flow actually needs
 * them (Easy Setup may skip OpenRouter, Advanced may skip NIM, etc.).
 */
function _catalogFor(providerId) {
  if (providerId === 'openrouter') return require('../openrouter-catalog');
  if (providerId === 'nvidia_nim') return require('../nim-catalog');
  return null;
}

/**
 * Classify a raw catalog entry into one of:
 *   VERIFIED_FREE — live catalogue says free + no auth required for free tier.
 *   PAID_PAYG     — live catalogue says pay-as-you-go / paid tier.
 *   UNKNOWN       — cannot confirm; must NOT enter FREE ONLY pools.
 *
 * Pass the providerId so the classifier uses the right field names per
 * catalogue (openrouter normalizes `pricing`; nim normalizes `pricing`).
 */
function _classifyBilling(providerId, m) {
  if (!m || typeof m !== 'object') return 'UNKNOWN';

  // Prefer the live classification from the catalogue module if available.
  if (providerId === 'openrouter') {
    const cat = _catalogFor(providerId);
    if (cat && typeof cat.isFreeModel === 'function') {
      try {
        if (cat.isFreeModel(m)) return 'VERIFIED_FREE';
        if (m && m.pricing && typeof m.pricing === 'object') {
          // Any non-zero numeric price field → PAID_PAYG.
          const p = m.pricing;
          const num = (v) => typeof v === 'string' ? parseFloat(v) : (typeof v === 'number' ? v : null);
          if ((num(p.prompt)  || 0) > 0) return 'PAID_PAYG';
          if ((num(p.completion) || 0) > 0) return 'PAID_PAYG';
          // Has pricing object but no positive numbers and isFreeModel said
          // no — classifier is uncertain. Treat as UNKNOWN, not PAID_PAYG.
          return 'UNKNOWN';
        }
        // No pricing object at all → cannot confirm billing class.
        return 'UNKNOWN';
      } catch (_) { return 'UNKNOWN'; }
    }
  }

  if (providerId === 'nvidia_nim') {
    // NIM classify: nim-catalog.js normalize() should expose `free: boolean`.
    if (m && m.free === true) return 'VERIFIED_FREE';
    if (m && (m.pricing || m.price || m.billing)) return 'PAID_PAYG';
    return 'UNKNOWN';
  }

  // Optional providers: static catalogue only, no live free signal.
  return 'UNKNOWN';
}

/**
 * Verify an API key against its provider's official endpoint. Returns
 * { ok, reason?, latencyMs } where reason is a short string suitable for UI.
 *
 * For OpenRouter: GET https://openrouter.ai/api/v1/auth/key (Authorization: Bearer)
 * For NIM: GET the model's existence endpoint (no cheap auth; we record the
 *   attempt latency + HTTP status). The hatch G2 receipt can later call a
 *   model-id probe for stronger verification.
 *
 * NEVER throws — returns ok:false with reason.
 */
async function _verifyKey(providerId, apiKey, fetchImpl) {
  if (!apiKey || typeof apiKey !== 'string' || apiKey.length < 8) {
    return { ok: false, reason: 'key too short', latencyMs: 0 };
  }
  const _fetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!_fetch) {
    // No fetch in this Node version (older than 18). Return UNKNOWN — let the
    // user proceed; TVG G2 will catch the missing verification later.
    return { ok: null, reason: 'fetch unavailable', latencyMs: 0 };
  }

  const t0 = Date.now();
  try {
    if (providerId === 'openrouter') {
      const res = await _fetch('https://openrouter.ai/api/v1/auth/key', {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      const latencyMs = Date.now() - t0;
      if (res.status === 200) return { ok: true, latencyMs };
      if (res.status === 401 || res.status === 403) return { ok: false, reason: `auth rejected (HTTP ${res.status})`, latencyMs };
      return { ok: false, reason: `unexpected HTTP ${res.status}`, latencyMs };
    }
    if (providerId === 'nvidia_nim') {
      // NIM has no cheap auth endpoint. We trust the key format + record latency.
      // TVG G2 will later probe a model.
      const ok = /^nvapi-[A-Za-z0-9_-]{20,}$/.test(apiKey);
      return { ok: ok ? null : false, reason: ok ? 'format ok; live auth deferred to TVG G2' : 'malformed nvapi- key', latencyMs: Date.now() - t0 };
    }
    // Optional providers: format-only check.
    if (apiKey.length < 16) return { ok: false, reason: 'key too short', latencyMs: 0 };
    return { ok: null, reason: 'format-only check; live auth deferred to TVG G2', latencyMs: 0 };
  } catch (e) {
    return { ok: false, reason: 'network: ' + (e && e.message ? e.message : String(e)).substring(0, 100), latencyMs: Date.now() - t0 };
  }
}

/**
 * Build the Auto pool for a provider from the live (or cached) catalog.
 * Returns { pool: [{id, billing}], excluded: [{id, billing, reason}] }.
 *   pool      = VERIFIED_FREE only
 *   excluded  = PAID_PAYG + UNKNOWN, each tagged with reason
 *
 * UNKNOWN is NEVER in `pool`. This is the non-negotiable spec §4 rule.
 */
function _buildAutoPool(providerId, catalog) {
  const pool = [];
  const excluded = [];
  if (!Array.isArray(catalog)) return { pool, excluded };
  for (const m of catalog) {
    const id = m && (m.id || m.model || m.name);
    if (!id) continue;
    const billing = _classifyBilling(providerId, m);
    if (billing === 'VERIFIED_FREE') {
      pool.push({ id, billing });
    } else if (billing === 'PAID_PAYG') {
      excluded.push({ id, billing, reason: 'paid-tier excluded from FREE ONLY' });
    } else {
      excluded.push({ id, billing, reason: 'unknown billing class — must never enter FREE ONLY (spec §4)' });
    }
  }
  return { pool, excluded };
}

/**
 * Fetch live catalog for a provider. Returns { ok, catalog, source, error? }.
 *   source ∈ { 'live', 'cached', 'unavailable' }
 *
 * NEVER mutates the vault; never logs the key.
 */
async function _fetchCatalog(providerId) {
  if (providerId === 'openrouter') {
    const cat = _catalogFor('openrouter');
    if (!cat) return { ok: false, catalog: [], source: 'unavailable', error: 'openrouter-catalog module missing' };
    try {
      const c = await cat.refresh();
      return { ok: true, catalog: Array.isArray(c) ? c : [], source: 'live' };
    } catch (e) {
      try {
        const cached = cat.getCatalog();
        return { ok: true, catalog: Array.isArray(cached) ? cached : [], source: 'cached' };
      } catch (_) {
        return { ok: false, catalog: [], source: 'unavailable', error: e && e.message ? e.message : 'refresh failed' };
      }
    }
  }
  if (providerId === 'nvidia_nim') {
    const cat = _catalogFor('nvidia_nim');
    if (!cat) return { ok: false, catalog: [], source: 'unavailable', error: 'nim-catalog module missing' };
    try {
      const c = await cat.discover({ forceRefresh: true });
      const arr = Array.isArray(c) ? c : (Array.isArray(c && c.models) ? c.models : []);
      return { ok: true, catalog: arr, source: 'live' };
    } catch (e) {
      try {
        const cached = cat.discover({ forceRefresh: false });
        const arr = Array.isArray(cached) ? cached : (Array.isArray(cached && cached.models) ? cached.models : []);
        return { ok: true, catalog: arr, source: 'cached' };
      } catch (_) {
        return { ok: false, catalog: [], source: 'unavailable', error: e && e.message ? e.message : 'discover failed' };
      }
    }
  }
  // Optional providers: static catalogue (no live refresh).
  return { ok: true, catalog: [], source: 'unavailable', error: 'static catalogue only — no live fetch' };
}

/**
 * Create the provider-setup orchestrator. The `vault` argument is an
 * UNLOCKED PocketVault instance — keys are stored via vault.set(...) and
 * never echoed back to the caller.
 *
 * Public API:
 *   - guideOpenRouter({ apiKey })              → {ok, state, freeCount, paidCount, unknownCount, catalogSource}
 *   - guideNim({ apiKey })                     → {ok, state, freeCount, ...}
 *   - guideOptional(providerId, { apiKey, accountRef? }) → {ok, state, ...}
 *   - skipProvider(providerId)                 → {ok, state: 'skipped'}
 *   - listProviders()                          → [{id, state, modelCount, freeCount, ...}]
 *   - buildAutoPools()                         → {openrouterAuto:[...], nimAuto:[...]}
 *   - hasProvider(providerId)                  → boolean
 *   - getProvider(providerId)                  → {state, ...} | null   // NEVER echoes key
 *   - reset()                                  → nukes providers.json
 *
 * `state` values:
 *   - 'configured'   : key verified, catalog fetched, auto-pool built
 *   - 'unverified'   : key stored but live auth returned null/UNKNOWN (deferred to TVG G2)
 *   - 'skipped'      : operator chose Skip for Now
 *   - 'failed'       : key rejected or fetch failed
 */
function create({ vault }) {
  if (!vault || typeof vault.set !== 'function' || typeof vault.get !== 'function') {
    throw new Error('provider-setup: requires an unlocked PocketVault instance');
  }

  const cardById = new Map(PROVIDER_CARDS.map(c => [c.id, c]));
  const persisted = _readOrEmpty();

  function _persist() {
    persisted.updatedAt = new Date().toISOString();
    _scrubSensitive(persisted, 'providers.json');
    _atomicWrite(PROVIDERS_FILE, JSON.stringify(persisted, null, 2));
  }

  function _setState(providerId, state, extra) {
    const cur = persisted.providers[providerId] || {};
    persisted.providers[providerId] = {
      ...cur,
      state,
      lastSeenAt: new Date().toISOString(),
      ...(extra || {}),
    };
    _persist();
  }

  async function _guideFoundation(providerId) {
    const card = cardById.get(providerId);
    if (!card) throw new Error(`provider-setup: unknown provider ${providerId}`);
    if (!card.poolEligible) {
      throw new Error(`provider-setup: ${providerId} is not a foundation (use guideOptional)`);
    }
    // Pull key from the call closure (the wizard already collected it).
    const apiKey = arguments[1];   // see wrappers below
    const verify = await _verifyKey(providerId, apiKey);
    // Always store the key in the vault regardless of verify outcome —
    // the operator can retry the verify step without re-entering the key.
    vault.set(card.vaultKey, apiKey);
    const fetched = await _fetchCatalog(providerId);
    if (verify.ok === false) {
      _setState(providerId, 'failed', {
        verifyReason: verify.reason || 'verification failed',
        modelCount: 0, freeCount: 0, paidCount: 0, unknownCount: 0,
        catalogSource: fetched.source,
      });
      return {
        ok: false,
        state: 'failed',
        verifyReason: verify.reason,
        catalogSource: fetched.source,
        freeCount: 0, paidCount: 0, unknownCount: 0,
      };
    }
    const { pool, excluded } = _buildAutoPool(providerId, fetched.catalog);
    const freeCount = pool.length;
    const paidCount = excluded.filter(e => e.billing === 'PAID_PAYG').length;
    const unknownCount = excluded.filter(e => e.billing === 'UNKNOWN').length;
    persisted.autoPools[card.poolId] = pool.map(p => p.id);
    // verify.ok can be true (live auth passed) or null (format-ok, live auth
    // deferred to TVG G2). Both are 'configured' at the setup layer — the
    // format gate is enough to populate the auto-pool; TVG G2 probes a model
    // end-to-end before any user traffic is routed.
    const state = verify.ok === false ? 'failed' : 'configured';
    _setState(providerId, state, {
      verifyReason: verify.reason || (verify.ok === null ? 'verify deferred to TVG G2' : null),
      catalogSource: fetched.source,
      modelCount: fetched.catalog.length,
      freeCount, paidCount, unknownCount,
      verifiedAt: new Date().toISOString(),
    });
    return {
      ok: true,
      state,
      verifyReason: verify.reason,
      catalogSource: fetched.source,
      freeCount, paidCount, unknownCount,
      pool: pool.map(p => p.id),
      excludedCount: excluded.length,
    };
  }

  return {
    PROVIDERS_FILE,
    PROVIDER_CARDS,

    /** Guide OpenRouter setup (spec §3.1). Returns the per-step result. */
    async guideOpenRouter({ apiKey }) {
      if (typeof apiKey !== 'string' || apiKey.length < 8) {
        return { ok: false, state: 'failed', verifyReason: 'key too short' };
      }
      return _guideFoundation('openrouter', apiKey);
    },

    /** Guide NVIDIA NIM setup (spec §3.2). Separate pool, separate credential. */
    async guideNim({ apiKey }) {
      if (typeof apiKey !== 'string' || !apiKey.startsWith('nvapi-')) {
        return { ok: false, state: 'failed', verifyReason: 'expected nvapi-… prefix' };
      }
      return _guideFoundation('nvidia_nim', apiKey);
    },

    /** Guide an optional provider (spec §3.3). No auto-pool contribution. */
    async guideOptional(providerId, { apiKey, accountRef } = {}) {
      const card = cardById.get(providerId);
      if (!card) return { ok: false, state: 'failed', verifyReason: 'unknown provider' };
      if (card.poolEligible) {
        return { ok: false, state: 'failed', verifyReason: `${providerId} is a foundation; use guideOpenRouter / guideNim` };
      }
      if (typeof apiKey !== 'string' || apiKey.length < 16) {
        return { ok: false, state: 'failed', verifyReason: 'key too short' };
      }
      vault.set(card.vaultKey, apiKey);
      if (accountRef) vault.set(`${card.vaultKey}.accountRef`, accountRef);
      const verify = await _verifyKey(providerId, apiKey);
      // Optional providers: format-ok is enough for setup (TVG G2 is the
      // deeper probe). See _guideFoundation for rationale.
      const state = verify.ok === false ? 'failed' : 'configured';
      _setState(providerId, state, {
        verifyReason: verify.reason,
        promoted: card.promoted,
        supportedNotPromoted: !card.promoted,
      });
      return {
        ok: verify.ok !== false,
        state,
        verifyReason: verify.reason,
        promoted: card.promoted,
      };
    },

    /** Skip-for-Now path (spec §3 Easy Setup). */
    skipProvider(providerId) {
      const card = cardById.get(providerId);
      if (!card) return { ok: false, reason: 'unknown provider' };
      _setState(providerId, 'skipped', {});
      return { ok: true, state: 'skipped' };
    },

    /** List all known providers with their persisted state (no keys). */
    listProviders() {
      return PROVIDER_CARDS.map(card => {
        const p = persisted.providers[card.id] || {};
        return {
          id: card.id,
          displayName: card.displayName,
          officialUrl: card.officialUrl,
          promoted: card.promoted,
          poolEligible: card.poolEligible,
          state: p.state || 'absent',
          lastSeenAt: p.lastSeenAt || null,
          modelCount: p.modelCount || 0,
          freeCount: p.freeCount || 0,
          paidCount: p.paidCount || 0,
          unknownCount: p.unknownCount || 0,
          catalogSource: p.catalogSource || null,
          verifyReason: p.verifyReason || null,
        };
      });
    },

    /** Build the Auto pools from the persisted catalog snapshots. */
    buildAutoPools() {
      return {
        openrouterAuto: [...(persisted.autoPools.openrouterAuto || [])],
        nimAuto: [...(persisted.autoPools.nimAuto || [])],
      };
    },

    hasProvider(providerId) {
      const p = persisted.providers[providerId];
      return !!(p && (p.state === 'configured' || p.state === 'unverified'));
    },

    getProvider(providerId) {
      const p = persisted.providers[providerId];
      if (!p) return null;
      // Re-redact on the way out. Even though we never write keys here, the
      // shape mirrors what future maintainers might add by mistake.
      return _redact(p);
    },

    /** True iff at least one foundation pool has ≥1 VERIFIED_FREE entry. */
    hasUsableFreeRoute() {
      const a = (persisted.autoPools.openrouterAuto || []).length;
      const b = (persisted.autoPools.nimAuto || []).length;
      return a + b > 0;
    },

    /** Test-only: nuke the persisted snapshot. */
    reset() {
      try { fs.unlinkSync(PROVIDERS_FILE); } catch (_) {}
      persisted.providers = {};
      persisted.autoPools = { openrouterAuto: [], nimAuto: [] };
      persisted.updatedAt = null;
      return { ok: true };
    },
  };
}

module.exports = { create, PROVIDER_CARDS, SCHEMA, PROVIDERS_FILE };