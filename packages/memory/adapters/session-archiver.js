'use strict';

/**
 * packages/memory/adapters/session-archiver.js — Session archive / unarchive / delete / fork
 *
 * Ports missing Codex session management commands.
 *
 * archive:   mark session as archived (set expiry to now, move to archive dir)
 * unarchive: restore archived session back to active
 * delete:    permanently delete session files
 * fork:      copy session to a new ID (start fresh branch)
 * list:      list all sessions (active + archived)
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const PURP_DIR = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const SESSIONS_DIR = path.join(PURP_DIR, 'sessions');
const ARCHIVE_DIR  = path.join(PURP_DIR, 'sessions-archive');

const ACTIVE_EXPIRY_DAYS = 30;
const ARCHIVE_EXPIRY_DAYS = 90;

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function sessionDir(sessionId) {
  return path.join(SESSIONS_DIR, sessionId);
}

function archiveDir(sessionId) {
  return path.join(ARCHIVE_DIR, sessionId);
}

function isArchived(sessionId) {
  return fs.existsSync(archiveDir(sessionId));
}

function isActive(sessionId) {
  return fs.existsSync(sessionDir(sessionId));
}

function readMeta(sessionId, archive = false) {
  const dir = archive ? archiveDir(sessionId) : sessionDir(sessionId);
  const metaFile = path.join(dir, 'meta.json');
  if (!fs.existsSync(metaFile)) return null;
  try { return JSON.parse(fs.readFileSync(metaFile, 'utf8')); }
  catch { return null; }
}

function writeMeta(sessionId, meta, archive = false) {
  const dir = archive ? archiveDir(sessionId) : sessionDir(sessionId);
  ensureDir(dir);
  const metaFile = path.join(dir, 'meta.json');
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2), { mode: 0o600 });
}

function generateId() {
  return crypto.randomUUID();
}

// ── Archive ────────────────────────────────────────────────────────────────────

/**
 * Archive a session: moves from sessions/ to sessions-archive/, sets archived flag.
 */
function archiveSession(sessionId, reason = '') {
  const src = sessionDir(sessionId);
  const dst = archiveDir(sessionId);

  if (!fs.existsSync(src)) {
    return { ok: false, error: `Session '${sessionId}' not found` };
  }

  if (isArchived(sessionId)) {
    return { ok: false, error: `Session '${sessionId}' is already archived` };
  }

  // Read meta before moving
  const meta = readMeta(sessionId) || {};
  meta.archived = true;
  meta.archived_at = new Date().toISOString();
  meta.archived_reason = reason;

  ensureDir(dst);
  // Move all files
  try {
    for (const file of fs.readdirSync(src)) {
      fs.renameSync(path.join(src, file), path.join(dst, file));
    }
    fs.rmdirSync(src);
  } catch (e) {
    // Cross-device or locked — copy+delete
    copyDir(src, dst);
    deleteDir(src);
  }

  writeMeta(sessionId, meta, true);
  return { ok: true, sessionId, archived_at: meta.archived_at };
}

// ── Unarchive ─────────────────────────────────────────────────────────────────

/**
 * Restore an archived session back to active.
 */
function unarchiveSession(sessionId) {
  const src = archiveDir(sessionId);
  const dst = sessionDir(sessionId);

  if (!fs.existsSync(src)) {
    return { ok: false, error: `Archived session '${sessionId}' not found` };
  }

  if (isActive(sessionId)) {
    return { ok: false, error: `Session '${sessionId}' is already active` };
  }

  const meta = readMeta(sessionId, true) || {};
  delete meta.archived;
  delete meta.archived_at;
  delete meta.archived_reason;

  ensureDir(dst);
  try {
    copyDir(src, dst);
    deleteDir(src);
  } catch (e) {
    return { ok: false, error: `Restore failed: ${e.message}` };
  }

  writeMeta(sessionId, meta, false);
  return { ok: true, sessionId };
}

// ── Delete ─────────────────────────────────────────────────────────────────────

/**
 * Permanently delete a session (active or archived).
 */
function deleteSession(sessionId, force = false) {
  const active = sessionDir(sessionId);
  const archived = archiveDir(sessionId);

  if (!fs.existsSync(active) && !fs.existsSync(archived)) {
    return { ok: false, error: `Session '${sessionId}' not found` };
  }

  const meta = readMeta(sessionId, isArchived(sessionId)) || {};
  const isImportant = meta.pinned || meta.important;

  if (isImportant && !force) {
    return {
      ok: false,
      error: `Session '${sessionId}' is pinned. Use --force to delete anyway.`,
    };
  }

  try {
    if (fs.existsSync(active)) deleteDir(active);
    if (fs.existsSync(archived)) deleteDir(archived);
  } catch (e) {
    return { ok: false, error: `Delete failed: ${e.message}` };
  }

  return { ok: true, sessionId, deleted: true };
}

// ── Fork ───────────────────────────────────────────────────────────────────────

/**
 * Fork a session: copy all files to a new session ID.
 */
function forkSession(sourceId, newLabel = '') {
  const src = sessionDir(sourceId);
  const isSrcArchived = isArchived(sourceId);
  const srcDir = isSrcArchived ? archiveDir(sourceId) : src;

  if (!fs.existsSync(srcDir)) {
    return { ok: false, error: `Session '${sourceId}' not found` };
  }

  const newId = generateId();
  const dst = sessionDir(newId);

  ensureDir(dst);
  try {
    copyDir(srcDir, dst);
  } catch (e) {
    return { ok: false, error: `Fork failed: ${e.message}` };
  }

  const meta = readMeta(sourceId, isSrcArchived) || {};
  delete meta.archived;
  delete meta.archived_at;
  delete meta.archived_reason;
  meta.forked_from = sourceId;
  meta.forked_at = new Date().toISOString();
  if (newLabel) meta.label = newLabel;
  meta.created_at = new Date().toISOString();

  writeMeta(newId, meta, false);
  return { ok: true, original: sourceId, fork_id: newId, label: newLabel || meta.label };
}

// ── List ───────────────────────────────────────────────────────────────────────

/**
 * List all sessions (active + archived) with status.
 */
function listSessions(opts = {}) {
  const { includeArchived = true, limit = 50, sort = 'modified' } = opts;

  const active = fs.existsSync(SESSIONS_DIR)
    ? fs.readdirSync(SESSIONS_DIR).filter(f => {
        try { return fs.statSync(path.join(SESSIONS_DIR, f)).isDirectory(); }
        catch { return false; }
      })
    : [];

  const archived = includeArchived && fs.existsSync(ARCHIVE_DIR)
    ? fs.readdirSync(ARCHIVE_DIR).filter(f => {
        try { return fs.statSync(path.join(ARCHIVE_DIR, f)).isDirectory(); }
        catch { return false; }
      })
    : [];

  const rows = [];

  for (const id of active) {
    const meta = readMeta(id) || {};
    const dir = sessionDir(id);
    let modified;
    try {
      const files = fs.readdirSync(dir);
      modified = files.length
        ? fs.statSync(path.join(dir, files[0])).mtime
        : new Date();
    } catch { modified = new Date(); }

    rows.push({ id, active: true, archived: false, meta, modified });
  }

  for (const id of archived) {
    if (active.includes(id)) continue; // skip if exists in both
    const meta = readMeta(id, true) || {};
    const dir = archiveDir(id);
    let modified;
    try {
      const files = fs.readdirSync(dir);
      modified = files.length
        ? fs.statSync(path.join(dir, files[0])).mtime
        : new Date();
    } catch { modified = new Date(); }

    rows.push({ id, active: false, archived: true, meta, modified });
  }

  // Sort
  rows.sort((a, b) => {
    if (sort === 'modified') return b.modified - a.modified;
    if (sort === 'created') return (b.meta.created_at || 0).localeCompare(a.meta.created_at || 0);
    return 0;
  });

  return rows.slice(0, limit);
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function copyDir(src, dst) {
  ensureDir(dst);
  for (const file of fs.readdirSync(src)) {
    const srcFile = path.join(src, file);
    const dstFile = path.join(dst, file);
    const stat = fs.statSync(srcFile);
    if (stat.isDirectory()) {
      copyDir(srcFile, dstFile);
    } else {
      fs.copyFileSync(srcFile, dstFile);
    }
  }
}

function deleteDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const file of fs.readdirSync(dir)) {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) deleteDir(full);
    else fs.unlinkSync(full);
  }
  fs.rmdirSync(dir);
}

// ── CLI helpers ───────────────────────────────────────────────────────────────

function cliList(args) {
  const sessions = listSessions({ includeArchived: true });
  if (!sessions.length) {
    console.log('\nNo sessions found.\n');
    return;
  }
  console.log(`\n${sessions.length} session(s):\n`);
  for (const s of sessions) {
    const icon  = s.archived ? '📦' : '🟢';
    const label = s.meta.label || s.meta.topic || s.id;
    const age   = ageString(s.modified);
    const from  = s.meta.forked_from ? ` [forked from ${s.meta.forked_from.substring(0, 8)}]` : '';
    const pin   = s.meta.pinned ? ' 📌' : '';
    console.log(`  ${icon} ${s.id.substring(0, 8)}…  ${label}${pin}${from}  ${age}`);
  }
  console.log('');
}

function ageString(date) {
  const secs = Math.round((Date.now() - new Date(date).getTime()) / 1000);
  if (secs < 60)   return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs/60)}m ago`;
  if (secs < 86400) return `${Math.round(secs/3600)}h ago`;
  return `${Math.round(secs/86400)}d ago`;
}

module.exports = {
  archiveSession,
  unarchiveSession,
  deleteSession,
  forkSession,
  listSessions,
  SESSIONS_DIR,
  ARCHIVE_DIR,
};
