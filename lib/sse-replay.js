'use strict';
/**
 * sse-replay.js — in-memory per-session SSE event ring buffer for reconnect.
 *
 * Law (MESSAGE_QUEUE_INTEGRITY): a reconnecting client sends Last-Event-ID
 * (or ?lastSeenEventId=) and receives every buffered event AFTER that id,
 * in order, before live events flow. Buffer is best-effort memory only —
 * canonical message state lives in session-repository (append-only).
 */
const crypto = require('crypto');

const MAX_EVENTS_PER_SESSION = 500;
const SESSION_TTL_MS = 10 * 60 * 1000;

const buffers = new Map(); // sessionId -> { events: [{id, ts, event, data}], lastTouch }
let sweepTimer = null;

function ensureSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [sid, b] of buffers) {
      if (now - b.lastTouch > SESSION_TTL_MS) buffers.delete(sid);
    }
    if (buffers.size === 0 && sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  }, 60 * 1000);
  if (sweepTimer.unref) sweepTimer.unref();
}

function record(sessionId, eventName, data) {
  if (!sessionId || sessionId === 'unknown') return null;
  const payload = data || {};
  if (!payload.eventId) return null;
  let b = buffers.get(sessionId);
  if (!b) { b = { events: [], lastTouch: Date.now() }; buffers.set(sessionId, b); }
  b.lastTouch = Date.now();
  // dedupe (retry producers may re-emit same eventId)
  if (b.events.some(e => e.id === payload.eventId)) return payload.eventId;
  b.events.push({ id: payload.eventId, ts: Date.now(), event: eventName, data: payload });
  if (b.events.length > MAX_EVENTS_PER_SESSION) b.events.splice(0, b.events.length - MAX_EVENTS_PER_SESSION);
  ensureSweep();
  return payload.eventId;
}

/** Returns buffered events strictly after afterEventId (by insertion order). Unknown id => full buffer. */
function replay(sessionId, afterEventId) {
  const b = buffers.get(sessionId);
  if (!b) return [];
  b.lastTouch = Date.now();
  if (!afterEventId) return b.events.slice();
  const idx = b.events.findIndex(e => e.id === afterEventId);
  if (idx === -1) return b.events.slice(); // id expired/unknown — safest is full replay
  return b.events.slice(idx + 1);
}

function stats() {
  const out = {};
  for (const [sid, b] of buffers) out[sid] = b.events.length;
  return out;
}

module.exports = { record, replay, stats };
