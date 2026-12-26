'use strict';

/**
 * lib/steer-ledger.js — durable record of every operator steer.
 *
 * P1 supervision chain wiring. The agent loop pauses for operator
 * steers; every pause must leave a receipt behind so a later
 * verified-helpful computation can correlate: this steer was applied →
 * execution changed → Fish verifies the new result.
 *
 * Storage: a simple append-only JSONL file under `.purpclaw/steer.log`.
 * We intentionally do not use the more elaborate seven-layer memory
 * storage here — steer is a thin event layer, not a memory layer. The
 * episodic memory writer is a separate layer that consumes the steer
 * log to decide whether to record an episodic entry.
 *
 * Contract:
 *   recordSteer({ sessionId, requestId, tool, decision, reason, ts })
 *     → appends a single JSONL line, returns the record
 *   listSteersForSession(sessionId)
 *     → returns array of records for that session, oldest first
 *   listSteersSince(ts)
 *     → returns array of records at or after the given timestamp
 *   lastSteer()
 *     → returns the most recent record or null
 *
 * This module never throws. A corrupt line in the log is skipped with
 * a console warning, not a crash.
 */

const fs = require('node:fs');
const path = require('node:path');

const LOG_DIR = path.resolve(__dirname, '..', '.purpclaw');
let LOG_FILE = path.join(LOG_DIR, 'steer.log');

function ensureDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) { /* ignore */ }
}

function recordSteer(evt) {
  ensureDir();
  const record = {
    ts: evt.ts || new Date().toISOString(),
    sessionId: evt.sessionId || null,
    requestId: evt.requestId || null,
    tool: evt.tool || null,
    decision: evt.decision || null,
    reason: evt.reason || null,
    notes: evt.notes || null,
    operatorContext: evt.operatorContext || null,
  };
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(record) + '\n');
  } catch (err) {
    try { console.error('[steer-ledger] write failed:', err && err.message || err); } catch { /* ignore */ }
  }
  return record;
}

function readLines(filterFn) {
  ensureDir();
  let text = '';
  try { text = fs.readFileSync(LOG_FILE, 'utf8'); } catch (_) { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch (_) { continue; }
    if (!rec) continue;
    if (typeof filterFn === 'function' && !filterFn(rec)) continue;
    out.push(rec);
  }
  return out;
}

function getLogFile() { return LOG_FILE; }
function setLogFile(p) {
  if (typeof p === 'string' && p.length) LOG_FILE = p;
}

function listSteersForSession(sessionId) {
  return readLines(r => r && r.sessionId === sessionId);
}

function listSteersSince(ts) {
  const sinceMs = Date.parse(ts);
  return readLines(r => {
    if (!r || !r.ts) return false;
    const t = Date.parse(r.ts);
    return Number.isFinite(t) && t >= sinceMs;
  });
}

function lastSteer(filterFn) {
  const all = readLines(filterFn);
  return all.length ? all[all.length - 1] : null;
}

module.exports = {
  recordSteer,
  listSteersForSession,
  listSteersSince,
  lastSteer,
  getLogFile,
  setLogFile,
};
