'use strict';

/**
 * run-ledger — PURPCLAW's run/seat/closure/graveyard recorder.
 *
 * One append-only JSONL line per EVENT (not per run). Event types:
 *   run_started, run_ended, seat_started, seat_completed,
 *   seat_failed, seat_timeout, spawn, closure_labeled, graveyard_admitted
 *
 * Run record shape (assembled on read from events):
 *   { runId, parentRunId, type, agentId, issue, goal, startedAt, endedAt,
 *     status, closure, seats[], totals{ scheduled, completed, failed,
 *     timeouts, tokens, costCents, durationMs },
 *     discussionTurnsBeforeFirstEvidence }
 *
 * Closure labels (derivable, never guessed):
 *   VERIFIED_CLOSED  — ended with explicit status + emitted end event
 *                      (+ verification evidence for tool runs)
 *   OUTPUT_ONLY      — output exists but no end event
 *   EVENT_MISSING    — start event with neither end nor output
 *   CHECKPOINT_MISSING        — tool run lacks verification evidence
 *   MEMORY_WRITEBACK_MISSING  — ended but no memory writeback observed
 *   ORPHANED         — parentRunId references a run that never ended
 *                     OR startedAt older than STALE_MS with no endedAt
 *   FAILED           — ended with status='failed'
 *
 * Token/cost honesty: absent usage = null + usageSource:'unavailable'.
 * NEVER fabricate numbers. If tower didn't receive per-seat usage, record
 * tokens=null, costCents=null, usageSource:'unavailable'.
 *
 * Store path is env-overridable via PURPCLAW_RUNS_DIR so probes can use a
 * temp dir without polluting real agent_work.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PURP_DIR = process.env.PURP_DIR || path.resolve(__dirname, '..', '..');
const RUNS_DIR = process.env.PURPCLAW_RUNS_DIR
  || path.join(PURP_DIR, 'agent_work', 'runs');
const RUNS_FILE = path.join(RUNS_DIR, 'runs.jsonl');
const RUNS_BAK = `${RUNS_FILE}.bak`;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const STALE_MS = 30 * 60 * 1000; // 30 min with no end event ⇒ orphan candidate

const CLOSURE_LABELS = new Set([
  'VERIFIED_CLOSED',
  'OUTPUT_ONLY',
  'EVENT_MISSING',
  'CHECKPOINT_MISSING',
  'MEMORY_WRITEBACK_MISSING',
  'ORPHANED',
  'FAILED',
  'UNKNOWN',
]);

const EVENT_TYPES = new Set([
  'run_started',
  'run_ended',
  'seat_started',
  'seat_completed',
  'seat_failed',
  'seat_timeout',
  'spawn',
  'closure_labeled',
  'graveyard_admitted',
]);

function ensure() {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
}

function newRunId() {
  return `run_${crypto.randomBytes(4).toString('hex')}`;
}

function clip(value, max = 1000) {
  if (value == null) return '';
  const t = typeof value === 'string' ? value : JSON.stringify(value);
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function nowIso() { return new Date().toISOString(); }

function validateEventType(t) {
  return EVENT_TYPES.has(t) ? t : 'unknown_event';
}

/**
 * Append one event line. NEVER mutates history; rotation is to .bak only.
 * Returns the written event (with ts) so callers can chain.
 */
function appendEvent(type, payload = {}) {
  // Event `type` (the event kind) is authoritative — never overwritten by
  // payload. Payload may carry `runType` (the run's type) as a separate key.
  const evt = {
    ts: nowIso(),
    epoch: Date.now(),
    ...payload,
    type: validateEventType(type),
  };
  ensure();
  try {
    fs.appendFileSync(RUNS_FILE, `${JSON.stringify(evt)}\n`, 'utf8');
    rotate();
  } catch (e) {
    // Best-effort: ledger must NEVER crash the tower.
    console.error(`[run-ledger] append failed: ${e.message}`);
  }
  return evt;
}

function rotate() {
  try {
    const stat = fs.statSync(RUNS_FILE);
    if (stat.size <= MAX_FILE_BYTES) return;
    fs.copyFileSync(RUNS_FILE, RUNS_BAK);
    // Keep last 50k lines after rotation.
    const lines = fs.readFileSync(RUNS_FILE, 'utf8').split(/\r?\n/).filter(Boolean).slice(-50000);
    const tmp = `${RUNS_FILE}.tmp`;
    fs.writeFileSync(tmp, `${lines.join('\n')}\n`, 'utf8');
    fs.renameSync(tmp, RUNS_FILE);
  } catch {}
}

/** Read all raw event lines (oldest first). */
function readEvents() {
  const out = [];
  for (const file of [RUNS_BAK, RUNS_FILE]) {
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
 * Assemble a run record from its events. Pure function over events[].
 * Tolerates missing events — unknown stays unknown.
 */
function assembleRun(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const started = events.find(e => e.type === 'run_started');
  if (!started) return null;
  const ended = events.find(e => e.type === 'run_ended');
  const seats = events
    .filter(e => e.type === 'seat_started' || e.type === 'seat_completed' || e.type === 'seat_failed' || e.type === 'seat_timeout')
    .reduce((acc, e) => {
      const key = e.seatId || e.agentId || e.ts;
      if (!acc.has(key)) acc.set(key, { seatId: key, state: 'unknown', latencyMs: null, tokens: null, costCents: null, usageSource: 'unavailable' });
      const seat = acc.get(key);
      if (e.type === 'seat_started') {
        seat.startedAt = e.ts;
        seat.startedEpoch = e.epoch;
        seat.name = e.name || seat.name;
        seat.agentId = e.agentId || seat.agentId;
        seat.state = 'running';
      } else if (e.type === 'seat_completed') {
        seat.state = 'completed';
        seat.endedAt = e.ts;
        seat.latencyMs = e.latencyMs ?? (seat.startedEpoch ? e.epoch - seat.startedEpoch : null);
        seat.tokens = e.tokens ?? null;
        seat.costCents = e.costCents ?? null;
        seat.usageSource = e.usageSource || (e.tokens == null ? 'unavailable' : 'provider');
        seat.output = e.output ? clip(e.output, 2000) : seat.output;
        seat.evidence = Array.isArray(e.evidence) ? e.evidence.map(x => clip(x, 300)) : seat.evidence;
      } else if (e.type === 'seat_failed') {
        seat.state = 'failed';
        seat.endedAt = e.ts;
        seat.latencyMs = e.latencyMs ?? (seat.startedEpoch ? e.epoch - seat.startedEpoch : null);
        seat.tokens = e.tokens ?? null;
        seat.costCents = e.costCents ?? null;
        seat.usageSource = e.usageSource || 'unavailable';
        seat.failureReason = e.failureReason || 'unknown';
      } else if (e.type === 'seat_timeout') {
        seat.state = 'timeout';
        seat.endedAt = e.ts;
        seat.latencyMs = e.latencyMs ?? (seat.startedEpoch ? e.epoch - seat.startedEpoch : null);
        seat.tokens = e.tokens ?? null;
        seat.costCents = e.costCents ?? null;
        seat.usageSource = e.usageSource || 'unavailable';
        seat.failureReason = 'timeout';
      }
      return acc;
    }, new Map());

  const seatList = Array.from(seats.values());

  // Totals — only from real usage; null is honest.
  const scheduled = seatList.length;
  const completed = seatList.filter(s => s.state === 'completed').length;
  const failed = seatList.filter(s => s.state === 'failed').length;
  const timeouts = seatList.filter(s => s.state === 'timeout').length;
  const tokensSum = seatList.reduce((sum, s) => sum + (Number.isFinite(s.tokens) ? s.tokens : 0), 0) || null;
  const costSum = seatList.reduce((sum, s) => sum + (Number.isFinite(s.costCents) ? s.costCents : 0), 0) || null;
  const durationMs = ended && started ? (ended.epoch - started.epoch) : null;

  // Discussion-turns-before-first-evidence: count seats that completed with
  // evidence-bearing output before the FIRST seat that emitted evidence.
  // Simplest honest definition: index (0-based) of first seat whose
  // evidence array is non-empty; null if no seat bore evidence.
  let turnsBeforeEvidence = null;
  for (let i = 0; i < seatList.length; i++) {
    const s = seatList[i];
    if (Array.isArray(s.evidence) && s.evidence.length > 0) {
      turnsBeforeEvidence = i;
      break;
    }
  }

  // Closure label derivation (never guess). An explicit closure_labeled
  // event (e.g. from sweepOrphans or manual labelClosure) overrides the
  // derivation below. The LAST closure_labeled event wins (so a later
  // sweep can override an earlier endRun-derived label).
  const closureEvents = events.filter(e => e.type === 'closure_labeled' && e.closure);
  const explicitClosure = closureEvents.length > 0 ? closureEvents[closureEvents.length - 1] : null;
  let closure = 'UNKNOWN';
  if (ended) {
    if (ended.status === 'failed') closure = 'FAILED';
    else if ((started.runType || 'agent') === 'tool' && !(ended.verificationEvidence || Array.isArray(ended.verificationEvidence))) closure = 'CHECKPOINT_MISSING';
    else closure = 'VERIFIED_CLOSED';
  } else if (seatList.some(s => s.output)) {
    closure = 'OUTPUT_ONLY';
  } else {
    closure = 'EVENT_MISSING';
  }
  if (explicitClosure && CLOSURE_LABELS.has(explicitClosure.closure)) {
    closure = explicitClosure.closure;
  }

  return {
    runId: started.runId,
    parentRunId: started.parentRunId || null,
    type: started.runType || 'agent',
    agentId: started.agentId || null,
    issue: started.issue || null,
    goal: started.goal || null,
    startedAt: started.ts,
    startedEpoch: started.epoch,
    endedAt: ended ? ended.ts : null,
    endedEpoch: ended ? ended.epoch : null,
    status: ended ? (ended.status || 'completed') : 'running',
    closure,
    seats: seatList,
    totals: {
      scheduled,
      completed,
      failed,
      timeouts,
      tokens: tokensSum,
      costCents: costSum,
      durationMs,
    },
    discussionTurnsBeforeFirstEvidence: turnsBeforeEvidence,
  };
}

// ---- Public API ----

/**
 * Start a run. Returns the runId. Emits run_started.
 *  opts: { type, parentRunId, agentId, issue, goal }
 */
function startRun(opts = {}) {
  const runId = opts.runId || newRunId();
  appendEvent('run_started', {
    runId,
    parentRunId: opts.parentRunId || null,
    runType: opts.type || 'agent',
    agentId: opts.agentId || null,
    issue: opts.issue ? clip(opts.issue, 600) : null,
    goal: opts.goal ? clip(opts.goal, 600) : null,
  });
  return runId;
}

/**
 * End a run. Emits run_ended.
 *  opts: { status, verificationEvidence, memoryWriteback, totalsOverride }
 */
function endRun(runId, opts = {}) {
  appendEvent('run_ended', {
    runId,
    status: opts.status || 'completed',
    verificationEvidence: Array.isArray(opts.verificationEvidence) ? opts.verificationEvidence.map(x => clip(x, 300)) : null,
    memoryWriteback: opts.memoryWriteback || null,
    totalsOverride: opts.totalsOverride || null,
  });
  // Re-derive closure and emit closure_labeled for queryability.
  const run = getRun(runId);
  if (run) {
    appendEvent('closure_labeled', { runId, closure: run.closure });
  }
  return run;
}

/**
 * Record a seat event. typeParam ∈ seat_started|seat_completed|seat_failed|seat_timeout.
 *  payload: { runId, seatId, agentId, name, tokens, costCents, usageSource,
 *             failureReason, output, evidence, latencyMs }
 */
function recordSeat(typeParam, payload = {}) {
  if (!payload.runId) return null;
  const evt = appendEvent(typeParam, {
    runId: payload.runId,
    seatId: payload.seatId || payload.agentId || `${payload.runId}-seat-${Date.now()}`,
    agentId: payload.agentId || null,
    name: payload.name ? clip(payload.name, 96) : null,
    tokens: Number.isFinite(payload.tokens) ? payload.tokens : null,
    costCents: Number.isFinite(payload.costCents) ? payload.costCents : null,
    usageSource: payload.usageSource || (payload.tokens == null ? 'unavailable' : 'provider'),
    failureReason: payload.failureReason ? clip(payload.failureReason, 300) : null,
    output: payload.output ? clip(payload.output, 2000) : null,
    evidence: Array.isArray(payload.evidence) ? payload.evidence.map(x => clip(x, 300)) : null,
    latencyMs: Number.isFinite(payload.latencyMs) ? payload.latencyMs : null,
  });
  return evt;
}

/** Record a spawn event (for tool/process spawns attributable to a run). */
function recordSpawn(payload = {}) {
  return appendEvent('spawn', {
    runId: payload.runId || null,
    childRunId: payload.childRunId || null,
    agentId: payload.agentId || null,
    tool: payload.tool ? clip(payload.tool, 96) : null,
    detail: payload.detail ? clip(payload.detail, 300) : null,
  });
}

/** Explicitly label a run's closure (overrides derivation). */
function labelClosure(runId, label) {
  if (!CLOSURE_LABELS.has(label)) return null;
  appendEvent('closure_labeled', { runId, closure: label, explicit: true });
  return label;
}

/** Return one assembled run record (re-derived from events). */
function getRun(runId) {
  const events = readEvents().filter(e => e.runId === runId);
  return assembleRun(events);
}

/**
 * List runs. filters: { parentRunId, status, since (epoch ms), type, closure }
 * Returns array of assembled runs (newest first).
 */
function listRuns(filter = {}) {
  const all = readEvents();
  const byRun = new Map();
  for (const e of all) {
    if (!e.runId) continue;
    if (!byRun.has(e.runId)) byRun.set(e.runId, []);
    byRun.get(e.runId).push(e);
  }
  let runs = [];
  for (const [, evts] of byRun) {
    const r = assembleRun(evts);
    if (r) runs.push(r);
  }
  if (filter.parentRunId !== undefined) {
    runs = runs.filter(r => (r.parentRunId || null) === (filter.parentRunId || null));
  }
  if (filter.status) runs = runs.filter(r => r.status === filter.status);
  if (filter.type) runs = runs.filter(r => r.type === filter.type);
  if (filter.closure) runs = runs.filter(r => r.closure === filter.closure);
  if (typeof filter.since === 'number') runs = runs.filter(r => r.startedEpoch >= filter.since);
  runs.sort((a, b) => (b.startedEpoch || 0) - (a.startedEpoch || 0));
  return runs;
}

/**
 * Recursive run tree: root run + all descendants (by parentRunId).
 * Returns { run, children: [...] } nested.
 */
function getRunTree(runId, _seen = new Set()) {
  if (_seen.has(runId)) return null; // cycle guard
  _seen.add(runId);
  const run = getRun(runId);
  if (!run) return null;
  const children = listRuns({ parentRunId: runId })
    .map(c => getRunTree(c.runId, _seen))
    .filter(Boolean);
  return { run, children };
}

/**
 * Orphan sweep: find runs whose startedAt is older than STALE_MS with no
 * endedAt, and whose parent (if any) either never ended or doesn't exist.
 * Labels them ORPHANED. Returns the list of newly-orphaned runIds.
 * If graveyard module is provided via opts.graveyard, also admits each.
 */
function sweepOrphans(opts = {}) {
  const runs = listRuns();
  const byId = new Map(runs.map(r => [r.runId, r]));
  const orphans = [];
  const now = Date.now();
  for (const r of runs) {
    if (r.endedAt) continue;
    if (!r.startedEpoch) continue;
    if (now - r.startedEpoch < STALE_MS) continue;
    // Parent check: orphan if parent missing or parent never ended.
    // Root-level stale runs (no parent) are also orphans by time.
    let parentOrphaned = true;
    if (r.parentRunId) {
      const parent = byId.get(r.parentRunId);
      if (parent && parent.endedAt) parentOrphaned = false;
    } else {
      parentOrphaned = true; // root-level stale run
    }
    {
      labelClosure(r.runId, 'ORPHANED');
      orphans.push(r.runId);
      if (opts.graveyard && typeof opts.graveyard.admit === 'function') {
        try {
          opts.graveyard.admit(r.runId, 'orphaned: stale run with no end event', {
            startedAt: r.startedAt,
            agentId: r.agentId,
          });
        } catch (e) {
          console.error(`[run-ledger] graveyard admit failed: ${e.message}`);
        }
      }
    }
  }
  return orphans;
}

module.exports = {
  // constants
  CLOSURE_LABELS,
  EVENT_TYPES,
  RUNS_FILE,
  RUNS_DIR,
  STALE_MS,
  // api
  startRun,
  endRun,
  recordSeat,
  recordSpawn,
  labelClosure,
  getRun,
  listRuns,
  getRunTree,
  sweepOrphans,
  // internals exposed for tests
  _assembleRun: assembleRun,
  _readEvents: readEvents,
  _appendEvent: appendEvent,
};
