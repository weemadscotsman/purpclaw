'use strict';

/**
 * lib/nvidia-inventory.js — live NVIDIA model inventory for AUTO routing.
 *
 * Replaces every hard-coded NVIDIA model list in the codebase. The
 * contract is strict: AUTO must never route to a model merely because
 * a static config remembers it. Before an AUTO mission picks NVIDIA,
 * this module is asked for the live inventory.
 *
 * Behaviour:
 *   - inventory fresh < TTL_MS    → use cached live inventory
 *   - inventory stale              → GET /v1/models, replace atomically
 *   - inventory refresh fails      → use last-known-good, mark discovery stale
 *                                   never invent models
 *
 * Two-provider rule: hosted NVIDIA and local self-hosted NIM are
 * separate provider instances even though both speak OpenAI-compatible
 * APIs. Their inventories are fetched from different endpoints.
 *
 * Pure functions only. No caching beyond module-level cache that the
 * caller can clear. No side effects beyond the HTTP request itself.
 */

const http = require('node:http');
const https = require('node:https');

const TTL_MS = 60 * 1000;          // 60 seconds — refresh if older than this
const REFRESH_TIMEOUT_MS = 8 * 1000;

// Module-level cache. Holds BOTH the inventory and the time it was
// last successfully fetched. Refresh failures don't replace the cache —
// the last-known-good stays until a fresh fetch succeeds.
const cache = {
  hosted: { models: [], fetchedAt: 0, lastErrorAt: 0, lastError: null },
  localNim: { models: [], fetchedAt: 0, lastErrorAt: 0, lastError: null },
};

function nowMs() { return Date.now(); }
function isStale(entry) { return nowMs() - entry.fetchedAt > TTL_MS; }

function fetchHttps(hostname, path, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname, port: 443, path, method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      timeout: REFRESH_TIMEOUT_MS,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(buf)); }
        catch (e) { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('refresh timeout')); });
    req.on('error', reject);
    req.end();
  });
}

function normalizeHostedModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id || raw.name;
  if (!id || typeof id !== 'string') return null;
  return {
    provider: 'nvidia',
    instance: 'hosted',
    id,
    available: true,
    discoveredAt: nowMs(),
  };
}

/**
 * Fetch the live hosted NVIDIA inventory.
 * Returns an array of normalised model records on success.
 * Throws on transport / non-200 / non-JSON failure — the caller
 * (getNvidiaInventory) handles the cache-fallback path.
 */
async function fetchHostedInventory(apiKey) {
  // Use the exported binding so test patches to module.fetchHttps take effect.
  const body = await module.exports.fetchHttps(
    'integrate.api.nvidia.com',
    '/v1/models',
    apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  );
  if (!body || !Array.isArray(body.data)) {
    throw new Error('NVIDIA /v1/models did not return a data array');
  }
  return body.data.map(normalizeHostedModel).filter(Boolean);
}

/**
 * Fetch the live local NIM inventory (self-hosted container).
 * The endpoint is conventionally /v1/models at the local NIM URL.
 */
async function fetchLocalNimInventory(baseUrl) {
  const u = new URL('/v1/models', baseUrl);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { Accept: 'application/json' },
      timeout: REFRESH_TIMEOUT_MS,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(buf)); }
        catch { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('refresh timeout')); });
    req.on('error', reject);
    req.end();
  });
}

function normalizeLocalModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id || raw.name;
  if (!id || typeof id !== 'string') return null;
  return {
    provider: 'nvidia-nim',
    instance: 'local',
    id,
    available: true,
    discoveredAt: nowMs(),
  };
}

/**
 * Return a live inventory for the named NVIDIA provider instance.
 * Honors the TTL cache. On refresh failure returns the cached
 * inventory (if any) with `staleSince` populated. Never invents models.
 *
 * opts.apiKey  — required for hosted.
 * opts.baseUrl — required for local.
 * opts.forceRefresh — bypass TTL.
 */
async function getNvidiaInventory(opts = {}) {
  const instance = opts.instance === 'local' ? 'localNim' : 'hosted';
  const entry = cache[instance];
  if (!opts.forceRefresh && !isStale(entry) && entry.models.length > 0) {
    return inventoryResult(instance, entry, false);
  }
  try {
    let models;
    if (instance === 'localNim') {
      if (!opts.baseUrl) throw new Error('local NIM baseUrl required');
      // Use the exported binding so test patches to module.exports.fetchLocalNimInventory take effect.
      const raw = await module.exports.fetchLocalNimInventory(opts.baseUrl);
      models = raw.map(normalizeLocalModel).filter(Boolean);
    } else {
      // Use the exported binding so test patches to module.exports.fetchHttps take effect.
      const raw = await module.exports.fetchHostedInventory(opts.apiKey);
      models = raw.map(normalizeHostedModel).filter(Boolean);
    }
    entry.models = models;
    entry.fetchedAt = nowMs();
    entry.lastError = null;
    return inventoryResult(instance, entry, false);
  } catch (err) {
    entry.lastErrorAt = nowMs();
    entry.lastError = String(err && err.message || err);
    // Refresh failure: NEVER invent models. Return last-known-good with
    // a stale flag so the caller can decide what to do.
    return inventoryResult(instance, entry, true);
  }
}

function inventoryResult(instance, entry, stale) {
  return {
    instance: instance === 'localNim' ? 'local' : 'hosted',
    models: entry.models.slice(),
    fetchedAt: entry.fetchedAt,
    ageMs: entry.fetchedAt > 0 ? nowMs() - entry.fetchedAt : null,
    stale,
    lastError: entry.lastError,
    source: entry.fetchedAt > 0 ? 'live' : 'unknown',
  };
}

/** For tests and forced refresh from cockpit UI. */
function clearInventoryCache() {
  cache.hosted = { models: [], fetchedAt: 0, lastErrorAt: 0, lastError: null };
  cache.localNim = { models: [], fetchedAt: 0, lastErrorAt: 0, lastError: null };
}

module.exports = {
  getNvidiaInventory,
  clearInventoryCache,
  fetchHostedInventory,
  fetchLocalNimInventory,
  fetchHttps,           // exported for test-seam patching
  normalizeHostedModel,
  normalizeLocalModel,
  TTL_MS,
};
