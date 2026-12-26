'use strict';

/**
 * SPEC-012: Persistent Sessions
 *
 * Session suspension and resume. Branching without destroying parent.
 * Storage: .purpclaw/sessions/{sessionId}/meta.json
 */

const fs   = require('fs');
const path = require('path');

const ROOT = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW';
const DIR  = path.join(ROOT, '.purpclaw', 'sessions');

function safeMkdir(sessionId) {
  fs.mkdirSync(path.join(DIR, sessionId), { recursive: true });
}

function metaPath(sessionId) {
  return path.join(DIR, sessionId, 'meta.json');
}

function loadMeta(sessionId) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(sessionId), 'utf8'));
  } catch {
    return null;
  }
}

function saveMeta(sessionId, meta) {
  safeMkdir(sessionId);
  meta.updatedAt = new Date().toISOString();
  fs.writeFileSync(metaPath(sessionId), JSON.stringify(meta, null, 2));
  return meta;
}

/**
 * Suspend a session.
 * @param {string} sessionId
 * @returns {{ checkpointId, suspendedAt, status: 'suspended' }}
 */
function suspend(sessionId) {
  const existing = loadMeta(sessionId) || { id: sessionId };
  const checkpointId = 'suspend-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const updated = {
    ...existing,
    id: sessionId,
    status: 'suspended',
    suspendedAt: new Date().toISOString(),
    checkpointId,
    lastActive: new Date().toISOString(),
  };
  saveMeta(sessionId, updated);
  return { checkpointId, suspendedAt: updated.suspendedAt, status: 'suspended' };
}

/**
 * Resume a suspended session.
 * @param {string} sessionId
 * @returns {{ sessionId, status: 'active' } | null}
 */
function resume(sessionId) {
  const existing = loadMeta(sessionId);
  if (!existing) return null;
  const updated = {
    ...existing,
    status: 'active',
    resumedAt: new Date().toISOString(),
    lastActive: new Date().toISOString(),
    // Clear suspension markers
    suspendedAt: null,
  };
  saveMeta(sessionId, updated);
  return { sessionId, status: 'active', resumedAt: updated.resumedAt };
}

/**
 * Fork a session — creates a branch without destroying parent.
 * @param {string} parentId
 * @returns {{ branchId, parentId, status: 'active' }}
 */
function fork(parentId) {
  const branchId = parentId + '-fork-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const parent = loadMeta(parentId) || { id: parentId };
  const branch = {
    ...parent,
    id: branchId,
    parentId,
    branchId,
    status: 'active',
    createdAt: new Date().toISOString(),
    lastActive: new Date().toISOString(),
  };
  // Save branch
  safeMkdir(branchId);
  fs.writeFileSync(metaPath(branchId), JSON.stringify(branch, null, 2));
  // Mark parent as branched
  saveMeta(parentId, { ...parent, status: 'branched', branchedAt: new Date().toISOString() });
  return { branchId, parentId, status: 'active' };
}

/**
 * Archive a session.
 */
function archive(sessionId) {
  const existing = loadMeta(sessionId);
  if (!existing) return null;
  const updated = { ...existing, status: 'archived', archivedAt: new Date().toISOString() };
  saveMeta(sessionId, updated);
  return updated;
}

/**
 * Get session status.
 */
function status(sessionId) {
  const m = loadMeta(sessionId);
  if (!m) return null;
  return {
    id: m.id,
    status: m.status,
    parentId: m.parentId || null,
    branchId: m.branchId || null,
    createdAt: m.createdAt,
    lastActive: m.lastActive || null,
    checkpointId: m.checkpointId || null,
    suspendedAt: m.suspendedAt || null,
    archivedAt: m.archivedAt || null,
  };
}

/**
 * List all sessions.
 */
function list() {
  try {
    return fs.readdirSync(DIR)
      .filter(n => !n.startsWith('.'))
      .map(id => status(id))
      .filter(Boolean)
      .sort((a, b) => (b.lastActive || '').localeCompare(a.lastActive || ''));
  } catch {
    return [];
  }
}

module.exports = { suspend, resume, fork, archive, status, list, DIR };
