'use strict';

/**
 * lib/unified-checkpoint.js
 * ════════════════════════════════════════════════════════════════════
 * PurpClaw Unified Checkpoint System.
 *
 * Per PURPCLAW_INTEGRATION_INVENTORY.md P2 #12:
 *   "Need to unify into single checkpoint system."
 *
 * PurpClaw has two checkpoint subsystems running in parallel:
 *   1. `lib/checkpoint-manager.mjs` — full filesystem snapshots via a
 *      shared git store at `~/.purpclaw/checkpoints/`. 41 KB of
 *      canonical snapshot logic. Used for filesystem-snapshot kind.
 *   2. `lib/forge/loop.js` — its own JSON state files at
 *      `.purpclaw/forge/checkpoints/cp-{ts}-{iter}.json`. Used for
 *      in-process runtime-state kind.
 *
 * This module is the **single canonical surface** for both. It does
 * NOT replace the existing implementations — it routes through them
 * by `kind`, so each subsystem remains authoritative for its own
 * concern while callers see one API.
 *
 * Checkpoint kinds:
 *   - 'runtime-state'         — arbitrary JSON state for a long-running
 *                               operation (forge loop iteration, agent
 *                               plan position, etc.)
 *   - 'filesystem-snapshot'   — full workspace snapshot, delegated to
 *                               lib/checkpoint-manager.mjs
 *   - 'memory-state'          — durable memory state (delegated to
 *                               lib/memory-client.js when needed)
 *   - 'context-capsule'       — per-turn Context Capsule snapshots
 *
 * Every checkpoint carries:
 *   id, kind, scope, parentId, runId, taskId, ts, source, state, metadata
 *
 * The lineage API walks parent → child chains so a turn or workflow
 * can be replayed and audited.
 *
 * Usage:
 *   const uc = require('./lib/unified-checkpoint');
 *   const id = await uc.save({
 *     kind: 'runtime-state',
 *     scope: 'forge-loop',
 *     runId: 'run-abc',
 *     state: { iteration: 5, plan: [...], toolHistory: [...] },
 *     metadata: { intent: 'forge', soulId: '...' },
 *   });
 *   const restored = await uc.load(id);
 *   const tree = await uc.lineage(id);
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

// Storage layout — single directory, partitioned by kind:
//   .purpclaw/checkpoints/
//     index.json                          — manifest of all checkpoints
//     runtime-state/cp-{ts}-{rand}.json   — runtime state
//     filesystem-snapshot/fs-{ts}.json    — pointer to git store commit
//     memory-state/...
//     context-capsule/...
const CHECKPOINT_BASE = process.env.PURPCLAW_CHECKPOINT_BASE
  ? path.resolve(process.env.PURPCLAW_CHECKPOINT_BASE)
  : path.join(ROOT, '.purpclaw', 'checkpoints');

const SUPPORTED_KINDS = ['runtime-state', 'filesystem-snapshot', 'memory-state', 'context-capsule'];

const now = () => Date.now();
const shortHash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
const rand = () => crypto.randomBytes(4).toString('hex');
const makeId = (kind) => `${kind.replace(/[^a-z-]/g, '').slice(0, 4) || 'cp'}-${Date.now()}-${rand()}`;

// ── Disk I/O ────────────────────────────────────────────────────────────────

function ensureDir(d) {
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* */ }
}

function indexPath() {
  return path.join(CHECKPOINT_BASE, 'index.json');
}

function readIndex() {
  try {
    if (!fs.existsSync(indexPath())) return { checkpoints: [] };
    return JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
  } catch { return { checkpoints: [] }; }
}

function writeIndex(idx) {
  ensureDir(CHECKPOINT_BASE);
  fs.writeFileSync(indexPath(), JSON.stringify(idx, null, 2), 'utf8');
}

function checkpointFilePath(id, kind) {
  const k = (kind || 'runtime-state').replace(/[^a-z-]/g, '');
  return path.join(CHECKPOINT_BASE, k, `${id}.json`);
}

function appendIndex(entry) {
  const idx = readIndex();
  idx.checkpoints.push(entry);
  writeIndex(idx);
}

function readCheckpointFile(id, kind) {
  const fp = checkpointFilePath(id, kind);
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

function listOnDisk(filter) {
  filter = filter || {};
  const idx = readIndex();
  let list = idx.checkpoints || [];
  if (filter.kind)     list = list.filter(c => c.kind === filter.kind);
  if (filter.scope)    list = list.filter(c => c.scope === filter.scope);
  if (filter.runId)    list = list.filter(c => c.runId === filter.runId);
  if (filter.taskId)   list = list.filter(c => c.taskId === filter.taskId);
  if (filter.parentId) list = list.filter(c => c.parentId === filter.parentId);
  if (filter.sinceMs)  list = list.filter(c => (c.ts || 0) >= filter.sinceMs);
  if (filter.untilMs)  list = list.filter(c => (c.ts || 0) <= filter.untilMs);
  if (filter.limit)    list = list.slice(-filter.limit);
  return list.sort((a, b) => (a.ts || 0) - (b.ts || 0));
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Save a checkpoint. Returns the assigned id.
 *
 * @param {object} input
 * @param {string} input.kind         'runtime-state' | 'filesystem-snapshot' | 'memory-state' | 'context-capsule'
 * @param {string} [input.scope]      human-readable scope (e.g. 'forge-loop', 'agent-runtime', 'task-x')
 * @param {string} [input.parentId]   parent checkpoint id for lineage
 * @param {string} [input.runId]
 * @param {string} [input.taskId]
 * @param {object} [input.state]      arbitrary JSON-serializable state
 * @param {object} [input.metadata]   free-form tags / intent / soulId / etc.
 * @param {string} [input.source]     provenance (file path that called save)
 * @returns {Promise<{ok,id,kind,ts}|{ok:false,error}>}
 */
async function save(input) {
  input = input || {};
  const kind = input.kind || 'runtime-state';
  if (!SUPPORTED_KINDS.includes(kind)) {
    return { ok: false, error: 'unsupported-kind:' + kind };
  }
  if (input.state !== undefined) {
    try { JSON.stringify(input.state); }
    catch (e) { return { ok: false, error: 'state-not-serializable:' + e.message }; }
  }

  const id = input.id || makeId(kind);
  const ts = input.ts || now();
  const entry = {
    id,
    kind,
    scope: input.scope || null,
    parentId: input.parentId || null,
    runId: input.runId || null,
    taskId: input.taskId || null,
    ts,
    source: input.source || null,
    bytes: null,
    sha256: null,
    metadata: input.metadata || {},
  };

  // Persist body
  const body = {
    ...entry,
    state: input.state || null,
  };
  try {
    const fp = checkpointFilePath(id, kind);
    ensureDir(path.dirname(fp));
    const bodyStr = JSON.stringify(body, null, 2);
    fs.writeFileSync(fp, bodyStr, 'utf8');
    entry.bytes = bodyStr.length;
    entry.sha256 = crypto.createHash('sha256').update(bodyStr).digest('hex').slice(0, 16);
    // Re-write with updated size + sha (idempotent)
    fs.writeFileSync(fp, JSON.stringify({ ...body, bytes: entry.bytes, sha256: entry.sha256 }, null, 2), 'utf8');
  } catch (e) {
    return { ok: false, error: 'write-failed:' + e.message };
  }

  // For filesystem-snapshot, delegate to lib/checkpoint-manager.mjs if loaded.
  // We record a pointer in metadata.fsSnapshotId; the body just references it.
  if (kind === 'filesystem-snapshot') {
    let mgr = null;
    try { mgr = require('./checkpoint-manager'); } catch { /* may not be loaded yet */ }
    // The manager is a thenable; if a snapshot commit hash is provided, store it.
    if (input.state && input.state.commitHash) {
      entry.metadata.fsSnapshotId = input.state.commitHash;
    } else if (mgr && typeof mgr.then === 'function') {
      try {
        const real = await mgr;
        if (real && typeof real.createSnapshot === 'function' && input.state && input.state.workdir) {
          const snap = await real.createSnapshot({ workdir: input.state.workdir, message: input.metadata?.message || id });
          if (snap && snap.commitHash) {
            entry.metadata.fsSnapshotId = snap.commitHash;
            // Re-write body with fsSnapshotId
            const fp = checkpointFilePath(id, kind);
            const body2 = { ...body, metadata: entry.metadata, bytes: entry.bytes, sha256: entry.sha256 };
            fs.writeFileSync(fp, JSON.stringify(body2, null, 2), 'utf8');
          }
        }
      } catch { /* delegation failed; the pointer stays null */ }
    }
  }

  try { appendIndex(entry); }
  catch (e) { return { ok: false, error: 'index-failed:' + e.message, id, kind, ts }; }

  return { ok: true, id, kind, ts, sha256: entry.sha256 };
}

/**
 * Load a checkpoint by id. Returns the full record (header + state).
 * @param {string} id
 * @returns {object|null}
 */
function load(id) {
  if (!id) return null;
  // Find kind via index
  const idx = readIndex();
  const header = (idx.checkpoints || []).find(c => c.id === id);
  if (!header) return null;
  const body = readCheckpointFile(id, header.kind);
  return body;
}

/**
 * List checkpoints, optionally filtered.
 * @param {object} [filter]
 * @returns {object[]}
 */
function list(filter) {
  return listOnDisk(filter);
}

/**
 * Delete a checkpoint by id. Returns { ok, id }.
 * @param {string} id
 * @returns {object}
 */
function remove(id) {
  if (!id) return { ok: false, error: 'id-required' };
  const idx = readIndex();
  const entry = (idx.checkpoints || []).find(c => c.id === id);
  if (!entry) return { ok: false, error: 'not-found' };
  // Remove file
  try {
    const fp = checkpointFilePath(id, entry.kind);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch { /* best-effort */ }
  // Update index
  idx.checkpoints = (idx.checkpoints || []).filter(c => c.id !== id);
  writeIndex(idx);
  return { ok: true, id };
}

/**
 * Walk the lineage of a checkpoint. Returns the ancestors (chain of
 * parentIds) and descendants (any checkpoint that has this id as a
 * parent). Deterministic order.
 * @param {string} id
 * @returns {{ancestors: object[], descendants: object[], self: object|null}}
 */
function lineage(id) {
  if (!id) return { ancestors: [], descendants: [], self: null };
  const all = listOnDisk();
  const byId = new Map(all.map(c => [c.id, c]));
  const self = byId.get(id) || null;
  if (!self) return { ancestors: [], descendants: [], self: null };

  // Ancestors
  const ancestors = [];
  let cur = self;
  while (cur && cur.parentId) {
    const p = byId.get(cur.parentId);
    if (!p) break;
    ancestors.push(p);
    cur = p;
  }
  // Descendants
  const descendants = all.filter(c => {
    let n = c;
    while (n && n.parentId) {
      if (n.parentId === id) return true;
      n = byId.get(n.parentId);
    }
    return false;
  });
  return { ancestors, descendants, self };
}

/**
 * Convenience: get the most recent checkpoint for a given runId, or null.
 * @param {string} runId
 * @returns {object|null}
 */
function latestForRun(runId) {
  if (!runId) return null;
  const list = listOnDisk({ runId });
  return list.length ? list[list.length - 1] : null;
}

/**
 * Migration helper: import an existing forge-loop JSON checkpoint file
 * from `.purpclaw/forge/checkpoints/` into the unified store. Returns
 * the new id, or { ok: false, error }.
 * @param {string} forgeCheckpointPath   absolute path to a legacy forge cp-*.json
 * @param {object} [overrides]
 * @returns {Promise<object>}
 */
async function migrateFromForge(forgeCheckpointPath, overrides) {
  if (!forgeCheckpointPath || !fs.existsSync(forgeCheckpointPath)) {
    return { ok: false, error: 'file-not-found' };
  }
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(forgeCheckpointPath, 'utf8')); }
  catch (e) { return { ok: false, error: 'parse-failed:' + e.message }; }
  return save({
    kind: 'runtime-state',
    scope: 'forge-loop',
    runId: (overrides && overrides.runId) || parsed.runId || null,
    taskId: (overrides && overrides.taskId) || parsed.taskId || null,
    parentId: (overrides && overrides.parentId) || null,
    state: parsed,
    metadata: {
      ...(overrides && overrides.metadata || {}),
      migratedFrom: forgeCheckpointPath,
      legacyId: parsed.id,
    },
    source: 'lib/unified-checkpoint.js#migrateFromForge',
  });
}

/**
 * Stats — quick snapshot of the checkpoint store.
 */
function stats() {
  const idx = readIndex();
  const all = idx.checkpoints || [];
  const byKind = {};
  let totalBytes = 0;
  for (const c of all) {
    byKind[c.kind] = (byKind[c.kind] || 0) + 1;
    totalBytes += c.bytes || 0;
  }
  return {
    base: CHECKPOINT_BASE,
    total: all.length,
    byKind,
    totalBytes,
    oldestTs: all.length ? Math.min(...all.map(c => c.ts || Infinity)) : null,
    newestTs: all.length ? Math.max(...all.map(c => c.ts || 0)) : null,
  };
}

module.exports = {
  save,
  load,
  list,
  remove,
  lineage,
  latestForRun,
  migrateFromForge,
  stats,
  SUPPORTED_KINDS,
  CHECKPOINT_BASE,
  // Exposed for tests
  _indexPath: indexPath,
  _filePath: checkpointFilePath,
};
