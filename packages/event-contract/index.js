'use strict';

const { EventEmitter } = require('events');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PURPOSE = 'PURPCLAW_EVENT_CONTRACT_v1';

// ── Constants ─────────────────────────────────────────────────────────────────

const EVENT_VERSION = '1.0';
const VISIBILITY = ['public', 'internal', 'restricted', 'sensitive'];
const SENSITIVITY = ['info', 'warning', 'error', 'critical'];

// Full event type list
const EVENT_TYPES = [
  'task.created', 'task.normalised', 'task.updated',
  'context.item_added', 'context.completed',
  'plan.created', 'plan.updated', 'plan.step_started', 'plan.step_completed',
  'permission.requested', 'permission.approved', 'permission.denied',
  'run.started', 'run.paused', 'run.resumed', 'run.cancelled', 'run.completed', 'run.failed',
  'harness.selected', 'harness.fallback',
  'provider.selected',
  'tool.started', 'tool.output', 'tool.completed', 'tool.failed',
  'file.read', 'file.changed', 'file.deleted',
  'command.started', 'command.output', 'command.completed', 'command.failed',
  'verification.started', 'verification.passed', 'verification.failed',
  'artifact.created', 'artifact.downloaded',
  'memory.recalled', 'memory.recorded',
  'proof.recorded',
  'session.created', 'session.updated', 'session.closed',
  'error', 'degradation',
];

// ── Database ───────────────────────────────────────────────────────────────────

function getDb() {
  const dbPath = process.env.PURPCLAW_EVENT_DB || path.join(__dirname, '..', '..', '.purpclaw', 'events.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  run_id TEXT,
  producer TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'internal',
  sensitivity TEXT NOT NULL DEFAULT 'info',
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  evidence_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_sequence ON events(sequence);`);
  return db;
}

// ── EventBus class ────────────────────────────────────────────────────────────

class EventBus extends EventEmitter {
  constructor(options = {}) {
    super();
    this._db = options.db || getDb();
    this._producer = options.producer || 'unknown';
    this._seq = this._loadSeq();
    this._closed = false;
  }

  _loadSeq() {
    const row = this._db.prepare('SELECT MAX(sequence) as max_seq FROM events').get();
    return (row?.max_seq ?? 0);
  }

  _nextSeq() {
    return ++this._seq;
  }

  _validateEventType(type) {
    if (!EVENT_TYPES.includes(type)) {
      throw new Error(`${PURPOSE} | unknown event type: ${type}`);
    }
  }

  /**
   * Emit a typed event. Persists to DB and emits to in-process listeners.
   * @param {string} type - event type from EVENT_TYPES
   * @param {Object} payload
   * @param {Object} [meta] - {taskId, sessionId, runId, visibility, sensitivity, evidenceRef}
   * @returns {Object} the full event record
   */
  emit(type, payload = {}, meta = {}) {
    if (this._closed) throw new Error(`${PURPOSE} | EventBus is closed`);
    this._validateEventType(type);

    const event = {
      eventId: 'evt_' + crypto.randomUUID(),
      eventVersion: EVENT_VERSION,
      sequenceNumber: this._nextSeq(),
      timestamp: new Date().toISOString(),
      taskId: meta.taskId || null,
      sessionId: meta.sessionId || null,
      runId: meta.runId || null,
      producer: meta.producer || this._producer,
      visibility: VISIBILITY.includes(meta.visibility) ? meta.visibility : 'internal',
      sensitivity: SENSITIVITY.includes(meta.sensitivity) ? meta.sensitivity : 'info',
      eventType: type,
      payload,
      evidenceRef: meta.evidenceRef || null,
    };

    this._db.prepare(
      `INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      event.eventId, event.eventVersion, event.sequenceNumber, event.timestamp,
      event.taskId, event.sessionId, event.runId, event.producer,
      event.visibility, event.sensitivity, event.eventType,
      JSON.stringify(event.payload), event.evidenceRef, event.timestamp
    );

    super.emit(type, event);
    super.emit('*', event);
    return event;
  }

  /**
   * Subscribe to event types. Returns unsubscribe function.
   * @param {string|string[]} types
   * @param {Function} handler
   * @returns {Function} unsubscribe
   */
  subscribe(types, handler) {
    const typeList = Array.isArray(types) ? types : [types];
    for (const t of typeList) this.on(t, handler);
    return () => { for (const t of typeList) this.off(t, handler); };
  }

  /**
   * Get all events for a task.
   * @param {string} taskId
   * @returns {Object[]}
   */
  getTaskEvents(taskId) {
    return this._db.prepare(
      'SELECT * FROM events WHERE task_id=? ORDER BY sequence ASC'
    ).all(taskId).map(this._hydrate);
  }

  /**
   * Get all events for a session.
   * @param {string} sessionId
   * @returns {Object[]}
   */
  getSessionEvents(sessionId) {
    return this._db.prepare(
      'SELECT * FROM events WHERE session_id=? ORDER BY sequence ASC'
    ).all(sessionId).map(this._hydrate);
  }

  /**
   * Replay events from a given sequence number (for late-joining consumers).
   * @param {number} fromSeq
   * @param {string|string[]} [types] - filter by event types
   * @returns {Object[]}
   */
  replay(fromSeq = 0, types = null) {
    let sql = 'SELECT * FROM events WHERE sequence > ? ORDER BY sequence ASC';
    const params = [fromSeq];
    if (types) {
      const typeList = Array.isArray(types) ? types : [types];
      sql += ` AND event_type IN (${typeList.map(() => '?').join(',')})`;
      params.push(...typeList);
    }
    return this._db.prepare(sql).all(...params).map(this._hydrate);
  }

  /**
   * Reconstruct current task/session state from events (idempotent).
   * @param {string} taskId
   * @returns {Object} state snapshot
   */
  reconstruct(taskId) {
    const events = this.getTaskEvents(taskId);
    const state = {
      taskId,
      status: null,
      plan: null,
      permissionQueue: [],
      toolsUsed: [],
      filesRead: [],
      filesChanged: [],
      commandsRun: [],
      verifications: [],
      artifacts: [],
      errors: [],
    };
    for (const evt of events) {
      switch (evt.eventType) {
        case 'task.created': state.status = 'created'; break;
        case 'task.normalised': state.status = 'normalised'; break;
        case 'run.started': state.status = 'running'; break;
        case 'run.paused': state.status = 'paused'; break;
        case 'run.completed': state.status = 'completed'; break;
        case 'run.failed': state.status = 'failed'; break;
        case 'permission.requested': state.permissionQueue.push(evt.payload); break;
        case 'permission.approved':
        case 'permission.denied':
          state.permissionQueue = state.permissionQueue.filter(p => p.id !== evt.payload.id);
          break;
        case 'tool.started':
        case 'tool.completed':
          if (!state.toolsUsed.includes(evt.payload.tool)) state.toolsUsed.push(evt.payload.tool);
          break;
        case 'file.read':
          if (!state.filesRead.includes(evt.payload.path)) state.filesRead.push(evt.payload.path);
          break;
        case 'file.changed':
          if (!state.filesChanged.includes(evt.payload.path)) state.filesChanged.push(evt.payload.path);
          break;
        case 'command.started':
        case 'command.completed':
          if (!state.commandsRun.includes(evt.payload.command)) state.commandsRun.push(evt.payload.command);
          break;
        case 'verification.passed':
        case 'verification.failed':
          state.verifications.push(evt.payload);
          break;
        case 'artifact.created':
          state.artifacts.push(evt.payload);
          break;
        case 'error':
          state.errors.push(evt.payload);
          break;
      }
    }
    return state;
  }

  _hydrate(row) {
    return {
      eventId: row.id,
      eventVersion: row.version,
      sequenceNumber: row.sequence,
      timestamp: row.timestamp,
      taskId: row.task_id,
      sessionId: row.session_id,
      runId: row.run_id,
      producer: row.producer,
      visibility: row.visibility,
      sensitivity: row.sensitivity,
      eventType: row.event_type,
      payload: JSON.parse(row.payload || '{}'),
      evidenceRef: row.evidence_ref,
    };
  }

  /**
   * Close the bus and DB connection.
   */

  /**
   * Take a snapshot of current event sequence number.
   * Use replay(snapshot) to restore state from this snapshot.
   * @returns {Object} snapshot containing current sequence and all events
   */
  snapshot() {
    const seq = this._loadSeq();
    const events = this._db.prepare('SELECT * FROM events ORDER BY sequence ASC').all()
      .map(row => this._hydrate(row));
    return { sequenceNumber: seq, events, timestamp: new Date().toISOString() };
  }

  /**
   * Reconstruct current state from a snapshot taken via snapshot().
   * Replays all events in the snapshot and returns the final state.
   * @param {Object} snap - snapshot from snapshot()
   * @returns {Object} final reconstructed state
   */
  replayFromSnapshot(snap) {
    if (!snap || typeof snap !== 'object') {
      throw new Error(`${PURPOSE} | replayFromSnapshot requires a valid snapshot object`);
    }
    const events = Array.isArray(snap.events) ? snap.events : [];
    const state = {
      taskId: null,
      status: null,
      plan: null,
      permissionQueue: [],
      toolsUsed: [],
      filesRead: [],
      filesChanged: [],
      commandsRun: [],
      verifications: [],
      artifacts: [],
      errors: [],
    };
    for (const evt of events) {
      try {
        const et = evt.eventType;
        if (et === 'task.created') { state.taskId = evt.payload.taskId || evt.taskId; state.status = 'created'; }
        else if (et === 'task.normalised') { state.status = 'normalised'; }
        else if (et === 'run.started') { state.status = 'running'; }
        else if (et === 'run.paused') { state.status = 'paused'; }
        else if (et === 'run.completed') { state.status = 'completed'; }
        else if (et === 'run.failed') { state.status = 'failed'; }
        else if (et === 'permission.requested') { state.permissionQueue.push(evt.payload); }
        else if (et === 'permission.approved' || et === 'permission.denied') {
          state.permissionQueue = state.permissionQueue.filter(p => p.id !== evt.payload.id);
        }
        else if (et === 'tool.started' || et === 'tool.completed') {
          if (!state.toolsUsed.includes(evt.payload.tool)) state.toolsUsed.push(evt.payload.tool);
        }
        else if (et === 'file.read') {
          if (!state.filesRead.includes(evt.payload.path)) state.filesRead.push(evt.payload.path);
        }
        else if (et === 'file.changed') {
          if (!state.filesChanged.includes(evt.payload.path)) state.filesChanged.push(evt.payload.path);
        }
        else if (et === 'command.started' || et === 'command.completed') {
          if (!state.commandsRun.includes(evt.payload.command)) state.commandsRun.push(evt.payload.command);
        }
        else if (et === 'verification.passed' || et === 'verification.failed') {
          state.verifications.push(evt.payload);
        }
        else if (et === 'artifact.created') { state.artifacts.push(evt.payload); }
        else if (et === 'error') { state.errors.push(evt.payload); }
      } catch { /* skip malformed events */ }
    }
    return state;
  }

  close() {
    this._closed = true;
    this._db.close();
    this.removeAllListeners();
  }
}

// ── Schema validation helpers ──────────────────────────────────────────────────

function validateEvent(event) {
  const errors = [];
  if (!event.eventId) errors.push('eventId required');
  if (!EVENT_TYPES.includes(event.eventType)) errors.push(`invalid eventType: ${event.eventType}`);
  if (event.visibility && !VISIBILITY.includes(event.visibility)) errors.push(`invalid visibility: ${event.visibility}`);
  if (event.sensitivity && !SENSITIVITY.includes(event.sensitivity)) errors.push(`invalid sensitivity: ${event.sensitivity}`);
  if (errors.length) throw new Error(`${PURPOSE} | VALIDATION_FAILED: ${errors.join('; ')}`);
  return true;
}

// ── Module exports ─────────────────────────────────────────────────────────────

module.exports = {
  PURPOSE,
  EVENT_VERSION,
  EVENT_TYPES,
  VISIBILITY,
  SENSITIVITY,
  EventBus,
  validateEvent,
};
