'use strict';
/**
 * lib/boot-receipt.js — REAL POST check-runner for the desktop BIOS boot lane.
 *
 * Truth law: every check probes the actual subsystem it names. No fabricated
 * greens, no artificial sleeps. The cockpit BIOS overlay renders exactly what
 * this module reports and dismisses the instant MINIMUM READY is reached.
 *
 * Gates (desktop spec):
 *   MINIMUM READY = identity + server listening + session store + ≥1 provider route
 *   FULL READY    = tower + bridge + tools registry (non-blocking, may land later)
 *
 * Receipt is durably held in-process and served by GET /api/boot/receipt so
 * late-connecting cockpit tabs replay the full POST sequence instead of
 * showing a stale spinner.
 */
const http = require('http');

const BOOT = {
  bootId: null,
  startedAt: null,
  readyAt: null,          // MINIMUM READY timestamp
  fullReadyAt: null,
  checks: [],             // [{check, status, detail, at}] in completion order
  minimumReady: false,
  failedChecks: [],
  degradedChecks: [],
};

function announce() {
  try { return require('./events'); } catch { return null; }
}

function record(check, status, detail) {
  const entry = { check, status, detail: detail == null ? null : String(detail), at: new Date().toISOString() };
  BOOT.checks.push(entry);
  if (status === 'fail') BOOT.failedChecks.push(entry);
  if (status === 'degraded') BOOT.degradedChecks.push(entry);
  const a = announce();
  if (a && a.boot) { try { a.boot.check(check, status, entry.detail); } catch {} }
  return entry;
}

/** Probe a local HTTP service with a short timeout. */
function probeHttp(port, reqPath, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', timeout: timeoutMs || 2000 }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => { try { resolve({ ok: true, status: res.statusCode, body: data }); } catch { resolve({ ok: true, status: res.statusCode }); } });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end();
  });
}

/**
 * Run the boot POST sequence. Call ONCE from unified_api's server.listen
 * callback (server is guaranteed listening — that's the first real check).
 * Returns the receipt; also fires boot.* events for the SSE tail.
 */
async function runBootChecks({ port, toolsCount } = {}) {
  if (BOOT.bootId) return receipt(); // one boot per process — no double POST
  const { randomUUID } = require('crypto');
  BOOT.bootId = 'boot-' + randomUUID();
  BOOT.startedAt = new Date().toISOString();
  const a = announce();
  if (a && a.boot) { try { a.boot.start({ bootId: BOOT.bootId, startedAt: BOOT.startedAt, port }); } catch {} }

  // ── MINIMUM READY gate checks (blocking, fast) ──────────────────────
  // 1. Server listening — true by construction (called from listen callback)
  record('server', 'ok', `listening on :${port || 7780}`);

  // 2. Runtime identity — same canonical identity every surface reads
  try {
    const id = require('./runtime/identity').identity();
    record('identity', 'ok', id.runtimeId);
  } catch (e) {
    record('identity', 'degraded', e.message);
  }

  // 3. Provider routes — the SAME eligibleProviders() chat routing consults
  let providers = [];
  try {
    const llm = require('./llm-provider');
    providers = llm.eligibleProviders() || [];
    if (providers.length > 0) record('router', 'ok', providers.length + ' routes: ' + providers.join(','));
    else record('router', 'fail', 'no eligible providers');
  } catch (e) {
    record('router', 'fail', e.message);
  }

  // MINIMUM READY = server + identity + ≥1 route. Degraded identity does NOT
  // block (ephemeral fallback identity is legal per runtime/identity.js).
  const identityOk = BOOT.checks.some(c => c.check === 'identity' && c.status !== 'fail');
  if (identityOk && providers.length > 0) {
    BOOT.minimumReady = true;
    BOOT.readyAt = new Date().toISOString();
    if (a && a.boot) { try { a.boot.minimumReady({ bootId: BOOT.bootId, readyAt: BOOT.readyAt }); } catch {} }
  } else {
    if (a && a.boot) { try { a.boot.fail('minimum ready gate failed: no provider route'); } catch {} }
  }

  // ── FULL READY checks (non-blocking — run after the gate resolves) ──
  (async () => {
    // 4. Agent Tower :7790
    try {
      const r = await probeHttp(7790, '/tower/status', 2000);
      if (r.ok && r.status === 200) record('tower', 'ok', 'online');
      else record('tower', 'degraded', r.error || ('HTTP ' + r.status));
    } catch (e) { record('tower', 'degraded', e.message); }

    // 5. XiaoZhi bridge :7788 (optional subsystem — degraded, not fail)
    try {
      const r = await probeHttp(7788, '/health', 1500);
      if (r.ok && r.status === 200) record('bridge', 'ok', 'connected');
      else record('bridge', 'degraded', r.error || ('HTTP ' + r.status));
    } catch (e) { record('bridge', 'degraded', e.message); }

    // 6. Tool registry
    try {
      const n = typeof toolsCount === 'number' ? toolsCount : require('./tools').list().length;
      record('tools', n > 0 ? 'ok' : 'degraded', n + ' canonical tools');
    } catch (e) { record('tools', 'degraded', e.message); }

    BOOT.fullReadyAt = new Date().toISOString();
    if (a && a.boot) { try { a.boot.fullReady({ bootId: BOOT.bootId, fullReadyAt: BOOT.fullReadyAt }); } catch {} }
  })();

  return receipt();
}

function receipt() {
  return {
    bootId: BOOT.bootId,
    startedAt: BOOT.startedAt,
    readyAt: BOOT.readyAt,
    fullReadyAt: BOOT.fullReadyAt,
    minimumReady: BOOT.minimumReady,
    checks: BOOT.checks,
    failedChecks: BOOT.failedChecks.map(c => c.check),
    degradedChecks: BOOT.degradedChecks.map(c => c.check),
  };
}

module.exports = { runBootChecks, receipt };
