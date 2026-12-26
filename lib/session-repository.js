'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = require('./paths').DATA_ROOT;
const DB_PATH = process.env.PURPCLAW_SESSION_DB || path.join(STATE_DIR, 'state.db');
const LEGACY_DIR = path.join(STATE_DIR, 'sessions');

fs.mkdirSync(STATE_DIR, { recursive: true });
// PURPCLAW_SESSION_DB can point outside STATE_DIR (tests, alternate profiles).
// Creating STATE_DIR alone then leaves the real target dir missing and sqlite
// fails with the unhelpful "unable to open database file".
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
// BOOT RACE LAW: multiple processes (unified_api, tower, CLI) open this DB at
// require-time. SQLite "database is locked" here is fatal (module top-level)
// and caused PM2 zombie respawn loops. Retry with backoff instead of dying.
function openDatabaseWithRetry(p, attempts = 8, delayMs = 250) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const d = new DatabaseSync(p);
      try {
        d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      } catch (e) { last = e; try { d.close(); } catch {} continue; }
      return d;
    } catch (e) {
      last = e;
      if (!/locked|busy/i.test(e.message)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs * (i + 1));
    }
  }
  throw last;
}
const db = openDatabaseWithRetry(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New Chat',
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'cli',
    profile TEXT NOT NULL DEFAULT 'default',
    parent_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT,
    end_reason TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    archived_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    status TEXT,
    error TEXT,
    metadata TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(session_id, ordinal)
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, ordinal);
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, role UNINDEXED, session_id UNINDEXED, content='messages', content_rowid='id');
  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, role, session_id) VALUES (new.id, new.content, new.role, new.session_id);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, role, session_id) VALUES ('delete', old.id, old.content, old.role, old.session_id);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, role, session_id) VALUES ('delete', old.id, old.content, old.role, old.session_id);
    INSERT INTO messages_fts(rowid, content, role, session_id) VALUES (new.id, new.content, new.role, new.session_id);
  END;
`);

function generateId() {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createSession(title = 'New Chat', provider = '', model = '', opts = {}) {
  const now = new Date().toISOString();
  const session = {
    id: opts.id || generateId(), title: title || 'New Chat', provider, model,
    source: opts.source || 'cli', profile: opts.profile || 'default',
    parentId: opts.parentId || null, createdAt: opts.createdAt || now,
    updatedAt: opts.updatedAt || now, messages: [], messageCount: 0,
  };
  db.prepare(`INSERT OR IGNORE INTO sessions
    (id,title,provider,model,source,profile,parent_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(session.id, session.title, provider || '', model || '', session.source, session.profile, session.parentId, session.createdAt, session.updatedAt);
  return session;
}

function saveSession(id, messages, opts = {}) {
  let session = loadSession(id);
  if (!session) session = createSession(opts.title || 'Untitled', opts.provider, opts.model, { id, source: opts.source, profile: opts.profile, parentId: opts.parentId });
  const now = new Date().toISOString();
  let title = opts.title || session.title;
  if (!title || title === 'New Chat' || title === 'Untitled') {
    const first = messages.find(message => message.role === 'user');
    title = first ? String(first.content).replace(/\s+/g, ' ').slice(0, 60) : 'Untitled';
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE sessions SET title=?,provider=?,model=?,updated_at=? WHERE id=?')
      .run(title, opts.provider || session.provider || '', opts.model || session.model || '', now, id);
    db.prepare('DELETE FROM messages WHERE session_id=?').run(id);
    const insert = db.prepare(`INSERT INTO messages
      (session_id,ordinal,role,content,status,error,metadata,created_at) VALUES (?,?,?,?,?,?,?,?)`);
    messages.forEach((message, ordinal) => {
      const metadata = { ...message };
      delete metadata.role; delete metadata.content; delete metadata.status; delete metadata.error; delete metadata.ts;
      insert.run(id, ordinal, message.role, String(message.content || ''), message.status || null, message.error || null,
        Object.keys(metadata).length ? JSON.stringify(metadata) : null, message.ts || now);
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return loadSession(id);
}

function loadSession(id) {
  if (!id) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
  if (!row) return null;
  const messages = db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY ordinal').all(id).map(row => {
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch {}
    return { role: row.role, content: row.content, ...(row.status ? { status: row.status } : {}), ...(row.error ? { error: row.error } : {}), ...metadata, ts: row.created_at };
  });
  return {
    id: row.id, title: row.title, provider: row.provider, model: row.model,
    source: row.source, profile: row.profile, parentId: row.parent_id,
    createdAt: row.created_at, updatedAt: row.updated_at, endedAt: row.ended_at,
    endReason: row.end_reason, messageCount: messages.length, messages,
    archived: Boolean(row.archived), archivedAt: row.archived_at, archivedReason: row.archived_reason,
  };
}

function listSessions(limit = 50, opts = {}) {
  const clauses = ['archived=0'], values = [];
  if (opts.profile) { clauses.push('profile=?'); values.push(opts.profile); }
  if (opts.source) { clauses.push('source=?'); values.push(opts.source); }
  if (opts.includeArchived) { clauses[0] = '1=1'; }
  const where = `WHERE ${clauses.join(' AND ')}`;
  values.push(Math.max(1, Math.min(Number(limit) || 50, 500)));
  return db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id) message_count FROM sessions s ${where} ORDER BY updated_at DESC LIMIT ?`).all(...values).map(row => ({
    id: row.id, title: row.title, provider: row.provider, model: row.model,
    source: row.source, profile: row.profile, parentId: row.parent_id,
    createdAt: row.created_at, updatedAt: row.updated_at, messageCount: row.message_count,
    archived: Boolean(row.archived), archivedAt: row.archived_at,
  }));
}

function searchSessions(query, opts = {}) {
  const limit = Math.max(1, Math.min(Number(opts.limit) || 20, 100));
  const ftsQuery = String(query || '').trim().split(/\s+/).filter(Boolean)
    .map(token => `"${token.replace(/"/g, '""')}"`).join(' AND ');
  if (!ftsQuery) return [];
  const archivedFilter = opts.includeArchived ? '' : 'AND s.archived=0';
  return db.prepare(`SELECT f.session_id, f.role, snippet(messages_fts,0,'>>>','<<<','…',20) snippet,
    s.title, s.updated_at updatedAt FROM messages_fts f JOIN sessions s ON s.id=f.session_id
    WHERE messages_fts MATCH ? ${archivedFilter} ORDER BY rank LIMIT ?`).all(ftsQuery, limit);
}

function branchSession(id, opts = {}) {
  const parent = loadSession(id);
  if (!parent) return null;
  const child = createSession(opts.title || `${parent.title} branch`, parent.provider, parent.model, {
    source: parent.source, profile: parent.profile, parentId: parent.id,
  });
  const through = Number.isInteger(opts.through) ? Math.max(0, opts.through) : parent.messages.length;
  return saveSession(child.id, parent.messages.slice(0, through), { title: child.title, provider: child.provider, model: child.model });
}

function closeSession(id, reason = 'closed') {
  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET ended_at=?,end_reason=?,updated_at=? WHERE id=?').run(now, reason, now, id);
  return loadSession(id);
}

function deleteSession(id) {
  if (!id) return { deleted: false, id };
  const session = loadSession(id);
  if (!session) return { deleted: false, id };
  // Close first (preserves audit trail in DB), then remove
  if (!session.endedAt) {
    closeSession(id, 'deleted');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM messages WHERE session_id=?').run(id);
    db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { deleted: true, id, title: session.title, messageCount: session.messageCount };
}

function renameSession(id, newTitle) {
  if (!id || !newTitle) return null;
  const session = loadSession(id);
  if (!session) return null;
  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET title=?,updated_at=? WHERE id=?').run(newTitle, now, id);
  return loadSession(id);
}

function archiveSession(id, reason = '') {
  if (!id) return { ok: false, error: 'no session id' };
  const session = loadSession(id);
  if (!session) return { ok: false, error: `Session '${id}' not found` };
  if (session.archived) return { ok: false, error: `Session '${id}' is already archived` };
  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET archived=1,archived_at=?,archived_reason=?,updated_at=? WHERE id=?').run(now, reason, now, id);
  return { ok: true, sessionId: id, archived_at: now };
}

function unarchiveSession(id) {
  if (!id) return { ok: false, error: 'no session id' };
  const session = loadSession(id);
  if (!session) return { ok: false, error: `Session '${id}' not found` };
  if (!session.archived) return { ok: false, error: `Session '${id}' is not archived` };
  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET archived=0,archived_at=NULL,archived_reason=NULL,updated_at=? WHERE id=?').run(now, id);
  return { ok: true, sessionId: id };
}

function migrateLegacy() {
  if (!fs.existsSync(LEGACY_DIR)) return { imported: 0 };
  let imported = 0;
  for (const file of fs.readdirSync(LEGACY_DIR).filter(name => /^session-.*\.json$/.test(name))) {
    try {
      const legacy = JSON.parse(fs.readFileSync(path.join(LEGACY_DIR, file), 'utf8'));
      if (!legacy.id || loadSession(legacy.id)) continue;
      createSession(legacy.title, legacy.provider, legacy.model, { id: legacy.id, createdAt: legacy.createdAt, updatedAt: legacy.updatedAt, source: 'legacy-json' });
      saveSession(legacy.id, legacy.messages || [], { title: legacy.title, provider: legacy.provider, model: legacy.model });
      imported++;
    } catch {}
  }
  return { imported };
}

/**
 * compressSession(id, keepRecent) — replace all but the N most-recent messages
 * with a single "[compressed]" placeholder. The first message is kept as
 * system context, the last N messages are kept verbatim, everything in between
 * is collapsed to one summary row. Returns { before, after, summaryRowId }.
 *
 * Real implementation: SQLite transaction, no mocks. The FTS5 triggers
 * automatically re-index the new content.
 */
function compressSession(id, keepRecent = 10) {
  const session = loadSession(id);
  if (!session) throw new Error(`session not found: ${id}`);

  // Snapshot all current messages
  const all = db.prepare(
    'SELECT ordinal, role, content, status, error, metadata, created_at FROM messages WHERE session_id=? ORDER BY ordinal ASC'
  ).all(id);
  const total = all.length;
  const wouldCollapse = total - 1 - keepRecent;
  if (wouldCollapse < 2) {
    return { before: total, after: total, summaryRowId: null,
             reason: wouldCollapse <= 0 ? 'nothing_to_compress' : 'too_few_to_compress' };
  }

  const first = all[0];
  const tail = all.slice(-keepRecent);
  const toCollapseCount = wouldCollapse;

  const tx = db.prepare('BEGIN'); tx.run();
  try {
    // Delete ALL messages for this session
    db.prepare('DELETE FROM messages WHERE session_id=?').run(id);

    // Re-insert: first (system context) + summary + tail
    const summaryContent = `[compressed] ${toCollapseCount} earlier message(s) collapsed to save context. Originals removed at ${new Date().toISOString()}.`;
    const summaryMetadata = JSON.stringify({ kind: 'compression', collapsed: toCollapseCount });
    const summaryCreatedAt = new Date().toISOString();

    const insert = db.prepare(`INSERT INTO messages
      (session_id, ordinal, role, content, status, error, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

    // ordinal 0: original first
    insert.run(id, 0, first.role, first.content, first.status, first.error,
               first.metadata, first.created_at);
    // ordinal 1: summary
    const summaryResult = insert.run(id, 1, 'system', summaryContent, null, null,
                                     summaryMetadata, summaryCreatedAt);
    // ordinal 2..N+1: tail
    tail.forEach((m, i) => {
      insert.run(id, 2 + i, m.role, m.content, m.status, m.error,
                 m.metadata, m.created_at);
    });

    // Bump session updated_at
    db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(summaryCreatedAt, id);

    db.prepare('COMMIT').run();
    return { before: total, after: 2 + tail.length,
             summaryRowId: Number(summaryResult.lastInsertRowid),
             collapsed: toCollapseCount };
  } catch (e) {
    db.prepare('ROLLBACK').run();
    throw e;
  }
}

// ---- Append-only message integrity layer (P0 2026-08-24) ----
// Canonical law: once a message is accepted it is never deleted/recreated.
// New messages are single-row INSERTs; streaming patches content in place.

function ensureIntegrityColumns() {
  const cols = db.prepare(`PRAGMA table_info(messages)`).all().map(c => c.name);
  if (!cols.includes('message_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN message_id TEXT');
  }
  if (!cols.includes('revision')) {
    db.exec('ALTER TABLE messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  }
  try { db.prepare('SELECT message_id FROM messages LIMIT 1').get(); } catch (_) { /* handled above */ }
}
ensureIntegrityColumns();

try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_msgid ON messages(session_id, message_id) WHERE message_id IS NOT NULL'); } catch (_) {}

let msgIdCounter = 0;
function genMessageId() {
  return `msg-${Date.now().toString(36)}-${(process.pid % 46656).toString(36)}-${(++msgIdCounter).toString(36)}`;
}

/**
 * appendMessage(sessionId, { role, content, messageId?, state?, status?, error?, metadata? })
 * Single-row INSERT inside BEGIN IMMEDIATE. Ordinal = MAX(ordinal)+1 computed
 * in-transaction so concurrent appends can never overwrite each other.
 * Returns the persisted row: { messageId, ordinal, role, content, revision, ... }
 */
function appendMessage(sessionId, msg = {}) {
  if (!sessionId) throw new Error('appendMessage: sessionId required');
  const role = msg.role || 'user';
  const content = String(msg.content ?? '');
  const messageId = msg.messageId || (role === 'assistant' ? null : genMessageId());
  // assistant turns get an id too — caller may pass one; else mint here
  const finalMsgId = messageId || genMessageId();
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      db.exec('BEGIN IMMEDIATE');
      const maxRow = db.prepare('SELECT COALESCE(MAX(ordinal), -1) AS m FROM messages WHERE session_id=?').get(sessionId);
      const ordinal = maxRow.m + 1;
      const now = new Date().toISOString();
      const meta = { ...(msg.metadata || {}) };
      delete meta.role; delete meta.content;
      if (msg.state) meta.state = msg.state;
      if (attempt > 1) meta.appendRetry = attempt;
      db.prepare(`INSERT INTO messages
        (session_id, ordinal, role, content, status, error, metadata, created_at, message_id, revision)
        VALUES (?,?,?,?,?,?,?,?,?,1)`).run(
          sessionId, ordinal, role, content,
          msg.status || (msg.state === 'streaming' ? 'streaming' : null),
          msg.error || null,
          Object.keys(meta).length ? JSON.stringify(meta) : null,
          msg.ts || now, finalMsgId);
      touchSession(sessionId, now);
      db.exec('COMMIT');
      return loadMessage(finalMsgId);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      // Unique violation on message_id → dedupe law: treat as already-persisted idempotent no-op
      if (String(e.message || '').includes('idx_messages_msgid')) {
        return loadMessage(finalMsgId);
      }
      if (attempt >= 3) throw e;
    }
  }
}

function touchSession(id, now) {
  const s = db.prepare('SELECT title FROM sessions WHERE id=?').get(id);
  if (!s) {
    createSession('Untitled', '', '', { id });
  }
  db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now, id);
}

function loadMessage(messageId) {
  const row = db.prepare('SELECT * FROM messages WHERE message_id=?').get(messageId);
  if (!row) return null;
  let metadata = {};
  try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch {}
  return {
    messageId: row.message_id, ordinal: row.ordinal, role: row.role,
    content: row.content, status: row.status, error: row.error,
    state: metadata.state || null, revision: row.revision,
    ...metadata, ts: row.created_at,
  };
}

/**
 * patchMessage(sessionId, messageId, patch) — merge-by-id patch of state fields.
 * NEVER deletes. Monotonic revision guard: rejects stale patches.
 * patch: { contentAppend?, content?, state?, status?, error?, revision? }
 * Returns updated message or null if not found / rejected as stale.
 */
function patchMessage(sessionId, messageId, patch = {}) {
  const row = db.prepare('SELECT * FROM messages WHERE session_id=? AND message_id=?').get(sessionId, messageId);
  if (!row) return null;
  const currentRev = row.revision || 1;
  // Monotonic revision: reject anything not strictly newer than current state
  if (patch.revision != null && Number(patch.revision) <= currentRev) return null; // stale update rejected
  db.exec('BEGIN IMMEDIATE');
  try {
    const nextRev = Math.max(currentRev, Number(patch.revision) || currentRev) + 1;
    let content = row.content;
    if (typeof patch.contentAppend === 'string') content += patch.contentAppend;
    else if (typeof patch.content === 'string') content = patch.content;
    let metadata = {};
    try { metadata = JSON.parse(row.metadata || '{}'); } catch {}
    if (patch.state) metadata.state = patch.state;
    db.prepare('UPDATE messages SET content=?, revision=?, status=COALESCE(?,status), error=COALESCE(?,error), metadata=? WHERE session_id=? AND message_id=?')
      .run(content, nextRev, patch.status || null, patch.error || null, JSON.stringify(metadata), sessionId, messageId);
    db.exec('COMMIT');
    return loadMessage(messageId);
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
}

/** Seal an assistant turn terminal state. Keeps card even on synthesis failure. */
function sealMessage(sessionId, messageId, { state = 'final', status = 'complete', error = null } = {}) {
  return patchMessage(sessionId, messageId, { state, status, error });
}

/** List canonical messages including ids/revision — the merge-safe transcript view. */
function listMessages(sessionId) {
  return db.prepare('SELECT message_id AS messageId, ordinal, role, content, status, error, revision, metadata, created_at AS ts FROM messages WHERE session_id=? ORDER BY ordinal').all(sessionId)
    .map(r => {
      let meta = {};
      try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch {}
      const { metadata: _drop, ...rest } = r;
      return { ...meta, ...rest }; // flattened like loadMessage; caller fields win over meta
    });
}

/** Explicit rewind support: delete only ordinals >= fromOrdinal (never earlier history). */
function truncateFromOrdinal(sessionId, fromOrdinal) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM messages WHERE session_id=? AND ordinal>=?').run(sessionId, fromOrdinal);
    touchSession(sessionId, new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
}

/** Metadata-only update (title/provider/model) without touching messages. */
function saveSessionMeta(sessionId, meta = {}) {
  const sets = [];
  const vals = [];
  for (const k of ['title', 'provider', 'model', 'source']) {
    if (meta[k] !== undefined) { sets.push(`${k}=?`); vals.push(meta[k]); }
  }
  if (!sets.length) return;
  sets.push('updated_at=?');
  vals.push(new Date().toISOString());
  vals.push(sessionId);
  db.prepare(`UPDATE sessions SET ${sets.join(',')} WHERE id=?`).run(...vals);
}



// Add archived columns to existing sessions table (no-op on new installs)
try {
  db.prepare('SELECT archived FROM sessions LIMIT 1').get();
} catch (_) {
  db.exec(`ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
  db.exec(`ALTER TABLE sessions ADD COLUMN archived_at TEXT`);
  db.exec(`ALTER TABLE sessions ADD COLUMN archived_reason TEXT`);
}

// BOOT-RACE FIX (crash-1787571537224 'migration is not defined'): an earlier
// revision declared `const migration = migrateLegacy()` in a statement that
// could be reordered/removed relative to module.exports during concurrent
// edits, leaving the exports initializer referencing an unbound identifier.
// Migration now runs lazily and idempotently — never at require-time — so a
// partial/circular require can never see an undefined binding.
let _migrationResult = null;
function migration() {
  if (!_migrationResult) _migrationResult = { ...migrateLegacy(), ranAt: new Date().toISOString() };
  return _migrationResult;
}

module.exports = { createSession, saveSession, loadSession, listSessions, searchSessions, branchSession, closeSession, deleteSession, renameSession, archiveSession, unarchiveSession, compressSession, generateId, migrateLegacy, migration, DB_PATH, appendMessage, patchMessage, sealMessage, loadMessage, listMessages, genMessageId, truncateFromOrdinal, saveSessionMeta };
