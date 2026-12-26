'use strict';

/**
 * graveyard — tombstone store for failed/orphaned runs.
 *
 * A VIEW over run-ledger truth. The ledger records what happened;
 * the graveyard records which runs DIED and whether they may be retried.
 *
 * Tombstone shape:
 *   { tombstoneId, runId, agentId, failureReason, retryCount,
 *     lastEvidence, admittedAt, admittedEpoch, poison }
 *
 * poison=true ⇒ auto-retry is forbidden (manual operator action only).
 *
 * Store: agent_work/graveyard/graveyard.jsonl (env-overridable via
 * PURPCLAW_RUNS_DIR — same override as run-ledger so they stay co-located).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PURP_DIR = process.env.PURP_DIR || path.resolve(__dirname, '..', '..');
const RUNS_DIR = process.env.PURPCLAW_RUNS_DIR
  || path.join(PURP_DIR, 'agent_work', 'runs');
const GRAVEYARD_DIR = path.resolve(RUNS_DIR, '..', 'graveyard');
const GRAVEYARD_FILE = path.join(GRAVEYARD_DIR, 'graveyard.jsonl');
const GRAVEYARD_BAK = `${GRAVEYARD_FILE}.bak`;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function ensure() {
  fs.mkdirSync(GRAVEYARD_DIR, { recursive: true });
}

function clip(value, max = 1000) {
  if (value == null) return '';
  const t = typeof value === 'string' ? value : JSON.stringify(value);
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function rotate() {
  try {
    const stat = fs.statSync(GRAVEYARD_FILE);
    if (stat.size <= MAX_FILE_BYTES) return;
    fs.copyFileSync(GRAVEYARD_FILE, GRAVEYARD_BAK);
    const lines = fs.readFileSync(GRAVEYARD_FILE, 'utf8').split(/\r?\n/).filter(Boolean).slice(-20000);
    const tmp = `${GRAVEYARD_FILE}.tmp`;
    fs.writeFileSync(tmp, `${lines.join('\n')}\n`, 'utf8');
    fs.renameSync(tmp, GRAVEYARD_FILE);
  } catch {}
}

function readAll() {
  const out = [];
  for (const file of [GRAVEYARD_BAK, GRAVEYARD_FILE]) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try { out.push(JSON.parse(line)); } catch {}
      }
    } catch {}
  }
  return out;
}

/**
 * Admit a run to the graveyard. Idempotent on runId: if a tombstone
 * already exists for runId, updates retryCount/lastEvidence instead of
 * creating a duplicate. Returns the tombstone.
 */
function admit(runId, reason, evidence = {}) {
  if (!runId) return null;
  const existing = readAll().find(t => t.runId === runId);
  if (existing) {
    existing.retryCount = (existing.retryCount || 0) + 1;
    existing.lastEvidence = clip(evidence, 2000);
    existing.lastAdmittedAt = new Date().toISOString();
    // Re-write: tombstones are append-only in file, but we record an
    // updated tombstone line. The readAll() dedup keeps the LAST entry
    // per runId (because we push in order and find() returns first — so
    // we instead append an updated line and dedup on read below).
    const updated = { ...existing };
    ensure();
    try {
      fs.appendFileSync(GRAVEYARD_FILE, `${JSON.stringify(updated)}\n`, 'utf8');
      rotate();
    } catch (e) {
      console.error(`[graveyard] admit-update failed: ${e.message}`);
    }
    return updated;
  }

  const tombstone = {
    tombstoneId: `tomb_${crypto.randomBytes(4).toString('hex')}`,
    runId,
    agentId: evidence.agentId || null,
    failureReason: clip(reason, 600),
    retryCount: 0,
    lastEvidence: clip(evidence, 2000),
    admittedAt: new Date().toISOString(),
    admittedEpoch: Date.now(),
    poison: false,
  };
  ensure();
  try {
    fs.appendFileSync(GRAVEYARD_FILE, `${JSON.stringify(tombstone)}\n`, 'utf8');
    rotate();
  } catch (e) {
    console.error(`[graveyard] admit failed: ${e.message}`);
  }
  return tombstone;
}

/**
 * Dedup tombstones by runId, keeping the LAST (most recent) entry.
 */
function list(filter = {}) {
  const all = readAll();
  const byRun = new Map();
  for (const t of all) {
    byRun.set(t.runId, t); // last wins
  }
  let out = Array.from(byRun.values());
  if (filter.agentId) out = out.filter(t => t.agentId === filter.agentId);
  if (typeof filter.since === 'number') out = out.filter(t => (t.admittedEpoch || 0) >= filter.since);
  if (filter.poison === true) out = out.filter(t => t.poison);
  out.sort((a, b) => (b.admittedEpoch || 0) - (a.admittedEpoch || 0));
  return out;
}

/** Mark a run's tombstone as poisoned (auto-retry forbidden). */
function markPoison(runId, reason = '') {
  const existing = readAll().find(t => t.runId === runId);
  if (!existing) return null;
  const updated = { ...existing, poison: true, poisonReason: clip(reason, 300), poisonedAt: new Date().toISOString() };
  ensure();
  try {
    fs.appendFileSync(GRAVEYARD_FILE, `${JSON.stringify(updated)}\n`, 'utf8');
    rotate();
  } catch (e) {
    console.error(`[graveyard] markPoison failed: ${e.message}`);
  }
  return updated;
}

/** Clear poison (manual operator forgive). */
function clearPoison(runId) {
  const existing = readAll().find(t => t.runId === runId);
  if (!existing) return null;
  const updated = { ...existing, poison: false, poisonReason: null, forgivenAt: new Date().toISOString() };
  ensure();
  try {
    fs.appendFileSync(GRAVEYARD_FILE, `${JSON.stringify(updated)}\n`, 'utf8');
    rotate();
  } catch (e) {
    console.error(`[graveyard] clearPoison failed: ${e.message}`);
  }
  return updated;
}

function getTombstone(runId) {
  const all = readAll();
  let last = null;
  for (const t of all) {
    if (t.runId === runId) last = t;
  }
  return last;
}

module.exports = {
  GRAVEYARD_FILE,
  GRAVEYARD_DIR,
  admit,
  list,
  markPoison,
  clearPoison,
  getTombstone,
  _readAll: readAll,
};
