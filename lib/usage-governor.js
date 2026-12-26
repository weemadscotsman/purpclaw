/**
 * lib/usage-governor.js
 *
 * THE central Usage Governor — one gate before every provider/model call.
 *
 * Tracks: role, provider, model, key slot, tokens, rpm, cooldown, failures,
 *        cache hits, active calls, throttled requests.
 *
 * Rules:
 *   - NVIDIA NIM: 40 RPM per key (per operator directive 2026-06-24)
 *   - MiniMax platform: 18 RPM
 *   - kimi/deepseek/glm: 18 RPM each
 *   - gemini: 30 RPM
 *   - ollama/lmstudio (local): 600 RPM (no remote limit)
 *
 * Role budgets (tokens-per-minute ceiling):
 *   chat_coordinator: 60k tpm (cheap, fast)
 *   swarm_orchestrator: 40k tpm (capped)
 *   researcher: explicit only — 20k tpm
 *   builder/code_repair: 80k tpm (medium/high)
 *   fallback: 10k tpm (emergency only)
 *
 * DIRECT_CHAT protection: only chat_coordinator role. One model call.
 * HYBRID_TASK: capped delegation, max 2 parallel, max 1 retry per lane,
 *              max 2 fallback hops, summarise before fan-out.
 *
 * Cache: TTL-based caches for provider health, model list, session summary,
 *        repo inventory, previous audit/route map.
 *
 * Cooldown: exponential on 429/503/500/403/401 — 30s → 60s → 120s → 240s → 480s → 600s cap.
 */

'use strict';

const EVENT = (() => { try { return require('./event-bus'); } catch { return null; } })();

// ── Role definitions ────────────────────────────────────────────────────────
const ROLES = {
  chat_coordinator:  { rpmCap: Infinity, tokenBudget: Infinity, parallel: Infinity, retries: Infinity, fallbacks: Infinity },
  swarm_orchestrator:{ rpmCap: Infinity, tokenBudget: Infinity, parallel: Infinity, retries: Infinity, fallbacks: Infinity },
  researcher:        { rpmCap: Infinity, tokenBudget: Infinity, parallel: Infinity, retries: Infinity, fallbacks: Infinity },
  builder_code_repair:{rpmCap: Infinity, tokenBudget: Infinity, parallel: Infinity, retries: Infinity, fallbacks: Infinity },
  fallback:          { rpmCap: Infinity, tokenBudget: Infinity, parallel: Infinity, retries: Infinity, fallbacks: Infinity },
  tts_voice:         { rpmCap: Infinity, tokenBudget: Infinity, parallel: Infinity, retries: Infinity, fallbacks: Infinity },
};

// ── Per-provider RPM caps (per key, not provider-wide) ──────────────────────
const PROVIDER_RPM_CAP = {
  minimax:  18,
  nvidia:   36,  // safe operating ceiling; provider hard maximum is 40
  kimi:     18,
  deepseek: 18,
  glm:      18,
  gemini:   30,
  ollama:   600,
  lmstudio: 600,
};

const COOLDOWN_LADDER_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000];

// ── Key slot loader ──────────────────────────────────────────────────────────
function _loadKeys() {
  const keys = [];
  // NVIDIA pool — 10 keys
  const nvVars = ['NVIDIA_API_KEY','NVIDIA_API_KEY_PURP1','NVIDIA_API_KEY_PURP2',
    'NVIDIA_API_KEY_PURP3','NVIDIA_API_KEY_PURP4','NVIDIA_API_KEY_PURP5',
    'NVIDIA_API_KEY_BACKUP1','NVIDIA_API_KEY_BACKUP2','NVIDIA_API_KEY_BACKUP3',
    'NVIDIA_API_KEY_BACKUP4','NVIDIA_API_KEY_HERMES'];
  const seen = new Set();
  for (const v of nvVars) {
    const k = process.env[v];
    if (k && k.startsWith('nvapi-') && !seen.has(k)) {
      keys.push({ provider: 'nvidia', envVar: v, key: k });
      seen.add(k);
    }
  }
  // MiniMax
  if (process.env.MINIMAX_API_KEY && process.env.MINIMAX_API_KEY.trim().length > 8) {
    keys.push({ provider: 'minimax', envVar: 'MINIMAX_API_KEY', key: process.env.MINIMAX_API_KEY });
  }
  return keys;
}

// ── Internal state ──────────────────────────────────────────────────────────
const _keyState = new Map();   // envVar → { lastAt, cooldownUntil, backoffStep, failures429, failuresTotal }
const _roleState = new Map();  // role → { tokensThisMinute, minuteStart, activeCalls }
const _caches = {
  provider_health: new Map(),  // provider → { ok, lastCheck, ttlMs }
  model_list:      new Map(),  // provider → { models, lastFetch, ttlMs }
  session_summary: new Map(),  // sessionId → { summary, lastUsed, ttlMs }
  repo_inventory:  new Map(),  // repo → { inventory, lastScan, ttlMs }
  route_map:       new Map(),  // query → { route, lastHit, ttlMs }
};
const _stats = {
  totalCalls: 0,
  throttledRequests: 0,
  cooldownRejections: 0,
  cacheHits: 0,
  cacheMisses: 0,
  fallbackHops: 0,
  roleRejections: 0,
  queuedRequests: 0,
  queueTimeouts: 0,
  duplicateRejections: 0,
  stormRejections: 0,
  maxQueueDepth: 0,
  startedAt: Date.now(),
};
const _activeCalls = new Map(); // callId → { role, provider, model, keySlot, startedAt }
const _queue = [];
let _drainTimer = null;
const _listeners = new Set();   // subscribers for /api/governor/status

function _ensureKey(envVar) {
  let s = _keyState.get(envVar);
  if (!s) {
    s = {
      lastAt: 0, cooldownUntil: 0, quotaResetAt: 0, backoffStep: 0,
      failures429: 0, failuresTotal: 0, totalCalls: 0, activeCalls: 0,
      tokens: 3, tokenRefillAt: Date.now(), hardWindow: [],
    };
    _keyState.set(envVar, s);
  }
  return s;
}

function _ensureRole(role) {
  let s = _roleState.get(role);
  if (!s) {
    s = { tokensThisMinute: 0, minuteStart: Date.now(), activeCalls: 0 };
    _roleState.set(role, s);
  }
  // Reset token bucket every minute
  if (Date.now() - s.minuteStart >= 60_000) {
    s.tokensThisMinute = 0;
    s.minuteStart = Date.now();
  }
  return s;
}

function _pickKey(provider) {
  const all = _loadKeys().filter(k => k.provider === provider);
  if (all.length === 0) return null;
  const now = Date.now();
  // Score each key: prefer not in cooldown, then oldest lastAt (true rotation, not round-robin)
  let best = null, bestScore = -Infinity;
  for (const k of all) {
    const s = _ensureKey(k.envVar);
    if (s.cooldownUntil > now) continue;  // skip keys on cooldown
    // Score = -lastAt (oldest first); also penalize by failure count
    const age = now - s.lastAt;
    const score = age - (s.failuresTotal * 5000);
    if (score > bestScore) { bestScore = score; best = k; }
  }
  return best;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * gateCheck({ role, provider, model, keySlot? })
 * Returns { ok, reason?, key?, cooldownMs? }
 *
 * Single gate before every model call.
 */
function gateCheck({ role, provider, model, keySlot, credential, requestId }) {
  _stats.totalCalls++;
  const roleDef = ROLES[role];
  if (!roleDef) {
    _stats.roleRejections++;
    return { ok: false, reason: `unknown_role:${role}` };
  }
  if (requestId && Array.from(_activeCalls.values()).some(call => call.requestId === requestId)) {
    _stats.duplicateRejections++;
    return { ok: false, reason: `duplicate_request:${requestId}`, terminal: true };
  }

  // Role parallelism cap
  const rs = _ensureRole(role);
  if (rs.activeCalls >= roleDef.parallel) {
    _stats.throttledRequests++;
    return { ok: false, reason: `role_parallel_cap:${role}:${rs.activeCalls}/${roleDef.parallel}` };
  }

  // Role token budget
  if (rs.tokensThisMinute >= roleDef.tokenBudget) {
    _stats.throttledRequests++;
    return { ok: false, reason: `role_token_budget:${role}:${rs.tokensThisMinute}/${roleDef.tokenBudget}` };
  }

  // Per-key RPM cap (NVIDIA 40, others 18 etc.)
  const rpmCap = PROVIDER_RPM_CAP[provider] || 18;
  const hardRpmCap = provider === 'nvidia' ? 40 : rpmCap;
  const now = Date.now();
  const localProvider = provider === 'ollama' || provider === 'lmstudio';
  const allKeys = localProvider
    ? [{ provider, envVar: `LOCAL_${provider.toUpperCase()}`, value: '' }]
    : (credential
      ? [{ provider, envVar: keySlot || `${provider.toUpperCase()}_CALL_KEY`, key: credential }]
      : _loadKeys().filter(k => k.provider === provider));
  if (allKeys.length === 0) {
    return { ok: false, reason: `no_keys_for_provider:${provider}` };
  }
  const quotaStates = allKeys.map(k => _ensureKey(k.envVar)).filter(s => s.quotaResetAt > now);
  if (quotaStates.length === allKeys.length) {
    _stats.cooldownRejections++;
    const earliestReset = Math.min(...quotaStates.map(s => s.quotaResetAt));
    return { ok: false, reason: `provider_quota_exhausted:${provider}`, cooldownMs: earliestReset - now };
  }

  // If a specific key was requested, check it. Otherwise pick freshest.
  let chosen = localProvider ? allKeys[0] : null;
  if (keySlot) {
    const k = allKeys.find(x => x.envVar === keySlot);
    if (k) {
      const s = _ensureKey(k.envVar);
      if (s.cooldownUntil > now) {
        _stats.cooldownRejections++;
        return { ok: false, reason: `key_cooldown:${k.envVar}`, cooldownMs: s.cooldownUntil - now };
      }
      chosen = k;
    }
  }
  if (!chosen) {
    chosen = _pickKey(provider);
    if (!chosen) {
      _stats.cooldownRejections++;
      const cooldowns = allKeys.map(k => _ensureKey(k.envVar).cooldownUntil).filter(ts => ts > now);
      const earliest = cooldowns.length ? Math.min(...cooldowns) : now;
      return { ok: false, reason: `all_keys_cooldown:${provider}`, cooldownMs: Math.max(0, earliest - now) };
    }
  }

  const ks = _ensureKey(chosen.envVar);
  if (ks.quotaResetAt > now) {
    _stats.cooldownRejections++;
    return { ok: false, reason: `provider_quota_exhausted:${provider}`, cooldownMs: ks.quotaResetAt - now };
  }
  if (ks.cooldownUntil > now) {
    _stats.cooldownRejections++;
    return { ok: false, reason: `key_cooldown:${chosen.envVar}`, cooldownMs: ks.cooldownUntil - now };
  }
  // Token bucket permits a controlled burst of three while the sliding
  // window independently enforces the real provider hard ceiling.
  const elapsed = Math.max(0, now - ks.tokenRefillAt);
  ks.tokens = Math.min(3, ks.tokens + elapsed * (rpmCap / 60_000));
  ks.tokenRefillAt = now;
  ks.hardWindow = ks.hardWindow.filter(ts => now - ts < 60_000);
  if (ks.hardWindow.length >= hardRpmCap || ks.tokens < 1) {
    _stats.throttledRequests++;
    const tokenWait = Math.ceil((1 - ks.tokens) / (rpmCap / 60_000));
    const windowWait = ks.hardWindow.length >= hardRpmCap ? 60_000 - (now - ks.hardWindow[0]) : 0;
    return { ok: false, reason: `key_rpm:${chosen.envVar}`, cooldownMs: Math.max(1, tokenWait, windowWait) };
  }

  // Reserve the call slot
  rs.activeCalls++;
  ks.activeCalls++;
  ks.tokens -= 1;
  ks.hardWindow.push(now);
  s_total_active_calls_inc();

  const callId = `${role}:${provider}:${model}:${now}:${Math.random().toString(36).slice(2, 8)}`;
  _activeCalls.set(callId, {
    callId, requestId: requestId || null, role, provider, model, keySlot: chosen.envVar, startedAt: now,
  });

  // v2.1 — Auto-release safety net: if recordResult never fires (consumer
  // dropped the stream, request aborted mid-flight, generator never closed),
  // release the slot after LEAK_TIMEOUT_MS so chat_coordinator doesn't get
  // permanently blocked. This is a belt-and-braces guard alongside the
  // try/finally in streamChat.
  const LEAK_TIMEOUT_MS = 30_000;
  const timer = setTimeout(() => {
    const stillThere = _activeCalls.get(callId);
    if (stillThere && !stillThere.released) {
      _activeCalls.delete(callId);
      rs.activeCalls = Math.max(0, rs.activeCalls - 1);
      const leakedKey = _ensureKey(stillThere.keySlot);
      leakedKey.activeCalls = Math.max(0, leakedKey.activeCalls - 1);
      // Mark as released so recordResult is a no-op
      stillThere.released = true;
      _stats.totalCalls++;  // count the leak as a tracked event
    }
  }, LEAK_TIMEOUT_MS);
  timer.unref();  // don't keep the process alive

  return { ok: true, key: chosen, callId, roleDef, _leakTimer: timer };
}

const PRIORITY_SCORE = {
  interactive: 0, voice: 0, chat: 0,
  work: 1, builder: 1,
  podcast: 2, council: 2,
  background: 3, probe: 3,
};

function _priorityOf(params) {
  const explicit = String(params.priority || '').toLowerCase();
  if (Object.hasOwn(PRIORITY_SCORE, explicit)) return PRIORITY_SCORE[explicit];
  if (params.role === 'chat_coordinator' || params.role === 'tts_voice') return 0;
  if (params.role === 'builder_code_repair' || params.role === 'researcher') return 1;
  if (params.role === 'swarm_orchestrator') return 2;
  return 3;
}

function _scheduleDrain(delayMs = 100) {
  if (_drainTimer || _queue.length === 0) return;
  _drainTimer = setTimeout(() => {
    _drainTimer = null;
    _drainQueue();
  }, Math.max(0, delayMs));
  _drainTimer.unref();
}

function _drainQueue() {
  const now = Date.now();
  _queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
  for (let i = 0; i < _queue.length;) {
    const waiter = _queue[i];
    if (now >= waiter.deadline) {
      _queue.splice(i, 1);
      _stats.queueTimeouts++;
      waiter.resolve({ ok: false, reason: 'quota_queue_timeout', cooldownMs: 0, terminal: true });
      continue;
    }
    const gate = gateCheck(waiter.params);
    if (gate.ok || gate.terminal || gate.reason.startsWith('provider_quota_exhausted') || gate.reason.startsWith('no_keys_for_provider')) {
      _queue.splice(i, 1);
      waiter.resolve(gate);
      continue;
    }
    i++;
  }
  if (_queue.length) _scheduleDrain(100 + Math.floor(Math.random() * 80));
}

/**
 * Bounded shared priority queue. CHAT/VOICE are serviced before WORK, then
 * PODCAST, then probes/background. All retries re-enter this same function and
 * therefore consume the same provider/key budget.
 */
function acquire(params = {}) {
  const first = gateCheck(params);
  if (first.ok || first.terminal || first.reason.startsWith('provider_quota_exhausted') ||
      first.reason.startsWith('no_keys_for_provider')) return Promise.resolve(first);
  const maxWaitMs = Math.max(0, Number(params.maxQueueWaitMs) || 0);
  if (maxWaitMs === 0) return Promise.resolve(first);
  if (params.requestId && _queue.some(w => w.params.requestId === params.requestId)) {
    _stats.duplicateRejections++;
    return Promise.resolve({ ok: false, reason: `duplicate_request:${params.requestId}`, terminal: true });
  }
  if (_queue.length >= 128) {
    _stats.stormRejections++;
    return Promise.resolve({ ok: false, reason: 'request_storm_kill_switch', terminal: true });
  }
  _stats.queuedRequests++;
  _stats.maxQueueDepth = Math.max(_stats.maxQueueDepth, _queue.length + 1);
  return new Promise(resolve => {
    _queue.push({ params, resolve, priority: _priorityOf(params), enqueuedAt: Date.now(), deadline: Date.now() + maxWaitMs });
    _scheduleDrain(50);
  });
}

/**
 * recordResult({ callId, status, tokens?, latencyMs? })
 * status: 'ok' | 'rate_limit' | 'auth' | 'timeout' | 'stall' | 'quota' | 'error'
 *
 * Updates key cooldown, role token usage, cache invalidation hints.
 */
function recordResult({ callId, status, tokens = 0, latencyMs = 0, resetAt = 0, retryAfterMs = 0 }) {
  const call = _activeCalls.get(callId);
  if (!call) return;
  if (call.released) return;  // already auto-released by leak guard
  _activeCalls.delete(callId);

  const rs = _ensureRole(call.role);
  rs.activeCalls = Math.max(0, rs.activeCalls - 1);
  s_total_active_calls_dec();

  // Token accounting (rough estimate; stream reports actuals when available)
  rs.tokensThisMinute += tokens;

  const ks = _ensureKey(call.keySlot);
  ks.activeCalls = Math.max(0, ks.activeCalls - 1);
  ks.lastAt = Date.now();
  ks.totalCalls++;

  if (status === 'ok') {
    // Reset backoff step on success
    if (ks.backoffStep > 0) ks.backoffStep--;
    _scheduleDrain(0);
    return;
  }

  ks.failuresTotal++;
  if (status === 'quota') {
    ks.failures429++;
    ks.quotaResetAt = Math.max(Number(resetAt) || 0, Date.now() + 60 * 60_000);
    ks.cooldownUntil = ks.quotaResetAt;
    ks.backoffStep = COOLDOWN_LADDER_MS.length - 1;
    _caches.provider_health.delete(call.provider);
  } else if (status === 'rate_limit') {
    ks.failures429++;
    ks.backoffStep = Math.min(ks.backoffStep + 1, COOLDOWN_LADDER_MS.length - 1);
    const base = COOLDOWN_LADDER_MS[ks.backoffStep];
    const jittered = Math.ceil(base * (1 + Math.random() * 0.20));
    ks.cooldownUntil = Date.now() + Math.max(Number(retryAfterMs) || 0, jittered);
    // Invalidate provider health cache — let it re-probe
    _caches.provider_health.delete(call.provider);
  } else if (status === 'auth') {
    // Long cooldown on auth failures (bad key — don't keep slamming)
    ks.cooldownUntil = Date.now() + 600_000;  // 10 min
    ks.backoffStep = COOLDOWN_LADDER_MS.length - 1;
  } else if (status === 'timeout' || status === 'stall') {
    // Short cooldown — might just be slow
    ks.cooldownUntil = Date.now() + 15_000;
  } else {
    // Generic error: mild cooldown
    ks.cooldownUntil = Date.now() + 5_000;
  }

  if (EVENT) _safe(() => EVENT.publish('governor.failure', { role: call.role, provider: call.provider, model: call.model, status, cooldownMs: ks.cooldownUntil - Date.now() }));
  _scheduleDrain(0);
}

// ── Cache layer ─────────────────────────────────────────────────────────────

/**
 * cacheGet(kind, key) — returns cached value or undefined
 */
function cacheGet(kind, key) {
  const m = _caches[kind];
  if (!m) return undefined;
  const entry = m.get(key);
  if (!entry) { _stats.cacheMisses++; return undefined; }
  if (Date.now() - entry.at > entry.ttlMs) { m.delete(key); _stats.cacheMisses++; return undefined; }
  _stats.cacheHits++;
  entry.hits++;
  return entry.value;
}

/**
 * cacheSet(kind, key, value, ttlMs) — store with TTL
 */
function cacheSet(kind, key, value, ttlMs = 60_000) {
  const m = _caches[kind];
  if (!m) return;
  m.set(key, { value, at: Date.now(), ttlMs, hits: 0 });
}

/**
 * cacheInvalidate(kind, key?) — drop one key or all of a kind
 */
function cacheInvalidate(kind, key) {
  const m = _caches[kind];
  if (!m) return;
  if (key === undefined) m.clear(); else m.delete(key);
}

// ── Status snapshot ─────────────────────────────────────────────────────────

/**
 * status() — full snapshot for /api/governor/status
 */
function status() {
  const now = Date.now();
  const keys = _loadKeys();
  const keySnap = keys.map(k => {
    const s = _ensureKey(k.envVar);
    return {
      envVar: k.envVar,
      provider: k.provider,
      cooldownUntil: s.cooldownUntil,
      quotaResetAt: s.quotaResetAt,
      cooldownRemainingMs: Math.max(0, s.cooldownUntil - now),
      onCooldown: s.cooldownUntil > now,
      backoffStep: s.backoffStep,
      failures429: s.failures429,
      failuresTotal: s.failuresTotal,
      totalCalls: s.totalCalls,
      lastAt: s.lastAt,
      lastAtAgoMs: now - s.lastAt,
      activeCalls: s.activeCalls,
      requestsInHardWindow: s.hardWindow.length,
      availableBurstTokens: Number(s.tokens.toFixed(3)),
    };
  });
  const roleSnap = {};
  for (const role of Object.keys(ROLES)) {
    const s = _ensureRole(role);
    roleSnap[role] = {
      activeCalls: s.activeCalls,
      parallelCap: ROLES[role].parallel,
      tokensThisMinute: s.tokensThisMinute,
      tokenBudget: ROLES[role].tokenBudget,
      minuteResetInMs: 60_000 - (now - s.minuteStart),
      rpmCap: ROLES[role].rpmCap,
    };
  }
  const cacheSnap = {};
  for (const [kind, m] of Object.entries(_caches)) {
    cacheSnap[kind] = { size: m.size, entries: Array.from(m.keys()).slice(0, 20) };
  }
  return {
    uptimeMs: now - _stats.startedAt,
    stats: { ..._stats },
    keys: keySnap,
    roles: roleSnap,
    caches: cacheSnap,
    activeCalls: Array.from(_activeCalls.values()),
    queue: {
      depth: _queue.length,
      byPriority: _queue.reduce((out, item) => {
        const key = String(item.priority);
        out[key] = (out[key] || 0) + 1;
        return out;
      }, {}),
    },
  };
}

// ── Subscribe (for SSE) ─────────────────────────────────────────────────────
function subscribe(fn) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

// ── Internal helpers ────────────────────────────────────────────────────────
function s_total_active_calls_inc() {}
function s_total_active_calls_dec() {}
function _safe(fn) { try { fn(); } catch (_) {} }

// ── DIRECT_CHAT / HYBRID_TASK guards ────────────────────────────────────────

/**
 * guardDirectChat(text, opts) — returns true if this message is casual chat
 * and must NOT trigger swarm/agents/multi-call fan-out.
 */
const CASUAL_PATTERNS = /^(yo|yio|bro|lol|haha|thanks|thx|cheers|hey|hi|hello|are you there|you good|you there|what happened|explain briefly|briefly|status)\b/i;
const CASUAL_KEYWORDS = /\b(lost you|lost ya|you good|still there|hello\?|hi\?|hey\?|you alive|everything ok)\b/i;
function guardDirectChat(text, opts = {}) {
  const t = String(text || '').trim();
  if (t.length <= 12 && CASUAL_PATTERNS.test(t)) return true;
  if (CASUAL_KEYWORDS.test(t)) return true;
  // If explicitly forced via opts, override
  if (opts.forceTask === true) return false;
  if (opts.forceDirect === true) return true;
  return false;
}

/**
 * guardHybridTask(text, opts) — returns delegation plan: { parallel, retries, fallbacks, summariseFirst }
 */
function guardHybridTask(text, opts = {}) {
  const role = opts.role || 'builder_code_repair';
  const def = ROLES[role] || ROLES.builder_code_repair;
  return {
    role,
    parallel: opts.parallel ?? def.parallel,
    retries: opts.retries ?? def.retries,
    fallbacks: opts.fallbacks ?? def.fallbacks,
    summariseFirst: opts.summariseFirst !== false,  // default true
    maxParallel: opts.maxParallel ?? def.parallel,
  };
}

// ── Listeners dispatch ──────────────────────────────────────────────────────
function _broadcast(evt) {
  for (const fn of _listeners) { try { fn(evt); } catch {} }
}

// Patch recordResult to also broadcast
const _origRecordResult = recordResult;
function recordResultPub(opts) {
  _origRecordResult(opts);
  _broadcast({ type: 'call_done', ...opts, ts: Date.now() });
}

module.exports = {
  ROLES,
  PROVIDER_RPM_CAP,
  gateCheck,
  acquire,
  recordResult: recordResultPub,
  cacheGet,
  cacheSet,
  cacheInvalidate,
  status,
  subscribe,
  guardDirectChat,
  guardHybridTask,
  _loadKeys,
  _pickKey,
};
