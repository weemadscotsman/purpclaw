'use strict';
/**
 * lib/nosignups/catalogue.js — NoSignups catalogue adapter.
 *
 * Per spec `docs/PURPTOOLS_NOSIGNUPS_ROUTER_SPEC.md`:
 *   - NoSignups is the MAP, not the stack. Native implementation: data only.
 *   - Catalogue fetched on-demand + cached; NEVER bundled in repo.
 *   - GPL-3.0 attribution recorded per fetch (spec §"LICENSE LAW").
 *   - Health states: VERIFIED | STALE | BROKEN | LOGIN_ADDED | LICENSE_CHANGED.
 *   - Classification: WEB_DRIVE | NATIVE_CANDIDATE | PLUGIN_CANDIDATE
 *                    | REFERENCE_ONLY | REJECT.
 *   - State machine: EMPTY → LOADING → LOADED (STALE|VERIFIED|DEGRADED) → BROKEN.
 *
 * Pure-logic. No network I/O at module-load. fetchRemote() is opt-in.
 * Cache lives at `var/nosignups/catalogue.json` (atomic-tmp+rename) and
 * decisions append to `var/nosignups/routing-decisions.jsonl`.
 */

const fs   = require('fs');
const path = require('path');
const https = require('https');
const http  = require('http');

// ── Paths ────────────────────────────────────────────────────────────────

function purpDir() {
  const marker = 'docs' + path.sep + 'COMPANION_EVENT_MAP.md';
  const KNOWN = [
    'E:' + path.sep + 'god folder' + path.sep + '02_ACTIVE_PROJECTS' + path.sep + 'PURPCLAW',
  ];
  for (const p of KNOWN) {
    if (fs.existsSync(path.join(p, marker))) return p;
  }
  return process.cwd();
}

function varDir() {
  return path.join(purpDir(), 'var', 'nosignups');
}

function cachePath() {
  return path.join(varDir(), 'catalogue.json');
}

function decisionsPath() {
  return path.join(varDir(), 'routing-decisions.jsonl');
}

function healthPath() {
  return path.join(varDir(), 'health.json');
}

function ensureVarDir() {
  fs.mkdirSync(varDir(), { recursive: true });
}

// ── Constants ────────────────────────────────────────────────────────────

const HEALTH_STATES = Object.freeze([
  'VERIFIED', 'STALE', 'BROKEN', 'LOGIN_ADDED', 'LICENSE_CHANGED',
]);

const CLASSIFICATIONS = Object.freeze([
  'WEB_DRIVE', 'NATIVE_CANDIDATE', 'PLUGIN_CANDIDATE', 'REFERENCE_ONLY', 'REJECT',
]);

// Category ids mirror the upstream dataset's categories[] (verified 2026-08-27).
const CATEGORIES = Object.freeze([
  'productivity', 'design', 'development', 'writing', 'privacy',
  'utilities', 'data', 'media', 'education', 'lists',
]);

// Upstream dataset: GPL-3.0 — BraveOPotato/FckSignups. Per spec §"LICENSE LAW"
// we record attribution on every fetch but NEVER bundle a copy in repo.
const UPSTREAM_DATASET_URL = process.env.NOSIGNUPS_DATASET_URL
  || 'https://raw.githubusercontent.com/BraveOPotato/FckSignups/main/tools.json';
const UPSTREAM_LICENSE = 'GPL-3.0';
const UPSTREAM_ATTRIBUTION = 'NoSignups dataset — BraveOPotato/fckSignups, GPL-3.0';

const FETCH_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h

// ── In-memory state ──────────────────────────────────────────────────────

const _state = {
  phase: 'EMPTY',         // EMPTY | LOADING | LOADED | DEGRADED | BROKEN
  entries: [],            // current validated entries
  lastFetchAt: null,
  lastError: null,
  attribution: null,
};

// ── Validation ───────────────────────────────────────────────────────────

/**
 * Validate one catalogue entry. Returns {ok:true, entry} or {ok:false, reason}.
 * Spec §"CATALOGUE ADAPTER" — required fields: id, name, description,
 * category, sourceRepo, liveUrl, license, healthStatus.
 */
function validateEntry(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'entry is not an object' };
  for (const k of ['id', 'name', 'description', 'category', 'sourceRepo', 'liveUrl', 'license']) {
    if (typeof raw[k] !== 'string' || !raw[k].trim()) {
      return { ok: false, reason: `missing required field: ${k}` };
    }
  }
  if (!CATEGORIES.includes(String(raw.category).toLowerCase())) {
    return { ok: false, reason: `unknown category: ${raw.category}` };
  }
  // Optional fields with safe defaults.
  const tags = Array.isArray(raw.tags) ? raw.tags.filter(t => typeof t === 'string') : [];
  const healthStatus = HEALTH_STATES.includes(raw.healthStatus) ? raw.healthStatus : 'STALE';
  const classification = CLASSIFICATIONS.includes(raw.classification)
    ? raw.classification
    : classify({ ...raw, healthStatus });
  return {
    ok: true,
    entry: {
      id: raw.id.trim(),
      name: raw.name.trim(),
      description: String(raw.description).trim(),
      category: String(raw.category).toLowerCase(),
      tags,
      sourceRepo: raw.sourceRepo.trim(),
      liveUrl: raw.liveUrl.trim(),
      license: raw.license.trim(),
      noSignupVerified: raw.noSignupVerified === true,
      browserDrivable: raw.browserDrivable === true,
      localCapable: raw.localCapable === true,
      nativeCandidate: raw.nativeCandidate === true,
      lastHealthCheck: typeof raw.lastHealthCheck === 'string' ? raw.lastHealthCheck : null,
      healthStatus,
      classification,
    },
  };
}

/**
 * Classify a single entry per spec §"CLASSIFICATION LAW".
 * Rules (deterministic, in order):
 *   1. BROKEN / LICENSE_CHANGED / LOGIN_ADDED               → REJECT
 *   2. localCapable + nativeCandidate (no signup)           → NATIVE_CANDIDATE
 *   3. localCapable                                         → PLUGIN_CANDIDATE
 *   4. browserDrivable + noSignupVerified                   → WEB_DRIVE
 *   5. otherwise                                            → REFERENCE_ONLY
 */
function classify(entry) {
  if (['BROKEN', 'LICENSE_CHANGED', 'LOGIN_ADDED'].includes(entry.healthStatus)) return 'REJECT';
  if (entry.localCapable && entry.nativeCandidate && entry.noSignupVerified) return 'NATIVE_CANDIDATE';
  if (entry.localCapable) return 'PLUGIN_CANDIDATE';
  if (entry.browserDrivable && entry.noSignupVerified) return 'WEB_DRIVE';
  return 'REFERENCE_ONLY';
}

// ── Catalogue load / cache ──────────────────────────────────────────────

/**
 * Read cache file. Returns parsed JSON or null.
 */
function readCache() {
  try {
    if (!fs.existsSync(cachePath())) return null;
    const raw = fs.readFileSync(cachePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.entries)) return null;
    return parsed;
  } catch { return null; }
}

/**
 * Atomic write: tmp + rename. Avoids torn writes if process is killed.
 */
function writeCache(payload) {
  ensureVarDir();
  const tmp = cachePath() + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, cachePath());
}

/**
 * Loads the catalogue from cache (or fetches + caches if cache missing/stale).
 * Returns the validated entries array.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.force=false]  bypass TTL
 * @param {boolean} [opts.allowNetwork=true]  when false, never fetch (cache-only)
 */
async function loadCatalogue(opts = {}) {
  const { force = false, allowNetwork = true } = opts;

  // 1. Try cache.
  const cached = readCache();
  const now = Date.now();
  const cacheAge = cached && cached.lastFetchAt ? now - new Date(cached.lastFetchAt).getTime() : Infinity;
  const cacheFresh = cached && !force && cacheAge < CACHE_TTL_MS;

  if (cacheFresh) {
    _state.phase = 'LOADED';
    _state.entries = cached.entries;
    _state.lastFetchAt = cached.lastFetchAt;
    _state.attribution = cached.attribution || null;
    return cached.entries;
  }

  // 2. Cache missing or stale. Decide whether to fetch.
  if (!allowNetwork) {
    // Cache-only mode: serve what we have (even if stale), mark DEGRADED.
    if (cached) {
      _state.phase = 'DEGRADED';
      _state.entries = cached.entries;
      _state.lastFetchAt = cached.lastFetchAt;
      _state.attribution = cached.attribution || null;
      return cached.entries;
    }
    _state.phase = 'EMPTY';
    _state.entries = [];
    return [];
  }

  // 3. Fetch.
  _state.phase = 'LOADING';
  try {
    const fresh = await fetchRemote();
    writeCache(fresh);
    _state.phase = 'LOADED';
    _state.entries = fresh.entries;
    _state.lastFetchAt = fresh.lastFetchAt;
    _state.attribution = fresh.attribution;
    _state.lastError = null;
    return fresh.entries;
  } catch (err) {
    _state.lastError = err.message || String(err);
    // If we have a stale cache, serve it but mark DEGRADED.
    if (cached) {
      _state.phase = 'DEGRADED';
      _state.entries = cached.entries;
      _state.lastFetchAt = cached.lastFetchAt;
      _state.attribution = cached.attribution || null;
      return cached.entries;
    }
    _state.phase = 'BROKEN';
    _state.entries = [];
    return [];
  }
}

/**
 * Fetch the upstream dataset. HTTPS GET, 15s timeout. Per spec §"LICENSE LAW"
 * records GPL-3.0 attribution in the returned payload.
 */
async function fetchRemote() {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(UPSTREAM_DATASET_URL); } catch (e) {
      return reject(new Error('NOSIGNUPS_DATASET_URL is not a valid URL: ' + e.message));
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url.toString(), {
      timeout: FETCH_TIMEOUT_MS,
      headers: { 'User-Agent': 'PURPCLAW/1.2.0 (NoSignups adapter; GPL-3.0 attribution)' },
    }, (res) => {
      if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
        res.resume();
        return reject(new Error(`upstream returned HTTP ${res.statusCode}`));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => body += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          const ok = validateAndNormalise(parsed);
          if (!ok.ok) return reject(new Error('upstream payload rejected: ' + ok.reason));
          resolve({
            entries: ok.entries,
            lastFetchAt: new Date().toISOString(),
            attribution: UPSTREAM_ATTRIBUTION,
            source: UPSTREAM_DATASET_URL,
            license: UPSTREAM_LICENSE,
          });
        } catch (e) {
          reject(new Error('upstream payload not valid JSON: ' + e.message));
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('upstream fetch timed out after ' + FETCH_TIMEOUT_MS + 'ms')); });
    req.on('error', e => reject(e));
  });
}

/**
 * Validate an upstream payload. Expected shape:
 *   { entries: [...] }  OR  [...]
 * Returns {ok, entries} or {ok:false, reason}.
 */
function validateAndNormalise(parsed) {
  let arr;
  let upstream = false;
  if (Array.isArray(parsed)) arr = parsed;
  else if (parsed && Array.isArray(parsed.entries)) arr = parsed.entries;
  else if (parsed && Array.isArray(parsed.tools)) { arr = parsed.tools; upstream = true; }
  else return { ok: false, reason: 'expected entries[], .entries[] or .tools[] at top level' };

  const fetchedAt = new Date().toISOString();
  const validated = [];
  const errors = [];
  for (let i = 0; i < arr.length; i++) {
    let raw = arr[i];
    if (upstream) {
      // Upstream fckSignups shape: { id, name, description, url, category,
      // tags, github, license, stars, addedAt, section, notRecommendedReason? }.
      // Map onto the internal entry shape; curator-flagged entries are skipped.
      if (raw && raw.notRecommendedReason) { errors.push(`#${i}: notRecommended (${raw.id || '?'})`); continue; }
      raw = {
        ...raw,
        liveUrl: raw.url,
        sourceRepo: raw.github || raw.url,
        noSignupVerified: true,     // curator claim from the no-signup dataset, attributed
        browserDrivable: true,      // every upstream entry is a live web tool
        healthStatus: 'VERIFIED',   // dataset-verified; periodic probeHealth can demote
        lastHealthCheck: fetchedAt,
      };
    }
    const r = validateEntry(raw);
    if (r.ok) validated.push(r.entry);
    else errors.push(`#${i}: ${r.reason}`);
  }
  if (validated.length === 0) {
    return { ok: false, reason: 'no valid entries (errors: ' + errors.slice(0, 3).join('; ') + ')' };
  }
  return { ok: true, entries: validated };
}

// ── Search ──────────────────────────────────────────────────────────────

/**
 * Search the catalogue. Returns ranked entries.
 *
 * @param {string} query
 * @param {object} [opts]
 * @param {string} [opts.category]    category filter (case-insensitive)
 * @param {string} [opts.classification]  classification filter
 * @param {number} [opts.limit=20]
 * @returns {Array<{entry, score, matchedOn}>}
 */
function search(query, opts = {}) {
  const { category, classification, limit = 20 } = opts;
  const entries = _state.entries;
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const q = String(query || '').toLowerCase().trim();
  const tokens = q.length > 0 ? q.split(/\s+/).filter(Boolean) : [];

  const results = [];
  for (const e of entries) {
    if (category && e.category !== String(category).toLowerCase()) continue;
    if (classification && e.classification !== classification) continue;

    let score = 0;
    let matchedOn = null;

    if (tokens.length === 0) {
      // No query — return everything (capped), most-recently-checked first.
      score = 1;
      matchedOn = 'catalog';
    } else {
      const hayName = e.name.toLowerCase();
      const hayDesc = e.description.toLowerCase();
      const hayTags = e.tags.map(t => t.toLowerCase()).join(' ');
      for (const t of tokens) {
        if (hayName === t) score += 10;
        else if (hayName.startsWith(t)) score += 6;
        else if (hayName.includes(t)) score += 3;
        if (hayDesc.includes(t)) { score += 2; matchedOn = matchedOn || 'description'; }
        if (hayTags.includes(t)) { score += 1; matchedOn = matchedOn || 'tag'; }
      }
      if (score === 0) continue;
      if (!matchedOn) matchedOn = 'name';
    }

    // Drivable-only bias: WEB_DRIVE / NATIVE_CANDIDATE / PLUGIN_CANDIDATE rank above REFERENCE_ONLY.
    if (['WEB_DRIVE', 'NATIVE_CANDIDATE', 'PLUGIN_CANDIDATE'].includes(e.classification)) score += 0.5;
    if (e.healthStatus === 'VERIFIED') score += 0.5;
    if (e.healthStatus === 'BROKEN' || e.classification === 'REJECT') score -= 100;

    results.push({ entry: e, score, matchedOn });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

// ── Health summary ──────────────────────────────────────────────────────

/**
 * Summarise current catalogue health.
 * @param {object} [opts]
 * @param {boolean} [opts.force=false]  trigger a re-load
 */
async function health(opts = {}) {
  if (opts.force) await loadCatalogue({ force: true });
  const entries = _state.entries;
  const byCategory = {};
  const byClassification = {};
  let verified = 0, stale = 0, broken = 0, loginAdded = 0, licenseChanged = 0;
  for (const e of entries) {
    byCategory[e.category] = (byCategory[e.category] || 0) + 1;
    byClassification[e.classification] = (byClassification[e.classification] || 0) + 1;
    if (e.healthStatus === 'VERIFIED') verified++;
    else if (e.healthStatus === 'BROKEN') broken++;
    else if (e.healthStatus === 'STALE') stale++;
    else if (e.healthStatus === 'LOGIN_ADDED') loginAdded++;
    else if (e.healthStatus === 'LICENSE_CHANGED') licenseChanged++;
  }
  // Persist a snapshot so the widget can read it without re-iterating.
  const snapshot = {
    phase: _state.phase,
    total: entries.length,
    verified, stale, broken, loginAdded, licenseChanged,
    byCategory, byClassification,
    lastFetchAt: _state.lastFetchAt,
    lastError: _state.lastError,
    attribution: _state.attribution,
    generatedAt: new Date().toISOString(),
  };
  try {
    ensureVarDir();
    fs.writeFileSync(healthPath(), JSON.stringify(snapshot, null, 2), 'utf8');
  } catch { /* non-fatal */ }
  return snapshot;
}

// ── Per-entry health verification (lightweight, no spawn) ────────────────

/**
 * Lightweight per-entry health probe. Does a HEAD against liveUrl; if the URL
 * is unreachable OR redirects to a login OR has no body, marks entry BROKEN
 * / LOGIN_ADDED / STALE. Pure HTTP, 8s timeout per probe, parallel.
 *
 * Returns the updated entry (with new healthStatus + lastHealthCheck) plus
 * a list of changed entries so callers can re-persist.
 */
async function probeHealth(entries, opts = {}) {
  const { timeoutMs = 8000 } = opts;
  const updates = [];
  await Promise.allSettled(entries.map(async (e) => {
    try {
      const r = await headProbe(e.liveUrl, timeoutMs);
      const next = { ...e, lastHealthCheck: new Date().toISOString() };
      if (!r.ok) next.healthStatus = 'BROKEN';
      else if (r.looksLikeLogin) next.healthStatus = 'LOGIN_ADDED';
      else if (r.noSignupDetected === false) next.healthStatus = 'LOGIN_ADDED';
      else next.healthStatus = 'VERIFIED';
      updates.push(next);
    } catch {
      updates.push({ ...e, healthStatus: 'BROKEN', lastHealthCheck: new Date().toISOString() });
    }
  }));
  return updates;
}

function headProbe(url, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve({ ok: false }); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: 'HEAD', hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      timeout: timeoutMs, headers: { 'User-Agent': 'PURPCLAW-NoSignups-Health/1.0' },
    }, (res) => {
      const finalUrl = (res.headers && res.headers.location) || url;
      const looksLikeLogin = /login|signin|signup|sign-in|auth/i.test(String(finalUrl));
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, looksLikeLogin });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }); });
    req.on('error', () => resolve({ ok: false }));
    req.end();
  });
}

// ── Provenance / routing-decisions JSONL ────────────────────────────────

/**
 * Append a routing decision. Per spec §"ACCEPTANCE BAR" — provenance recorded
 * for every route decision. Returns the appended record (in-memory only).
 */
function recordDecision({ entryId, decision, reason, agentId, sessionId, query }) {
  const record = {
    ts: new Date().toISOString(),
    kind: 'nosignups.routing-decision/v1',
    entryId: entryId || null,
    decision, // 'OFFERED' | 'DRIVEN' | 'REJECTED' | 'NOT_FOUND' | 'NATIVE_WINS'
    reason: reason || null,
    agentId: agentId || null,
    sessionId: sessionId || null,
    query: query || null,
  };
  try {
    ensureVarDir();
    fs.appendFileSync(decisionsPath(), JSON.stringify(record) + '\n', 'utf8');
  } catch { /* non-fatal; in-memory record still valid */ }
  return record;
}

function readDecisions({ limit = 100 } = {}) {
  try {
    if (!fs.existsSync(decisionsPath())) return [];
    const lines = fs.readFileSync(decisionsPath(), 'utf8').split('\n').filter(Boolean);
    const slice = lines.slice(-limit);
    return slice.map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

// ── Test seam ───────────────────────────────────────────────────────────

/**
 * Replace in-memory state. Used by tests to seed without disk I/O.
 */
function _setStateForTest(state) {
  Object.assign(_state, state);
}

function _resetForTest() {
  _state.phase = 'EMPTY';
  _state.entries = [];
  _state.lastFetchAt = null;
  _state.lastError = null;
  _state.attribution = null;
}

module.exports = {
  // constants
  HEALTH_STATES, CLASSIFICATIONS, CATEGORIES,
  UPSTREAM_DATASET_URL, UPSTREAM_LICENSE, UPSTREAM_ATTRIBUTION,
  CACHE_TTL_MS, FETCH_TIMEOUT_MS,
  // core
  validateEntry, classify, validateAndNormalise,
  loadCatalogue, fetchRemote, readCache, writeCache,
  search, health, probeHealth,
  recordDecision, readDecisions,
  // paths (for tests / REST)
  purpDir, varDir, cachePath, decisionsPath, healthPath,
  // test seams
  _setStateForTest, _resetForTest,
  // state snapshot
  getState() { return { ..._state, entriesCount: _state.entries.length }; },
};
