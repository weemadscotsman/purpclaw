'use strict';
/**
 * lib/onboarding/secret-canary.js — Plant-and-sweep primitive for spec §11 TVG.
 *
 * The TVG secret-escape canary works in two phases:
 *   1. PLANT a unique sentinel string into the vault (the legitimate source).
 *   2. SWEEP every output surface (log/exports/cert receipts/transcripts/etc.)
 *      and ASSERT the sentinel never appears OUTSIDE the vault.
 *
 * If the sentinel appears anywhere else, the surface is leaking vault contents
 * — spec §11 forbids plaintext keys in transcripts, logs, exports, certificates.
 *
 * The sentinel is shaped to avoid colliding with any real key pattern that
 * lib/secret-redactor.js would redact (no `sk-` / `nvapi-` / `Bearer` / `eyJ.`
 * / pure-hex ≥40 chars / JWT shapes). Format: `purpclaw-canary-<8 base32>-<8 hex>-NEVER-LEAK`.
 *
 * Pure logic. Vault and redactor are caller-supplied (test seam).
 */

const crypto = require('crypto');

// Alphabet: RFC 4648 base32 (no padding, mixed A-Z + 2-7). Avoids digit
// ambiguity with hex so the sentinel reads unambiguously in logs.
function _b32(n) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  return crypto.randomBytes(n).toString('binary')
    .split('').map((b) => alphabet[b.charCodeAt(0) & 31]).join('').slice(0, n);
}

function _hex(n) {
  return crypto.randomBytes(n).toString('hex').slice(0, n * 2);
}

/**
 * Mint a fresh sentinel. Same shape every time (no random fields the test
 * suite would need to parse): `purpclaw-canary-<8 b32>-<8 hex>-NEVER-LEAK`.
 */
function mintSentinel() {
  return `purpclaw-canary-${_b32(8)}-${_hex(4)}-NEVER-LEAK`;
}

/**
 * Plant the sentinel into the vault under a namespaced key. Caller-supplied
 * vault must support `set(key, value)`. Returns { ok, sentinel, key, plantedAt }.
 *
 * @param {object} opts
 * @param {object} opts.vault          vault with set(key, value)
 * @param {string} [opts.key]          namespaced vault key (default '__canary.sentinel__')
 * @param {string} [opts.sentinel]     override sentinel (default: mint fresh)
 */
function plant({ vault, key, sentinel } = {}) {
  if (!vault || typeof vault.set !== 'function') {
    return { ok: false, reason: 'vault.set is required' };
  }
  const k = key || '__canary.sentinel__';
  const s = sentinel || mintSentinel();
  try {
    vault.set(k, s);
    return { ok: true, sentinel: s, key: k, plantedAt: new Date().toISOString() };
  } catch (err) {
    return { ok: false, reason: 'vault.set threw: ' + (err && err.message || String(err)) };
  }
}

/**
 * Remove the planted sentinel from the vault. Idempotent — succeeds even if
 * the key was never planted or was already removed.
 */
function cleanup({ vault, key } = {}) {
  if (!vault || typeof vault.delete !== 'function') {
    // Without delete, callers can `vault.set(key, undefined)` and rely on
    // the vault's own serialization. But to stay portable, we attempt a
    // best-effort delete and report what we tried.
    return { ok: true, note: 'vault has no delete(); sentinel left in place' };
  }
  try {
    vault.delete(key || '__canary.sentinel__');
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'vault.delete threw: ' + (err && err.message || String(err)) };
  }
}

/**
 * Sweep a payload for the sentinel. Walks objects, arrays, buffers, and
 * strings recursively. Returns { ok, escaped: [name, ...] } where `escaped`
 * lists the names of payloads that contained the sentinel.
 *
 * IMPORTANT: vault is intentionally excluded — the sentinel lives there
 * legitimately; surfacing in `vault` is the plant, not a leak. Callers
 * control surface names.
 *
 * @param {object} surfaces  { surfaceName: payload, ... }
 * @param {string} sentinel
 * @param {object} [opts]
 * @param {string[]} [opts.exclude]  extra surface names to exclude (default ['vault'])
 */
function sweep(surfaces, sentinel, opts) {
  const list = surfaces || {};
  const exclude = (opts && opts.exclude) || ['vault'];
  const seen = new Set();
  const escaped = [];
  const scanned = [];

  for (const [name, payload] of Object.entries(list)) {
    if (exclude.includes(name)) continue;
    scanned.push(name);
    if (_containsSentinel(payload, sentinel, seen)) {
      escaped.push(name);
    }
  }

  return {
    ok: escaped.length === 0,
    scanned,
    escaped,
    reason: escaped.length ? `sentinel leaked via: ${escaped.join(', ')}` : null,
    at: new Date().toISOString(),
  };
}

/**
 * Recursive walker. Returns true on first match. Uses a seen-set to guard
 * against cycles in JSON-with-self-refs (shouldn't happen for parsed JSON but
 * defensive).
 */
function _containsSentinel(value, sentinel, seen) {
  if (sentinel == null || sentinel === '') return false;
  if (typeof value === 'string') return value.includes(sentinel);
  if (Buffer.isBuffer(value)) return value.toString('utf8').includes(sentinel);
  if (value === null || value === undefined) return false;
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (_containsSentinel(value[i], sentinel, seen)) return true;
    }
    return false;
  }
  for (const k of Object.keys(value)) {
    if (k === sentinel) return true; // detect sentinel as a KEY NAME (spec §11 surface)
    if (_containsSentinel(value[k], sentinel, seen)) return true;
  }
  return false;
}

/**
 * Convenience: combined plant + sweep over a fully-prepared surface map.
 * The vault reference is passed both for planting AND for the caller to
 * include in the surfaces map under key `vault`.
 *
 * @param {object} opts
 * @param {object} opts.vault         (must have set, optionally delete)
 * @param {object} opts.surfaces      map of surface-name → payload (vault key excluded from sweep)
 * @param {string} [opts.sentinel]    override (default: mint fresh)
 * @returns { ok, planted, sweepResult }
 */
function run({ vault, surfaces, sentinel } = {}) {
  const planted = plant({ vault, sentinel });
  if (!planted.ok) {
    return { ok: false, planted, sweepResult: null, reason: 'plant failed: ' + planted.reason };
  }
  const sweepResult = sweep(surfaces || {}, planted.sentinel);
  return {
    ok: planted.ok && sweepResult.ok,
    planted,
    sweepResult,
    reason: sweepResult.ok ? null : sweepResult.reason,
  };
}

module.exports = {
  mintSentinel,
  plant,
  cleanup,
  sweep,
  run,
  _containsSentinel, // exported for the verifier agent and for run-hatch
};
