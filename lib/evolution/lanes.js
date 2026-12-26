'use strict';

/**
 * lib/evolution/lanes.js
 * ═════════════════════════
 * Four evolution lanes map debt-snapshot items → lane + lifecycle state machine.
 *
 *   MAINTENANCE            — fix staleness, failed calls, docs drift on EXISTING
 *                           integrations (skills/providers/tools).
 *   CAPABILITY_EXPANSION   — extend verified integrations with new capabilities
 *                           (debt item: orphaned skill with high confidence).
 *   SKILL_SYNTHESIS        — forge new skills from unrouted intents (skill-forge).
 *   AGENT_EVOLUTION        — propose new agent archetypes from failure clusters.
 *
 * Lifecycle (per lane item):
 *   DISCOVERED → RESEARCHED → PROPOSED → BUILDING → CANDIDATE → VERIFIED
 *             → PROMOTED → DEPRECATED → RETIRED
 *   (any state can → FAILED)
 *
 * Exposure rule: only VERIFIED or PROMOTED items are exposed to surfaces.
 * The exposeFilter helper is consumed by skill-registry enrichment.
 *
 * EVOLUTION_MANIFEST requirement: any lane job that wants to MODIFY code must
 * first write agent_work/evolution/EVOLUTION_MANIFEST-<id>.json with:
 *   { id, lane, targetFiles[], reason, rollbackCheckpointId, createdAt }
 * The job runner refuses to start without a valid manifest.
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_DIR = path.join(ROOT, 'agent_work', 'evolution');
const LANE_STATE_FILE = path.join(MANIFEST_DIR, 'lane-state.json');

const LANES = {
  MAINTENANCE: 'MAINTENANCE',
  CAPABILITY_EXPANSION: 'CAPABILITY_EXPANSION',
  SKILL_SYNTHESIS: 'SKILL_SYNTHESIS',
  AGENT_EVOLUTION: 'AGENT_EVOLUTION',
};

const STATES = [
  'DISCOVERED', 'RESEARCHED', 'PROPOSED', 'BUILDING',
  'CANDIDATE', 'VERIFIED', 'PROMOTED', 'DEPRECATED', 'RETIRED', 'FAILED',
];

// Valid forward transitions. Anything else is rejected.
const TRANSITIONS = {
  DISCOVERED:  new Set(['RESEARCHED', 'FAILED']),
  RESEARCHED:  new Set(['PROPOSED', 'FAILED']),
  PROPOSED:    new Set(['BUILDING', 'FAILED']),
  BUILDING:    new Set(['CANDIDATE', 'FAILED']),
  CANDIDATE:   new Set(['VERIFIED', 'FAILED']),
  VERIFIED:    new Set(['PROMOTED', 'DEPRECATED', 'FAILED']),
  PROMOTED:    new Set(['DEPRECATED']),
  DEPRECATED: new Set(['RETIRED']),
  RETIRED:     new Set(),
  FAILED:      new Set(['DISCOVERED']), // allow re-discovery from failure
};

// States visible to surfaces (expose filter).
const EXPOSED_STATES = new Set(['VERIFIED', 'PROMOTED']);

/**
 * Map a debt-snapshot item to a lane.
 * item.type: 'skill' | 'provider' | 'tool' | 'archetype'
 */
function laneForItem(item) {
  if (!item) return LANES.MAINTENANCE;
  if (item.type === 'archetype') return LANES.AGENT_EVOLUTION;
  if (item.type === 'skill' && item.debt && item.debt.unverified && !item.debt.orphaned) {
    return LANES.SKILL_SYNTHESIS;
  }
  // Orphaned or stale → maintenance by default.
  // High-score verified items → expand capabilities.
  if (item.score < 15 && !item.debt.unverified) return LANES.CAPABILITY_EXPANSION;
  return LANES.MAINTENANCE;
}

// ── Lane state store ─────────────────────────────────────────────────────────

function _loadState() {
  try {
    const raw = fs.readFileSync(LANE_STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.items === 'object') return parsed;
  } catch {}
  return { items: {}, savedAt: new Date().toISOString() };
}

function _saveState(state) {
  try {
    fs.mkdirSync(MANIFEST_DIR, { recursive: true });
    state.savedAt = new Date().toISOString();
    fs.writeFileSync(LANE_STATE_FILE, JSON.stringify(state, null, 2));
  } catch {}
}

function _ensureItem(state, integrationId, lane, type) {
  if (!state.items[integrationId]) {
    state.items[integrationId] = {
      integration_id: integrationId,
      lane,
      type,
      state: 'DISCOVERED',
      transitions: [{ from: null, to: 'DISCOVERED', at: new Date().toISOString() }],
    };
  }
  return state.items[integrationId];
}

/**
 * Transition an item to a new state. Validates the transition.
 * Returns { ok, integration_id, from, to } or { ok:false, error }.
 */
function transition(state, integrationId, newState, note) {
  const item = state.items[integrationId];
  if (!item) return { ok: false, error: 'item-not-found', integration_id: integrationId };
  if (!STATES.includes(newState)) return { ok: false, error: 'invalid-state', newState };
  const allowed = TRANSITIONS[item.state] || new Set();
  if (!allowed.has(newState)) {
    return { ok: false, error: 'invalid-transition', from: item.state, to: newState };
  }
  const from = item.state;
  item.state = newState;
  item.transitions.push({ from, to: newState, at: new Date().toISOString(), note: note || null });
  return { ok: true, integration_id: integrationId, from, to: newState };
}

/**
 * Discover items from a debt snapshot. Creates lane items in DISCOVERED state
 * for any integration not already tracked. Does NOT re-discover RETIRED items.
 */
function discoverFromSnapshot(snapshot) {
  const state = _loadState();
  const items = snapshot.items || [];
  let added = 0;
  for (const item of items) {
    const existing = state.items[item.integration_id];
    if (existing && existing.state === 'RETIRED') continue;
    if (existing) continue; // already tracked
    const lane = laneForItem(item);
    _ensureItem(state, item.integration_id, lane, item.type);
    added++;
  }
  _saveState(state);
  return { added, total: Object.keys(state.items).length };
}

// ── Expose filter ────────────────────────────────────────────────────────────

/**
 * Filter a list of lane items to only those that should be exposed to surfaces
 * (VERIFIED or PROMOTED only). Pure function — does not touch disk.
 */
function exposeFilter(items) {
  if (!Array.isArray(items)) return [];
  return items.filter(item => item && EXPOSED_STATES.has(item.state));
}

/** Convenience: return only exposed item ids. */
function exposedIds(state) {
  const items = state && state.items ? Object.values(state.items) : [];
  return exposeFilter(items).map(i => i.integration_id);
}

// ── EVOLUTION_MANIFEST enforcement ────────────────────────────────────────────

/**
 * Write a manifest for a code-modifying lane job.
 * manifest shape: { id, lane, targetFiles[], reason, rollbackCheckpointId }
 */
function writeManifest(manifest) {
  if (!manifest || !manifest.id || !Array.isArray(manifest.targetFiles) ||
      manifest.targetFiles.length === 0) {
    return { ok: false, error: 'manifest requires id + non-empty targetFiles' };
  }
  if (!manifest.rollbackCheckpointId) {
    return { ok: false, error: 'manifest requires rollbackCheckpointId (snapshot before code change)' };
  }
  const file = path.join(MANIFEST_DIR, `EVOLUTION_MANIFEST-${manifest.id}.json`);
  try {
    fs.mkdirSync(MANIFEST_DIR, { recursive: true });
    const record = {
      ...manifest,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(record, null, 2));
    return { ok: true, file, id: manifest.id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Validate that a manifest exists for the given job id. Job runner refuses
 * to start code-modifying work without a valid manifest.
 */
function requireManifest(jobId) {
  const file = path.join(MANIFEST_DIR, `EVOLUTION_MANIFEST-${jobId}.json`);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const m = JSON.parse(raw);
    if (!m.targetFiles || !m.rollbackCheckpointId) {
      return { ok: false, error: 'manifest missing required fields', file };
    }
    return { ok: true, manifest: m };
  } catch {
    return { ok: false, error: 'manifest not found', file };
  }
}

/**
 * Start a lane job. Refuses if manifest is required but missing.
 * opts: { id, lane, modifiesCode:boolean, targetFiles?, rollbackCheckpointId? }
 */
function startJob(opts) {
  if (!opts || !opts.id) return { ok: false, error: 'id required' };
  if (opts.modifiesCode) {
    if (!opts.targetFiles || !opts.targetFiles.length) {
      return { ok: false, error: 'code-modifying job requires targetFiles' };
    }
    const m = writeManifest({
      id: opts.id,
      lane: opts.lane,
      targetFiles: opts.targetFiles,
      reason: opts.reason || 'lane job',
      rollbackCheckpointId: opts.rollbackCheckpointId,
    });
    if (!m.ok) return m;
  }
  return { ok: true, id: opts.id, manifest: opts.modifiesCode ? requireManifest(opts.id).manifest : null };
}

module.exports = {
  LANES,
  STATES,
  EXPOSED_STATES,
  TRANSITIONS,
  laneForItem,
  transition,
  discoverFromSnapshot,
  exposeFilter,
  exposedIds,
  writeManifest,
  requireManifest,
  startJob,
  _loadState,
  _saveState,
  LANE_STATE_FILE,
};
