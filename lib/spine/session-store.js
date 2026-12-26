'use strict';

/**
 * Compatibility adapter for callers using the historical spine session API.
 * Conversational history is stored only in session-repository.js.
 */

const repository = require('../session-repository');

function appendTurn(sessionId, role, content) {
  if (!sessionId) return null;
  // P0 2026-08-24: append-only single-row INSERT (no transcript overwrite).
  if (!repository.loadSession(sessionId)) {
    repository.createSession('New Chat', '', '', { id: sessionId, source: 'api' });
  }
  return repository.appendMessage(sessionId, { role, content, metadata: { source: 'api' } });
}

function getHistory(sessionId) {
  const session = repository.loadSession(sessionId);
  return session && Array.isArray(session.messages) ? session.messages : [];
}

function load(sessionId) {
  return { turns: getHistory(sessionId) };
}

function save(sessionId, state = {}) {
  // P0 2026-08-24: merge-by-id instead of overwrite. Only append turns that
  // don't exist yet (matched by index against canonical history); never
  // delete or recreate existing rows.
  if (!sessionId) return null;
  if (!repository.loadSession(sessionId)) {
    repository.createSession('New Chat', '', '', { id: sessionId, source: 'api' });
  }
  const turns = Array.isArray(state.turns) ? state.turns : [];
  const canonical = repository.listMessages(sessionId);
  for (let i = canonical.length; i < turns.length; i++) {
    const t = turns[i];
    repository.appendMessage(sessionId, { role: t.role || 'user', content: String(t.content ?? ''), metadata: { source: 'api' } });
  }
  return { ok: true };
}

module.exports = { appendTurn, getHistory, load, save };
