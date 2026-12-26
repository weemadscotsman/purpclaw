'use strict';
/**
 * lib/capability-health.js — CANONICAL CAPABILITY HEALTH (liveness truth).
 *
 * Born from the 2026-08-28 mobile council podcast roast, ratified by Eddie:
 * "Available has never meant tested." Registration is not liveness.
 *
 * This module is the LIVENESS dimension ONLY. It composes with — never
 * duplicates — lib/capability-state.js, which owns the AUTHORITY dimension
 * (CALLABLE / ACCESS_DENIED / APPROVAL_REQUIRED / UNAVAILABLE):
 *
 *   capability-state.js  →  may I?      (authority/lease/exposure, per turn)
 *   capability-health.js →  does it work? (liveness over time, persisted)
 *
 * Health states (exactly one per capability):
 *   REGISTERED  in a registry/catalog, never verified — no health record
 *   CONFIGURED  deps/config present (module loads / endpoint configured)
 *   COLD        verified before, but the proof went stale (beyond TTL)
 *   WARM        verified recently (within TTL), last outcome success
 *   DEGRADED    failing intermittently (1..threshold-1 consecutive failures)
 *   DEAD        probe failed / threshold consecutive failures exceeded
 *
 * Truth law: no record ever upgrades to WARM without recorded evidence.
 * Unknown capability = REGISTERED (never fabricated as healthy).
 *
 * Persistence: <PURP_DIR>/.purpclaw/runtime/capability-health.json
 * (atomic tmp+rename write; deliberately NOT state.db — SQLite lock debt.)
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_TTL_MS = 15 * 60 * 1000;          // WARM window: 15 min
const DEAD_THRESHOLD = 3;                        // consecutive failures → DEAD

function ttlMs() {
  const v = parseInt(process.env.PURPCLAW_HEALTH_TTL_MS, 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TTL_MS;
}

function healthFile(purpDir) {
  return path.join(purpDir || process.cwd(), '.purpclaw', 'runtime', 'capability-health.json');
}

/** Read all health records. Missing/corrupt file = {} (fail to REGISTERED). */
function load(purpDir) {
  try {
    const raw = fs.readFileSync(healthFile(purpDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.records ? parsed.records : {};
  } catch (_) {
    return {};
  }
}

/** Atomic write. Write failure is swallowed — health is fail-open at rest,
 *  because a broken health file must not brick command dispatch. The
 *  dispatcher still fail-closes on a READ of DEAD. */
function persist(purpDir, records) {
  try {
    const file = healthFile(purpDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schema: 'purpclaw.capability-health/1', records }, null, 2));
    fs.renameSync(tmp, file);
  } catch (_) { /* swallowed by design — see docblock */ }
}

/** Recompute the health state from a record's evidence. No evidence → REGISTERED. */
function computeState(rec) {
  if (!rec || !rec.lastProbeAt) return 'REGISTERED';
  const fails = rec.consecutiveFailures || 0;
  if (fails >= DEAD_THRESHOLD) return 'DEAD';
  const lastOk = rec.lastProbeOk === true;
  if (!lastOk) return fails > 0 ? 'DEGRADED' : 'REGISTERED';
  const age = Date.now() - new Date(rec.lastVerifiedAt || rec.lastProbeAt).getTime();
  if (!(age >= 0) || age > ttlMs()) return 'COLD';
  return fails > 0 ? 'DEGRADED' : 'WARM';
}

/**
 * Health truth for one capability id (e.g. 'cli.agents', 'image.generate').
 * @returns {{id: string, registered: boolean, health: string,
 *            lastVerifiedAt: ?string, lastSuccessAt: ?string, lastFailureAt: ?string,
 *            consecutiveFailures: number, latencyMs: ?number, lastError: ?string,
 *            lastTraceId: ?string, dispatchEligible: boolean, reason: string}}
 */
function healthFor(capId, purpDir) {
  const rec = load(purpDir)[capId] || null;
  const health = computeState(rec);
  return {
    id: capId,
    registered: true,                       // caller reached us via a registry
    health,
    lastVerifiedAt: (rec && rec.lastVerifiedAt) || null,
    lastSuccessAt: (rec && rec.lastSuccessAt) || null,
    lastFailureAt: (rec && rec.lastFailureAt) || null,
    consecutiveFailures: (rec && rec.consecutiveFailures) || 0,
    latencyMs: (rec && rec.latencyMs != null) ? rec.latencyMs : null,
    lastError: (rec && rec.lastError) || null,
    lastTraceId: (rec && rec.lastTraceId) || null,
    dispatchEligible: health !== 'DEAD',
    reason: health === 'DEAD'
      ? 'DEAD: ' + DEAD_THRESHOLD + '+ consecutive probe/execution failures (force with --force)'
      : health === 'REGISTERED'
        ? 'never verified — registration is not liveness'
        : 'eligible',
  };
}

/**
 * Record a probe/execution outcome and persist it. Execution outcomes ARE
 * probes (the podcast's feedback loop: success refreshes health, failure
 * degrades it).
 * @param {string} capId
 * @param {{ok: boolean, latencyMs?: number, error?: string, traceId?: string, purpDir?: string}} outcome
 * @returns {object} the updated health truth (see healthFor shape)
 */
function recordOutcome(capId, { ok, latencyMs, error, traceId, purpDir }) {
  const records = load(purpDir);
  const prev = records[capId] || {};
  const now = new Date().toISOString();
  const fails = ok ? 0 : (prev.consecutiveFailures || 0) + 1;
  const rec = {
    lastProbeAt: now,
    lastProbeOk: ok === true,
    lastVerifiedAt: now,
    lastSuccessAt: ok ? now : (prev.lastSuccessAt || null),
    lastFailureAt: ok ? (prev.lastFailureAt || null) : now,
    consecutiveFailures: fails,
    latencyMs: latencyMs != null ? latencyMs : (prev.latencyMs != null ? prev.latencyMs : null),
    lastError: ok ? null : String(error || 'unknown error').split('\n')[0],
    lastTraceId: traceId || (prev.lastTraceId || null),
  };
  records[capId] = rec;
  persist(purpDir, records);
  return healthFor(capId, purpDir);
}

/** All records as health truths (for `purp capability health`). */
function snapshot(purpDir) {
  const records = load(purpDir);
  return Object.keys(records).sort().map(id => healthFor(id, purpDir));
}

module.exports = {
  DEAD_THRESHOLD,
  computeState,
  healthFor,
  recordOutcome,
  snapshot,
  healthFile,
};
