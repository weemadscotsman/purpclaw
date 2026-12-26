'use strict';
/**
 * lib/telemetry/queue.js — Bounded SQLite event queue.
 * DB file: .purpclaw/telemetry.db (DIFFERENT from state.db so it doesn't bloat the spine).
 * Cap: 5000 rows FIFO-evicted; max age 30 days; every write goes through validateEvent + scrub FIRST.
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const MAX_ROWS = 5000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

let _db = null;
let _prep = null;

function dbPath() {
  const dir = process.env.PURPCLAW_STATE_DIR || path.join(path.resolve(__dirname, '..', '..'), '.purpclaw');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'telemetry.db');
}

function db() {
  if (_db) return _db;
  const fp = dbPath();
  _db = new DatabaseSync(fp);
  _db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  _db.exec(`
    CREATE TABLE IF NOT EXISTS events(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_name TEXT NOT NULL,
      surface TEXT,
      payload TEXT NOT NULL,
      queued_at INTEGER NOT NULL,
      attempts INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_events_queued ON events(queued_at);
  `);
  _prep = {
    insert: _db.prepare('INSERT INTO events(event_name, surface, payload, queued_at) VALUES(?,?,?,?)'),
    peekFIFO: _db.prepare('SELECT * FROM events ORDER BY queued_at ASC, id ASC LIMIT ?'),
    deleteIds: _db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE id IN (' + Array(MAX_ROWS).fill('?').join(',').slice(0) + '))'),
    increment: _db.prepare('UPDATE events SET attempts = attempts + 1 WHERE id IN (SELECT id FROM events WHERE id IN (' + Array(MAX_ROWS).fill('?').join(',').slice(0) + '))'),
    size: _db.prepare('SELECT COUNT(*) as n FROM events'),
    oldestAge: _db.prepare('SELECT MIN(queued_at) as t FROM events'),
    cullAge: _db.prepare('DELETE FROM events WHERE queued_at < ?'),
    cullFifo: _db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY queued_at DESC, id DESC LIMIT ?)'),
  };
  return _db;
}

function cull() {
  const now = Date.now();
  const cutoff = now - MAX_AGE_MS;
  _prep.cullAge.run(cutoff);
  const size = _prep.size.get();
  if (size && size.n > MAX_ROWS) {
    const excess = size.n - MAX_ROWS;
    _prep.cullFifo.run(excess);
  }
}

function enqueue(event) {
  const valid = require('./event-schema');
  const scrub = require('./privacy-filter');
  valid.validateEvent(event);
  const clean = scrub.scrub(event) || event;
  db();
  cull();
  const now = Date.now();
  _prep.insert.run(
    String(clean.event_name || ''),
    String(clean.surface || ''),
    JSON.stringify(clean),
    now
  );
  const after = _prep.size.get();
  if (after && after.n > MAX_ROWS) {
    const excess = after.n - MAX_ROWS;
    _prep.cullFifo.run(excess);
    return { accepted: true, evicted: excess };
  }
  return { accepted: true, evicted: 0 };
}

function peek(limit = 50) {
  db();
  cull();
  const rows = _prep.peekFIFO.all(Math.max(1, Math.min(Number(limit) || 50, 500)));
  return rows.map((row) => {
    let parsed = {};
    try { parsed = JSON.parse(row.payload); } catch { parsed = {}; }
    return { id: row.id, queued_at: row.queued_at, attempts: row.attempts || 0, ...parsed };
  });
}

function _buildIdList(items) {
  if (!items || !items.length) return [];
  return items.map((it) => Number(it.id)).filter((n) => Number.isFinite(n));
}

function ack(items) {
  const ids = _buildIdList(items);
  if (!ids.length) return 0;
  db();
  const placeholders = ids.map(() => '?').join(',');
  const stmt = _db.prepare(`DELETE FROM events WHERE id IN (${placeholders})`);
  return stmt.run(...ids).changes || 0;
}

function fail(items) {
  const ids = _buildIdList(items);
  if (!ids.length) return 0;
  db();
  const placeholders = ids.map(() => '?').join(',');
  const stmt = _db.prepare(`UPDATE events SET attempts = attempts + 1 WHERE id IN (${placeholders})`);
  return stmt.run(...ids).changes || 0;
}

function size() {
  db();
  const row = _prep.size.get();
  return (row && row.n) || 0;
}

function clearAll() {
  db();
  _db.exec('DELETE FROM events');
  return true;
}

module.exports = { enqueue, peek, ack, fail, size, clearAll, dbPath, MAX_ROWS, MAX_AGE_MS };
