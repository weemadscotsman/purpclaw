'use strict';
/**
 * lib/credential-pool.js — Tier 2 priority #1.
 *
 * Hermes agent/credential_pool.py = 2,554 lines. This is the PURPCLAW port.
 * Goal: multi-key rotation per provider so a single 401/429 doesn't kill
 * an entire workflow, and a key on cooldown gets rotated out until it cools.
 *
 * Eddie audit ask 2026-07-17. This file replaces the single-key env resolver
 * in lib/llm-provider.js with a pooled resolver.
 *
 * ENV SCHEMAS (in priority order — first match wins per slot):
 *   1. PURPCLAW_POOL_<PROVIDER>          — comma-separated keys, OR
 *   2. <PROVIDER>_API_KEY, <PROVIDER>_API_KEY_1, _2, ...  — per-slot vars
 *   3. <PROVIDER>_API_KEY              — single-key legacy fallback
 *   4. PROVIDER_ENV_ALIASES[provider].apiKey[0..N]  — generic aliases
 *
 * STATE PERSISTENCE:
 *   ~/.purpclaw/pool-state.json
 *   Per-key cooldown timestamps. Survives restarts so a key that 429'd at
 *   4pm stays cool until 4pm + cooldown_seconds (default 60s).
 *
 * ROTATION POLICY:
 *   - Round-robin by default
 *   - On HTTP 401: mark key as `exhausted=true, exhausted_until=now+24h`
 *     (401 = key revoked/bad, don't retry)
 *   - On HTTP 429: mark key as `cooldown_until=now+cooldown_seconds`
 *     (429 = rate limited, retry later)
 *   - On HTTP 5xx: bump a small `errors` counter; if errors >= 3 in window,
 *     mark cooldown. Network blips shouldn't blacklist a key.
 *   - On success: clear `errors` counter for that key
 *
 * USAGE:
 *   const POOL = require('./credential-pool');
 *   const keys = POOL.listKeys('minimax');
 *   const next = POOL.acquire('minimax'); // returns { key, idx, total }
 *   POOL.markFailure('minimax', idx, 429);
 *   POOL.markSuccess('minimax', idx);
 *
 * The integration with llm-provider.js uses acquire() on each call, then
 * markSuccess/markFailure based on the response. See lib/llm-provider.js
 * patch (wired after this module lands).
 */

const fs = require('fs');
const path = require('path');

const STATE_DIR = (() => {
  const env = process.env.PURPCLAW_STATE_DIR;
  if (env) return env;
  // Match llm-provider.js resolution: ~/.purpclaw or project .purpclaw
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return home ? path.join(home, '.purpclaw') : path.join(process.cwd(), '.purpclaw');
})();

const VERSION = '1.1.0'; // bumped: NVIDIA desktop auto-load (Eddie 2026-07-18)
const STATE_FILE = path.join(STATE_DIR, 'pool-state.json');

const COOLDOWN_SECONDS = parseInt(process.env.PURPCLAW_POOL_COOLDOWN || '60', 10);
const HARD_COOLDOWN_SECONDS = parseInt(process.env.PURPCLAW_POOL_HARD_COOLDOWN || '86400', 10); // 24h on 401
const ERROR_WINDOW_SECONDS = 300; // 5 min
const ERROR_THRESHOLD = 3;

// In-memory cache; flushed to disk on state change.
let _state = null;
let _stateDirty = false;
let _flushTimer = null;

function defaultState() {
  return {
    providers: {},  // { minimax: { keys: [{key, alias, exhausted, exhaustedUntil, cooldownUntil, errors: [], lastError}] } }
    lastFlush: null,
  };
}

function loadState() {
  if (_state) return _state;
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    _state = JSON.parse(raw);
    if (!_state.providers) _state.providers = {};
  } catch {
    _state = defaultState();
  }
  return _state;
}

function saveStateNow() {
  if (!_stateDirty) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    _state.lastFlush = new Date().toISOString();
    fs.writeFileSync(STATE_FILE, JSON.stringify(_state, null, 2), 'utf-8');
    _stateDirty = false;
  } catch (e) {
    // State persistence is best-effort. We don't throw — a failed flush just
    // means we lose cooldown history across restart, which is degraded mode.
    console.error('[credential-pool] failed to flush state:', e.message);
  }
}

function scheduleFlush() {
  _stateDirty = true;
  if (_flushTimer) return;
  _flushTimer = setTimeout(() => {
    _flushTimer = null;
    saveStateNow();
  }, 1000);
}

/**
 * Read all keys for a provider from env vars in priority order.
 * Returns array of { key, alias, source } — never returns the literal alias
 * name to callers; the alias is metadata for logging.
 *
 * Eddie's NVIDIA keys live at C:\Users\Operator\Desktop\nividianim.txt (one
 * key per line). If the env vars aren't set, fall back to that file so the
 * pool just works without any .env editing.
 */
const NVIDIA_DESKTOP_KEYS = (() => {
  try {
    const fs = require('fs');
    const txt = fs.readFileSync('C:/Users/Operator/Desktop/nividianim.txt', 'utf-8');
    return txt.split('\n').map(l => l.trim()).filter(l => l.startsWith('nvapi-'));
  } catch { return []; }
})();

function readKeysFromEnv(providerName) {
  const upper = providerName.toUpperCase();
  const found = [];

  // 1. PURPCLAW_POOL_<PROVIDER> — comma-separated
  const poolEnv = process.env[`PURPCLAW_POOL_${upper}`];
  if (poolEnv) {
    for (const k of poolEnv.split(',').map(s => s.trim()).filter(Boolean)) {
      found.push({ key: k, alias: `PURPCLAW_POOL_${upper}`, source: 'pool' });
    }
  }

  // 2. <PROV>_API_KEY, _API_KEY_1, _API_KEY_2, ... up to _API_KEY_9
  for (let i = 0; i < 10; i++) {
    const suffix = i === 0 ? '' : `_${i}`;
    const v = process.env[`${upper}_API_KEY${suffix}`];
    if (v) found.push({ key: v, alias: `${upper}_API_KEY${suffix}`, source: 'env' });
  }

  // 3. NVIDIA: always also load from Eddie's desktop file (10 nvapi- keys, one
  // per line). Desktop keys are deduplicated against env keys below, so a key
  // already set via NVIDIA_API_KEY won't appear twice. If no env keys are set,
  // the desktop file is the entire pool.
  if (providerName === 'nvidia' && NVIDIA_DESKTOP_KEYS.length) {
    for (const k of NVIDIA_DESKTOP_KEYS) {
      found.push({ key: k, alias: 'desktop:nividianim.txt', source: 'desktop' });
    }
  }

  // 4. PROVIDER_ENV_ALIASES (from llm-provider.js)
  let aliases = [];
  try {
    const llm = require('./llm-provider');
    aliases = llm.PROVIDER_ENV_ALIASES?.[providerName]?.apiKey || [];
  } catch { /* llm-provider not loadable — that's fine */ }
  for (const aliasName of aliases) {
    const v = process.env[aliasName];
    if (v) found.push({ key: v, alias: aliasName, source: 'llm-alias' });
  }

  // Deduplicate by key value (same key via different env vars = 1 slot)
  const seen = new Set();
  const out = [];
  for (const k of found) {
    if (seen.has(k.key)) continue;
    seen.add(k.key);
    out.push(k);
  }
  return out;
}

function isKeyUsable(providerName, idx, now = Date.now()) {
  const entry = loadState().providers[providerName]?.keys?.[idx];
  if (!entry) return true; // unknown key — let it try
  if (entry.exhausted) return false; // hard blacklist (401)
  if (entry.cooldownUntil && entry.cooldownUntil > now) return false;
  return true;
}

/**
 * Acquire the next usable key for a provider. Round-robin across healthy keys.
 * Returns { key, alias, source, idx, total } or null if no usable keys.
 */
function acquire(providerName) {
  const keys = readKeysFromEnv(providerName);
  if (keys.length === 0) return null;
  const total = keys.length;

  // Ensure state has slots for each discovered key (by key value).
  const state = loadState();
  if (!state.providers[providerName]) state.providers[providerName] = { keys: [], cursor: 0 };
  const pstate = state.providers[providerName];
  // Pad state.keys to match env keys count, aligning by key value when possible.
  for (const k of keys) {
    if (!pstate.keys.find(s => s.key === k.key)) {
      pstate.keys.push({
        key: k.key, alias: k.alias, source: k.source,
        exhausted: false, exhaustedUntil: 0,
        cooldownUntil: 0,
        errors: [], lastError: null, lastSuccess: null,
      });
    }
  }
  scheduleFlush();

  // Round-robin from cursor
  const now = Date.now();
  for (let attempt = 0; attempt < total; attempt++) {
    const idx = (pstate.cursor + attempt) % total;
    if (isKeyUsable(providerName, idx, now)) {
      pstate.cursor = (idx + 1) % total;
      return { ...keys[idx], idx, total };
    }
  }
  // No usable key right now. Return least-recently-cooled so callers at
  // least get *something* and can hit the rate limit with a useful error.
  let bestIdx = 0, bestScore = -Infinity;
  for (let i = 0; i < total; i++) {
    const entry = pstate.keys[i];
    const score = (entry.cooldownUntil || 0) - (entry.exhausted ? HARD_COOLDOWN_SECONDS * 1000 : 0);
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  }
  pstate.cursor = (bestIdx + 1) % total;
  return { ...keys[bestIdx], idx: bestIdx, total };
}

function markSuccess(providerName, idx) {
  const entry = loadState().providers[providerName]?.keys?.[idx];
  if (!entry) return;
  entry.errors = [];
  entry.lastSuccess = Date.now();
  // Keep lastError as audit trail of the most recent failure (do not clear).
  // To reset fully use POOL.reset(provider).
  scheduleFlush();
}

function markFailure(providerName, idx, httpStatus, errorMsg = '') {
  const state = loadState();
  if (!state.providers[providerName]?.keys?.[idx]) return;
  const entry = state.providers[providerName].keys[idx];
  const now = Date.now();

  // Clear error history outside the window
  entry.errors = (entry.errors || []).filter(e => now - e.at < ERROR_WINDOW_SECONDS * 1000);
  entry.errors.push({ at: now, status: httpStatus, msg: errorMsg.substring(0, 200) });
  entry.lastError = { at: now, status: httpStatus, msg: errorMsg.substring(0, 200) };

  if (httpStatus === 401 || httpStatus === 403) {
    // Auth failure — hard blacklist for HARD_COOLDOWN_SECONDS.
    entry.exhausted = true;
    entry.exhaustedUntil = now + HARD_COOLDOWN_SECONDS * 1000;
  } else if (httpStatus === 429) {
    entry.cooldownUntil = now + COOLDOWN_SECONDS * 1000;
  } else if (httpStatus >= 500) {
    // Server error — count it; if too many in window, cool down briefly.
    if (entry.errors.length >= ERROR_THRESHOLD) {
      entry.cooldownUntil = now + COOLDOWN_SECONDS * 1000;
      entry.errors = []; // reset window after cool down
    }
  } else if (httpStatus === 408 || httpStatus === 0) {
    // Network/timeout — same as 5xx.
    if (entry.errors.length >= ERROR_THRESHOLD) {
      entry.cooldownUntil = now + COOLDOWN_SECONDS * 1000;
      entry.errors = [];
    }
  }
  scheduleFlush();
}

function listKeys(providerName) {
  const keys = readKeysFromEnv(providerName);
  const state = loadState();
  const pstate = state.providers[providerName];
  return keys.map((k, idx) => {
    const entry = pstate?.keys?.[idx];
    return {
      idx, alias: k.alias, source: k.source,
      // Mask the key — never log full secrets.
      masked: k.key.length <= 8 ? '****' : k.key.substring(0, 4) + '…' + k.key.slice(-4),
      exhausted: !!entry?.exhausted,
      exhaustedUntil: entry?.exhaustedUntil || 0,
      cooldownUntil: entry?.cooldownUntil || 0,
      usable: isKeyUsable(providerName, idx),
      lastError: entry?.lastError || null,
      lastSuccess: entry?.lastSuccess || null,
    };
  });
}

function reset(providerName, idx = null) {
  const state = loadState();
  const pstate = state.providers[providerName];
  if (!pstate) return;
  if (idx === null) {
    for (const e of pstate.keys) {
      e.exhausted = false; e.exhaustedUntil = 0; e.cooldownUntil = 0; e.errors = [];
    }
    pstate.cursor = 0;  // reset rotation to start of pool
  } else if (pstate.keys[idx]) {
    const e = pstate.keys[idx];
    e.exhausted = false; e.exhaustedUntil = 0; e.cooldownUntil = 0; e.errors = [];
  }
  scheduleFlush();
}

function summary(providerName = null) {
  const state = loadState();
  if (providerName) {
    const p = state.providers[providerName];
    if (!p) return { provider: providerName, keys: [], total: 0 };
    return { provider: providerName, total: p.keys.length, keys: listKeys(providerName) };
  }
  const out = {};
  for (const [name, p] of Object.entries(state.providers)) {
    const total = p.keys.length;
    const usable = listKeys(name).filter(k => k.usable).length;
    out[name] = { total, usable, exhausted: total - usable };
  }
  return out;
}

// CLI entry point
if (require.main === module) {
  const cmd = process.argv[2];
  const provider = process.argv[3];
  if (!cmd) {
    console.log('credential-pool CLI:');
    console.log('  list [provider]            show all keys + status');
    console.log('  summary                   one-line per provider');
    console.log('  reset <provider> [idx]    clear exhausted/cooldown');
    console.log('');
    console.log('env: PURPCLAW_POOL_<PROV>=k1,k2,k3  or  <PROV>_API_KEY[_N]');
    process.exit(0);
  }
  if (cmd === 'list') {
    if (provider) {
      console.log(JSON.stringify(listKeys(provider), null, 2));
    } else {
      for (const name of Object.keys(loadState().providers)) {
        console.log(`\n${name}:`);
        for (const k of listKeys(name)) console.log(' ', JSON.stringify(k));
      }
    }
  } else if (cmd === 'summary') {
    console.log(JSON.stringify(summary(provider), null, 2));
  } else if (cmd === 'reset') {
    reset(provider, process.argv[4] ? parseInt(process.argv[4], 10) : null);
    saveStateNow();
    console.log('reset', provider || 'all');
  }
  saveStateNow();
  process.exit(0);
}

module.exports = {
  acquire,
  markSuccess,
  markFailure,
  listKeys,
  reset,
  summary,
  readKeysFromEnv,
  isKeyUsable,
  VERSION,
  // Test-only / debug
  _loadState: loadState,
  _saveState: saveStateNow,
  STATE_FILE,
};
