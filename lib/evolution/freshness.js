'use strict';

/**
 * lib/evolution/freshness.js
 * ═══════════════════════════
 * Freshness metadata model for integrations (skills, providers, tools).
 *
 * Each integration tracks when it was last verified against its OFFICIAL
 * source of truth (docs URL, SDK version, API catalogue). Drift signals
 * are computed by comparing the stored freshness record to a current
 * catalogue snapshot (e.g. openrouter-catalog for OpenRouter).
 *
 * Store: agent_work/evolution/freshness.json
 *   { entries: { [integration_id]: FreshnessEntry }, savedAt }
 *
 * FreshnessEntry schema:
 *   {
 *     integration_id:      string,   // canonical id (skill name / provider id)
 *     source_authority:   string,   // 'openrouter-catalog' | 'nim-docs' | ...
 *     docs_url:           string|null,
 *     sdk_name:           string|null,
 *     sdk_version:        string|null,
 *     api_version:        string|null,
 *     last_docs_check:    string|null,  // ISO when docs were last fetched
 *     last_verified_call: string|null,  // ISO when a live call last succeeded
 *     last_successful_test:string|null, // ISO when a test harness last passed
 *     known_deprecations:  string[],    // list of deprecated endpoints/params
 *     capabilities_hash:   string|null, // hash of advertised capabilities
 *     implementation_version: string|null, // version of local impl
 *     confidence:         number,    // 0..1 — how sure we are this is current
 *   }
 *
 * Drift signal types:
 *   DOCS_NEWER_THAN_IMPLEMENTATION  — last_docs_check newer than last_verified_call
 *   SDK_VERSION_CHANGED             — currentCatalogue.sdk_version differs
 *   ENDPOINT_DEPRECATED             — entry in known_deprecations matches live
 *   NO_VERIFIED_CALL                — last_verified_call null
 *   CAPABILITIES_HASH_MISMATCH      — hash differs from catalogue
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const STORE_FILE = path.join(ROOT, 'agent_work', 'evolution', 'freshness.json');

const DEFAULT_TTL_DAYS = 30;

function _ensureDir() {
  try { fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true }); } catch {}
}

function _emptyStore() {
  return { entries: {}, savedAt: new Date().toISOString() };
}

/** Load the freshness store from disk. Returns empty store on miss. */
function load() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.entries === 'object') return parsed;
  } catch {}
  return _emptyStore();
}

/** Save the freshness store to disk. Best-effort. */
function save(store) {
  _ensureDir();
  store.savedAt = new Date().toISOString();
  try { fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2)); } catch {}
}

/** Get a single freshness entry by integration_id, or null. */
function getEntry(store, integrationId) {
  return (store && store.entries && store.entries[integrationId]) || null;
}

/** Create a fresh entry with defaults for required fields. */
function createEntry(integrationId, partial = {}) {
  return {
    integration_id:      integrationId,
    source_authority:    partial.source_authority || 'unknown',
    docs_url:            partial.docs_url || null,
    sdk_name:            partial.sdk_name || null,
    sdk_version:         partial.sdk_version || null,
    api_version:         partial.api_version || null,
    last_docs_check:     partial.last_docs_check || null,
    last_verified_call:  partial.last_verified_call || null,
    last_successful_test:partial.last_successful_test || null,
    known_deprecations:  Array.isArray(partial.known_deprecations) ? partial.known_deprecations : [],
    capabilities_hash:   partial.capabilities_hash || null,
    implementation_version: partial.implementation_version || null,
    confidence:         typeof partial.confidence === 'number' ? partial.confidence : 0,
  };
}

/**
 * Mark an integration as verified at the given timestamp.
 * Updates last_verified_call + confidence to 1.0, persists.
 */
function touchVerified(store, integrationId, opts = {}) {
  if (!store.entries) store.entries = {};
  const now = new Date().toISOString();
  let entry = store.entries[integrationId];
  if (!entry) {
    entry = createEntry(integrationId, { source_authority: opts.source_authority });
    store.entries[integrationId] = entry;
  }
  entry.last_verified_call = now;
  if (opts.last_successful_test) entry.last_successful_test = opts.last_successful_test;
  if (opts.capabilities_hash) entry.capabilities_hash = opts.capabilities_hash;
  if (opts.sdk_version) entry.sdk_version = opts.sdk_version;
  entry.confidence = 1.0;
  return entry;
}

/** Mark docs as checked (fetched from official source). */
function touchDocsChecked(store, integrationId, opts = {}) {
  if (!store.entries) store.entries = {};
  const now = new Date().toISOString();
  let entry = store.entries[integrationId];
  if (!entry) {
    entry = createEntry(integrationId, { source_authority: opts.source_authority });
    store.entries[integrationId] = entry;
  }
  entry.last_docs_check = now;
  if (opts.docs_url) entry.docs_url = opts.docs_url;
  if (opts.known_deprecations) entry.known_deprecations = opts.known_deprecations;
  if (opts.api_version) entry.api_version = opts.api_version;
  return entry;
}

/**
 * Is this entry stale? Stale if older than ttlDays since last_verified_call
 * (or never verified). Returns boolean.
 */
function isStale(entry, ttlDays = DEFAULT_TTL_DAYS) {
  if (!entry) return true;
  if (!entry.last_verified_call) return true;
  const ageMs = Date.now() - Date.parse(entry.last_verified_call);
  if (!Number.isFinite(ageMs)) return true;
  return ageMs > ttlDays * 24 * 60 * 60 * 1000;
}

/** Compute a stable hash of a capabilities object (sorted keys). */
function hashCapabilities(caps) {
  try {
    const norm = JSON.stringify(caps, Object.keys(caps).sort());
    return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
  } catch { return null; }
}

/**
 * Compute drift signals between a freshness entry and the current
 * official catalogue snapshot. Returns array of typed drift objects:
 *   { type, detail, severity }
 * severity: 'info' | 'warn' | 'critical'
 */
function driftSignals(entry, currentCatalogue) {
  const signals = [];
  if (!entry) return signals;

  // NO_VERIFIED_CALL
  if (!entry.last_verified_call) {
    signals.push({
      type: 'NO_VERIFIED_CALL',
      detail: `integration "${entry.integration_id}" has never had a verified live call`,
      severity: 'warn',
    });
  }

  // DOCS_NEWER_THAN_IMPLEMENTATION
  if (entry.last_docs_check && entry.last_verified_call) {
    if (Date.parse(entry.last_docs_check) > Date.parse(entry.last_verified_call)) {
      signals.push({
        type: 'DOCS_NEWER_THAN_IMPLEMENTATION',
        detail: `docs checked ${entry.last_docs_check} but last verified call was ${entry.last_verified_call}`,
        severity: 'warn',
      });
    }
  }

  // SDK_VERSION_CHANGED
  if (currentCatalogue && currentCatalogue.sdk_version && entry.sdk_version &&
      currentCatalogue.sdk_version !== entry.sdk_version) {
    signals.push({
      type: 'SDK_VERSION_CHANGED',
      detail: `entry has sdk_version ${entry.sdk_version} but catalogue reports ${currentCatalogue.sdk_version}`,
      severity: 'warn',
    });
  }

  // ENDPOINT_DEPRECATED
  if (currentCatalogue && Array.isArray(currentCatalogue.deprecated) &&
      Array.isArray(entry.known_deprecations) && entry.known_deprecations.length) {
    for (const dep of entry.known_deprecations) {
      if (currentCatalogue.deprecated.includes(dep)) {
        signals.push({
          type: 'ENDPOINT_DEPRECATED',
          detail: `endpoint "${dep}" is in known_deprecations and confirmed deprecated by catalogue`,
          severity: 'critical',
        });
      }
    }
  }

  // CAPABILITIES_HASH_MISMATCH
  if (currentCatalogue && currentCatalogue.capabilities_hash &&
      entry.capabilities_hash &&
      currentCatalogue.capabilities_hash !== entry.capabilities_hash) {
    signals.push({
      type: 'CAPABILITIES_HASH_MISMATCH',
      detail: `entry hash ${entry.capabilities_hash} != catalogue hash ${currentCatalogue.capabilities_hash}`,
      severity: 'warn',
    });
  }

  return signals;
}

module.exports = {
  STORE_FILE,
  DEFAULT_TTL_DAYS,
  load,
  save,
  getEntry,
  createEntry,
  touchVerified,
  touchDocsChecked,
  isStale,
  hashCapabilities,
  driftSignals,
};
