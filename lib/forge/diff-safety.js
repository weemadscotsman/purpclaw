'use strict';

/**
 * lib/forge/diff-safety.js
 * ═════════════════════════════
 * Per-edit rollback registry.
 * Cursor Composer 2.5's safety model: every edit is a diff,
 * every diff can be rolled back individually.
 *
 * Stores: original content, diff, soul, timestamp, editId
 * Interface:
 *   applyEdit(filePath, newContent, soulId) → { editId, diff, filePath }
 *   rollback(editId)                       → { restored: filePath }
 *   rollbackAll(soulId, since)             → { restoredCount: n }
 *   getPending(soulId)                     → [edit records]
 *   accept(editId)                         → removes from registry (committed)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(ROOT, '.purpclaw', 'forge');
const REGISTRY_FILE = path.join(DATA_DIR, 'rollback-registry.jsonl');

// ── helpers ─────────────────────────────────────────────────────────────────

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function hashContent(content) {
  return crypto.createHash('sha256').update(content || '').digest('hex').slice(0, 16);
}

function createDiff(original, newContent) {
  // Simple line-by-line diff for now.
  // In production you'd use the 'diff' npm package.
  const orig = (original || '').split('\n');
  const neu = (newContent || '').split('\n');
  const edits = [];
  let i = 0;
  while (i < Math.max(orig.length, neu.length)) {
    if (orig[i] !== neu[i]) {
      edits.push({ op: 'replace', line: i + 1, from: orig[i] || '', to: neu[i] || '' });
    }
    i++;
  }
  // Add any trailing new lines
  if (neu.length > orig.length) {
    for (let j = orig.length; j < neu.length; j++) {
      edits.push({ op: 'add', line: j + 1, from: '', to: neu[j] });
    }
  }
  return { edits, originalLines: orig.length, newLines: neu.length };
}

function readRegistry() {
  ensureDir();
  if (!fs.existsSync(REGISTRY_FILE)) return [];
  const raw = fs.readFileSync(REGISTRY_FILE, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

function appendRecord(record) {
  ensureDir();
  fs.appendFileSync(REGISTRY_FILE, JSON.stringify(record) + '\n', 'utf8');
}

// ── public API ────────────────────────────────────────────────────────────────

/**
 * Apply an edit to a file, storing the original for rollback.
 * @param {string} filePath  Absolute or project-relative path.
 * @param {string} newContent  New file content.
 * @param {string} soulId  Soul performing the edit.
 * @returns {{ editId: string, diff: object, filePath: string, original: string }}
 */
async function applyEdit(filePath, newContent, soulId) {
  // Resolve relative to cwd
  const absPath = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(process.cwd(), filePath);

  let original = '';
  try { original = fs.readFileSync(absPath, 'utf8'); } catch { /* new file */ }

  const diff = createDiff(original, newContent);
  const editId = crypto.randomUUID();
  const record = {
    editId,
    file: absPath,
    soul: soulId,
    original,
    diff,
    contentHash: hashContent(original),
    newContentHash: hashContent(newContent),
    timestamp: Date.now(),
    status: 'pending', // pending | accepted | rolled_back
  };

  appendRecord(record);
  fs.writeFileSync(absPath, newContent, 'utf8');

  return { editId, diff, filePath: absPath, original };
}

/**
 * Roll back a single edit by editId.
 * @param {string} editId
 * @returns {{ restored: string, editId: string }}
 */
async function rollback(editId) {
  const records = readRegistry();
  const record = records.find(r => r.editId === editId && r.status === 'pending');
  if (!record) throw new Error(`Edit ${editId} not found or already committed/rolled back`);

  fs.writeFileSync(record.file, record.original, 'utf8');

  // Mark as rolled_back
  markStatus(editId, 'rolled_back');

  return { restored: record.file, editId };
}

/**
 * Roll back ALL pending edits by a soul, optionally since a timestamp.
 * @param {string} soulId
 * @param {number} since  Unix ms timestamp — only roll back edits before this time.
 * @returns {{ restoredCount: number, files: string[] }}
 */
async function rollbackAll(soulId, since = 0) {
  const records = readRegistry();
  const pending = records.filter(r =>
    r.soul === soulId &&
    r.status === 'pending' &&
    r.timestamp <= since
  );

  const files = [];
  for (const record of pending.reverse()) {
    fs.writeFileSync(record.file, record.original, 'utf8');
    markStatus(record.editId, 'rolled_back');
    files.push(record.file);
  }

  return { restoredCount: files.length, files: [...new Set(files)] };
}

/**
 * Accept an edit — remove from rollback registry without reverting.
 * @param {string} editId
 */
async function accept(editId) {
  markStatus(editId, 'accepted');
}

/**
 * Accept ALL pending edits by a soul.
 * @param {string} soulId
 * @returns {{ acceptedCount: number }}
 */
async function acceptAll(soulId) {
  const records = readRegistry();
  const pending = records.filter(r => r.soul === soulId && r.status === 'pending');
  for (const record of pending) {
    markStatus(record.editId, 'accepted');
  }
  return { acceptedCount: pending.length };
}

/**
 * Get all pending edits for a soul.
 * @param {string} soulId
 * @returns {Array}
 */
async function getPending(soulId) {
  const records = readRegistry();
  return records.filter(r => r.soul === soulId && r.status === 'pending');
}

/**
 * Get the full edit record by editId.
 * @param {string} editId
 * @returns {object|null}
 */
async function getEdit(editId) {
  const records = readRegistry();
  return records.find(r => r.editId === editId) || null;
}

// ── internal ────────────────────────────────────────────────────────────────

function markStatus(editId, status) {
  // Rewrite registry with updated status
  const records = readRegistry();
  const updated = records.map(r => r.editId === editId ? { ...r, status } : r);
  fs.writeFileSync(REGISTRY_FILE, updated.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

module.exports = {
  applyEdit,
  rollback,
  rollbackAll,
  accept,
  acceptAll,
  getPending,
  getEdit,
};
