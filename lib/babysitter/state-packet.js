'use strict';
/**
 * state-packet — ROOT_REQUEST / CURRENT_STATE / NEXT_ACTIONS carrier.
 *
 * Storage: the ACTIVE mission record (lib/missions.js updateActive), durable
 * across restarts via instance-state. The packet is created per turn that
 * requires tools; CHAT/QUESTION turns get no packet (nothing to drift from).
 *
 * rootRequest is frozen at begin: any later attempt to change its text or
 * hash throws. Rolling fields mutate only through patch().
 */

const crypto = require('crypto');
const missions = require('../missions');

function hashText(t) {
  return crypto.createHash('sha256').update(String(t || '')).digest('hex').slice(0, 16);
}

function blank() {
  return {
    rootRequest: null,          // {text, intentClass, hash} — immutable
    currentState: { phase: 'execute', lastTool: null, toolCalls: 0, driftScore: 0 },
    nextActions: [],            // append-only strings
    filesTouched: [],           // append-only relative paths
    updatedAt: null,
  };
}

/** Begin a packet for this turn. Returns the packet or null (no mission). */
function beginFromTurn({ prompt, intentClass, sessionId, envelope }) {
  const packet = blank();
  const text = String(prompt || '').trim();
  if (!text) return null;
  packet.rootRequest = Object.freeze({
    text,
    intentClass: intentClass || 'UNKNOWN',
    hash: hashText(text),
  });
  const mission = missions.begin({
    prompt: text.slice(0, 1000),
    sessionId: sessionId || null,
    envelope: envelope || null,
    status: 'active',
    statePacket: packet,
  });
  if (!mission) return null;
  return mission.statePacket || packet;
}

/** Get the live packet for the active mission (or null). */
function get() {
  const m = missions.active();
  return (m && m.statePacket) || null;
}

/**
 * Patch rolling fields. Root request is immutable — attempts to touch it
 * throw. Append-only arrays de-duplicate and cap length.
 */
function patch(patchObj = {}) {
  const current = get();
  if (!current) return null;
  if (patchObj.rootRequest !== undefined) {
    throw new Error('state-packet: rootRequest is immutable');
  }
  const next = {
    ...current,
    currentState: { ...current.currentState },
    updatedAt: new Date().toISOString(),
  };

  if (patchObj.currentState) {
    Object.assign(next.currentState, patchObj.currentState);
  }
  if (patchObj.lastTool) next.currentState.lastTool = patchObj.lastTool;
  if (Number.isFinite(patchObj.toolCallDelta)) {
    next.currentState.toolCalls += patchObj.toolCallDelta;
  }
  if (Number.isFinite(patchObj.driftScore)) {
    next.currentState.driftScore = Math.max(0, Math.min(100, patchObj.driftScore));
  }
  if (Array.isArray(patchObj.nextActions)) {
    const set = new Set(next.nextActions);
    for (const a of patchObj.nextActions) set.add(String(a).slice(0, 200));
    next.nextActions = [...set].slice(-12);
  }
  if (Array.isArray(patchObj.filesTouched)) {
    const set = new Set(next.filesTouched);
    for (const f of patchObj.filesTouched) set.add(normalizePath(f));
    next.filesTouched = [...set].slice(-40);
  }

  missions.updateActive({ statePacket: next });
  return next;
}

/** Verify root hasn't been swapped; throws on mismatch. */
function assertImmutableRoot() {
  const p = get();
  if (!p || !p.rootRequest) return true;
  if (hashText(p.rootRequest.text) !== p.rootRequest.hash) {
    throw new Error('state-packet: ROOT_REQUEST hash mismatch — packet was tampered with');
  }
  return true;
}

function normalizePath(f) {
  return String(f || '').replace(/\\/g, '/').slice(0, 260);
}

module.exports = { beginFromTurn, get, patch, assertImmutableRoot, hashText };
