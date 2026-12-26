'use strict';

/**
 * lib/session-log.js
 * ══════════════════════════════════════════════════════════════
 * PurpClaw Session Log — append-only JSONL with header + seq contiguity.
 *
 * Stolen from DeepSeek Harness's `@deepseek-ai/dsh-session-persistence-jsonl`
 * (MIT, 2026-08). Simplified to the MVP surface:
 *   - One file per session: `<root>/<session-id>.jsonl`
 *   - First line: immutable header (`type: 'session'`, version, id, createdAt, parentSession?)
 *   - Subsequent lines: one event per line, each with a strictly-contiguous `seq`
 *     starting at 1 (the header is seq 0 implicitly)
 *   - Append = open with 'a' + write UTF-8 line + fsync + close
 *   - Read = line-stream, validate header, validate seq contiguity
 *   - Fork = copy file, rewrite header with `parentSession` + new id + new createdAt
 *   - Replay = iterate events in order, caller provides a handler
 *
 * NOT shipped in this cut (deliberate scope cuts to fit 25-min budget):
 *   - zstd compression / packed chunk rows
 *   - write-batch coalescing with idle window
 *   - crash-recovery tail truncation (we only validate the whole log)
 *   - platform-specific write-through rename (POSIX hard link, Windows MoveFileExW)
 *
 * The MVP is "JSONL on disk, append-only, fsync per write, replayable, forkable".
 * The cut features can ship as follow-ups if real workloads need them.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SESSION_FORMAT_VERSION = 1;
const HEADER_TYPE = 'session';

class SessionLogError extends Error {
  constructor(message, kind = 'corrupt') {
    super(message);
    this.name = 'SessionLogError';
    this.kind = kind;
  }
}

/**
 * Build a fresh session header. The header line is the only event with
 * no `seq` (it implicitly owns seq 0); the first appended event takes seq 1.
 */
function newSessionHeader({ id, cwd = null, parentSession = null, createdAt = Date.now() } = {}) {
  if (!id || typeof id !== 'string') throw new SessionLogError('id required');
  return {
    type: HEADER_TYPE,
    version: SESSION_FORMAT_VERSION,
    id,
    cwd,
    createdAt,
    parentSession,
  };
}

/**
 * Validate a header line. Throws SessionLogError on any inconsistency.
 * The on-disk format is one JSON object per line; this is the first one.
 */
function validateHeader(header, expectedId) {
  if (!header || typeof header !== 'object') {
    throw new SessionLogError('header is not an object', 'corrupt');
  }
  if (header.type !== HEADER_TYPE) {
    throw new SessionLogError(`header.type must be "${HEADER_TYPE}", got ${JSON.stringify(header.type)}`, 'corrupt');
  }
  if (header.version !== SESSION_FORMAT_VERSION) {
    throw new SessionLogError(`unsupported session version: ${header.version}`, 'corrupt');
  }
  if (expectedId && header.id !== expectedId) {
    throw new SessionLogError(`header id mismatch: expected ${expectedId}, got ${JSON.stringify(header.id)}`, 'corrupt');
  }
  if (typeof header.createdAt !== 'number') {
    throw new SessionLogError('header.createdAt must be a number', 'corrupt');
  }
}

/**
 * Validate an event line. Required fields: type, seq, ts, data.
 * `seq` is enforced contiguous from 1 by the reader.
 */
function validateEvent(event, expectedSeq) {
  if (!event || typeof event !== 'object') {
    throw new SessionLogError('event is not an object', 'corrupt');
  }
  if (typeof event.type !== 'string') {
    throw new SessionLogError('event.type must be a string', 'corrupt');
  }
  if (typeof event.seq !== 'number' || !Number.isInteger(event.seq) || event.seq < 1) {
    throw new SessionLogError('event.seq must be a positive integer', 'corrupt');
  }
  if (event.seq !== expectedSeq) {
    throw new SessionLogError(`event.seq mismatch: expected ${expectedSeq}, got ${event.seq}`, 'corrupt');
  }
  if (typeof event.ts !== 'number') {
    throw new SessionLogError('event.ts must be a number', 'corrupt');
  }
}

/**
 * SessionLog — the public API.
 *
 *   log = new SessionLog({ root, id, cwd? });
 *   await log.create({ parentSession? });
 *   await log.append({ type, data, ts? });
 *   const view = await log.read();
 *   const ev = await log.last();
 *   await log.fork({ newId });
 *   await log.replay({ onEvent, onHeader });
 */
class SessionLog {
  /**
   * @param {object} opts
   * @param {string} opts.root      Directory where session files live
   * @param {string} opts.id        Session id (e.g. a UUID)
   * @param {string} [opts.cwd]     Working directory recorded in the header
   */
  constructor(opts) {
    if (!opts || !opts.root) throw new SessionLogError('root required');
    if (!opts.id) throw new SessionLogError('id required');
    this.root = opts.root;
    this.id = opts.id;
    this.cwd = opts.cwd || null;
    this.path = path.join(this.root, `${opts.id}.jsonl`);
    this._fd = null;            // open append handle (lazy)
    this._header = null;        // cached after first read
    this._nextSeq = null;       // computed after first read
  }

  /** Absolute path to the on-disk JSONL file. */
  filePath() { return this.path; }

  /** True if the log file already exists. */
  exists() {
    try { fs.accessSync(this.path, fs.constants.R_OK); return true; }
    catch { return false; }
  }

  /**
   * Create a new session log. If the file exists, refuse. Otherwise
   * write the header line and fsync.
   */
  async create({ parentSession = null, createdAt = Date.now() } = {}) {
    if (this.exists()) {
      throw new SessionLogError(`session already exists: ${this.id}`, 'exists');
    }
    fs.mkdirSync(this.root, { recursive: true });
    const header = newSessionHeader({
      id: this.id, cwd: this.cwd, parentSession, createdAt,
    });
    await this._writeLineAndSync(header);
    this._header = header;
    this._nextSeq = 1;
    return header;
  }

  /**
   * Append one event. `data` is the event payload (lossless JSON).
   * Returns the assigned seq. Refuses to append if the session was
   * never created.
   */
  async append({ type, data, ts = Date.now() }) {
    if (!type || typeof type !== 'string') {
      throw new SessionLogError('event.type required');
    }
    // Lazy header load so we know the next seq without a separate read.
    if (this._nextSeq === null) {
      await this._loadHeaderAndSeq();
    }
    const seq = this._nextSeq;
    const event = { type, seq, ts, data };
    validateEvent(event, seq);
    await this._writeLineAndSync(event);
    this._nextSeq = seq + 1;
    return seq;
  }

  /**
   * Read the whole log into memory. Returns { header, events, count }.
   * Validates header and seq contiguity.
   */
  async read() {
    if (!this.exists()) {
      throw new SessionLogError(`session not found: ${this.id}`, 'missing');
    }
    const text = fs.readFileSync(this.path, 'utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) {
      throw new SessionLogError('session log is empty', 'corrupt');
    }
    const header = JSON.parse(lines[0]);
    validateHeader(header, this.id);
    const events = [];
    for (let i = 1; i < lines.length; i++) {
      const ev = JSON.parse(lines[i]);
      validateEvent(ev, events.length + 1);
      events.push(ev);
    }
    this._header = header;
    this._nextSeq = events.length + 1;
    return { header, events, count: events.length };
  }

  /**
   * Read just the last event. Cheaper than `read()` for "what's the latest?".
   * Returns null if the log has no events yet (only the header).
   */
  async last() {
    if (!this.exists()) {
      throw new SessionLogError(`session not found: ${this.id}`, 'missing');
    }
    const text = fs.readFileSync(this.path, 'utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (lines.length < 2) return null;
    const ev = JSON.parse(lines[lines.length - 1]);
    validateEvent(ev, lines.length - 1);
    return ev;
  }

  /**
   * Fork the session into a new id. The new log has a fresh header
   * pointing back at this log as `parentSession` and inherits all
   * current events. After the fork, this log is unchanged.
   *
   * Returns the new SessionLog handle (caller decides where to keep
   * appending — the new log, presumably).
   */
  async fork({ newId, cwd = null, createdAt = Date.now() } = {}) {
    if (!newId) throw new SessionLogError('newId required');
    if (newId === this.id) {
      throw new SessionLogError('cannot fork a session to itself', 'corrupt');
    }
    const { header, events } = await this.read();
    const child = new SessionLog({ root: this.root, id: newId, cwd: cwd || this.cwd });
    await child.create({ parentSession: this.id, createdAt });
    // Copy every event verbatim. The child starts at seq 1, so we rewrite
    // seqs to be contiguous from 1 (they were already 1..N in the parent,
    // so the rewrite is a no-op in the simple case, but doing it explicitly
    // makes the contract clear).
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      const cloned = { type: e.type, seq: i + 1, ts: e.ts, data: e.data };
      validateEvent(cloned, i + 1);
      await child._writeLineAndSync(cloned);
    }
    child._header = { ...child._header };
    child._nextSeq = events.length + 1;
    return child;
  }

  /**
   * Replay every event through a handler in seq order.
   * Handler signature: `async onEvent(event, index)` — throws to abort.
   * Header handler is called once before any event.
   *
   * Returns a summary: { header, replayed, haltedAt }.
   */
  async replay({ onHeader, onEvent, signal } = {}) {
    if (!this.exists()) {
      throw new SessionLogError(`session not found: ${this.id}`, 'missing');
    }
    const text = fs.readFileSync(this.path, 'utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) {
      throw new SessionLogError('session log is empty', 'corrupt');
    }
    const header = JSON.parse(lines[0]);
    validateHeader(header, this.id);
    if (onHeader) await onHeader(header);
    let replayed = 0;
    for (let i = 1; i < lines.length; i++) {
      if (signal && signal.aborted) {
        return { header, replayed, haltedAt: i - 1, reason: 'aborted' };
      }
      const ev = JSON.parse(lines[i]);
      validateEvent(ev, i);
      await onEvent(ev, i - 1);
      replayed++;
    }
    return { header, replayed, haltedAt: null };
  }

  /**
   * Remove the file from disk. Used by tests; not part of the seam contract
   * (DeepSeek's "Nothing deletes session files" is the production story).
   */
  _destroy() {
    try { fs.unlinkSync(this.path); } catch {}
    this._header = null;
    this._nextSeq = null;
  }

  // ── private ───────────────────────────────────────────────────────

  async _loadHeaderAndSeq() {
    if (!this.exists()) {
      throw new SessionLogError(`session not found: ${this.id}`, 'missing');
    }
    const text = fs.readFileSync(this.path, 'utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) {
      throw new SessionLogError('session log is empty', 'corrupt');
    }
    const header = JSON.parse(lines[0]);
    validateHeader(header, this.id);
    this._header = header;
    this._nextSeq = lines.length; // header + (lines.length-1) events
  }

  async _writeLineAndSync(obj) {
    const line = JSON.stringify(obj) + '\n';
    const fd = fs.openSync(this.path, 'a');
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

/**
 * Build a fresh session id (UUID v4, no external dep).
 */
function newSessionId() {
  return crypto.randomUUID();
}

/**
 * List all session ids under a root. Reads the directory and filters
 * `<id>.jsonl` files. Cheap; no per-file I/O.
 */
function listSessions(root) {
  if (!root) throw new SessionLogError('root required');
  let entries;
  try { entries = fs.readdirSync(root); } catch { return []; }
  return entries
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.slice(0, -'.jsonl'.length))
    .sort();
}

module.exports = {
  SessionLog,
  SessionLogError,
  newSessionHeader,
  newSessionId,
  validateHeader,
  validateEvent,
  listSessions,
  SESSION_FORMAT_VERSION,
  HEADER_TYPE,
};
