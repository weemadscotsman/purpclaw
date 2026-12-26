'use strict';

/**
 * lib/auto-dream.js
 * ═════════════════
 * Thin orchestrator adapter on top of lib/idle-engine.js.
 *
 * The idle engine (lib/idle-engine.js) does the heavy lifting — runs 6
 * phases (dataset export → gate pipeline → memory consolidation via
 * cognitive spine :7880 → diagnostics → training-readiness check → LoRA
 * training) on session end. This adapter:
 *
 *   1. Wraps the engine in a stable, testable surface
 *   2. Tracks each dream cycle's outcome in a per-session journal
 *   3. Exposes status/inspect/log commands the CLI can call
 *   4. Implements the "active-session guard" so the dream loop won't fire
 *      while Eddie is actively chatting (cron interaction discipline)
 *
 * It is the SOUL of the system (per Eddie) — the background brain that
 * makes the next session smarter than the last.
 *
 * Public surface:
 *   - getState()         : current dream engine state (active/idle/cycles)
 *   - markActive()       : user is typing/chatting, suppress dreams
 *   - markIdle(source)   : user stopped, schedule a dream cycle
 *   - runNow()           : force-fire a dream cycle (operator trigger)
 *   - lastCycle()        : result of most recent cycle (or null)
 *   - listCycles(limit)  : N most recent cycle summaries
 *   - classify()         : architect-vs-goblin A/G ratio snapshot
 *   - clear()            : clear in-memory cycle journal (testing)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const JOURNAL_FILE = path.join(ROOT, 'agent_work', 'auto_dream_journal.jsonl');
const ACTIVE_GUARD_MS = parseInt(process.env.PURPCLAW_DREAM_ACTIVE_GUARD_MS || '120000', 10); // 2 min default
const MAX_JOURNAL = parseInt(process.env.PURPCLAW_DREAM_JOURNAL_MAX || '200', 10);

let engine = null;
let journal = [];
let lastUserActivityAt = 0;

function loadEngine() {
  if (!engine) {
    try {
      engine = require('./idle-engine');
    } catch (e) {
      engine = { _loadError: e.message };
    }
  }
  return engine;
}

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch {} }

function readJournal() {
  try {
    if (!fs.existsSync(JOURNAL_FILE)) return [];
    const txt = fs.readFileSync(JOURNAL_FILE, 'utf8').trim();
    if (!txt) return [];
    return txt.split('\n').slice(-MAX_JOURNAL).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

function appendJournal(entry) {
  ensureDir(path.dirname(JOURNAL_FILE));
  journal.push(entry);
  if (journal.length > MAX_JOURNAL) journal = journal.slice(-MAX_JOURNAL);
  try {
    fs.appendFileSync(JOURNAL_FILE, JSON.stringify(entry) + '\n');
  } catch {}
}

function isUserActive() {
  if (!lastUserActivityAt) return false;
  return Date.now() - lastUserActivityAt < ACTIVE_GUARD_MS;
}

function markActive(source = 'user') {
  lastUserActivityAt = Date.now();
  const e = loadEngine();
  if (e && typeof e.markActive === 'function') e.markActive(source);
}

async function markIdle(source = 'session-end') {
  lastUserActivityAt = Date.now();
  const e = loadEngine();
  if (e && typeof e.markIdle === 'function') e.markIdle(source);
}

async function runNow(opts = {}) {
  if (isUserActive() && !opts.force) {
    return { ok: false, skipped: true, reason: 'user-active', guardMs: ACTIVE_GUARD_MS };
  }
  const e = loadEngine();
  if (!e || typeof e.runIdleCycle !== 'function') {
    return { ok: false, error: 'engine-unavailable', detail: e && e._loadError || 'idle-engine not loadable' };
  }
  const startedAt = Date.now();
  let result = null;
  let err = null;
  try {
    result = await e.runIdleCycle(opts.trigger || 'auto-dream');
  } catch (x) {
    err = x.message;
  }
  const entry = {
    seq: journal.length + 1,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    trigger: opts.trigger || 'auto-dream',
    force: !!opts.force,
    ok: !err && result && !result.skipped,
    skipped: !!(result && result.skipped),
    skippedReason: result && result.skipped ? result.reason : null,
    phases: result && result.phases ? Object.keys(result.phases) : [],
    agClassification: result && result.phases ? result.phases.agClassification : null,
    error: err,
  };
  appendJournal(entry);
  return { ok: entry.ok, entry, raw: result, error: err };
}

function getState() {
  const e = loadEngine();
  const engineState = (e && typeof e.status === 'function') ? e.status() : null;
  return {
    engineAvailable: !!(e && typeof e.runIdleCycle === 'function'),
    engineLoadError: e && e._loadError || null,
    userActive: isUserActive(),
    activeGuardMs: ACTIVE_GUARD_MS,
    journalEntries: journal.length,
    onDiskEntries: readJournal().length,
    journalFile: JOURNAL_FILE,
    lastUserActivityAt: lastUserActivityAt ? new Date(lastUserActivityAt).toISOString() : null,
    engineState: engineState ? {
      active: engineState.active,
      sessionCount: engineState.sessionCount,
      idleCycles: engineState.idleCycles,
      lastIdleRun: engineState.lastIdleRun,
      currentPhase: engineState.currentPhase,
      agRatio: engineState.agRatio,
      readyForAutoTrain: engineState.readyForAutoTrain,
    } : null,
  };
}

function lastCycle() {
  if (journal.length === 0) return null;
  return journal[journal.length - 1];
}

function listCycles(limit = 10) {
  const n = Math.max(1, Math.min(parseInt(limit, 10) || 10, MAX_JOURNAL));
  return journal.slice(-n).reverse();
}

function classify() {
  const e = loadEngine();
  if (!e || typeof e.agRatio !== 'function') return null;
  return e.agRatio();
}

function clear() {
  journal = [];
}

function getJournalPath() { return JOURNAL_FILE; }

module.exports = {
  markActive,
  markIdle,
  runNow,
  getState,
  lastCycle,
  listCycles,
  classify,
  clear,
  isUserActive,
  ACTIVE_GUARD_MS,
  JOURNAL_FILE,
  getJournalPath,
};
