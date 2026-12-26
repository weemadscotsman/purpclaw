'use strict';

/**
 * lib/evolution/capability-debt.js
 * ═══════════════════════════════════
 * Computes a Capability Debt snapshot across all integrations:
 *   - skills (skill-registry)
 *   - providers (provider-health + freshness store)
 *   - tools
 *
 * Per-item debt score (0..100, higher = more debt / more urgent):
 *   stalenessDays         × 2     — days since last_verified_call (cap 30)
 *   failedCallCount       × 3     — from provider-health counters
 *   docsDrift             × 5     — DOCS_NEWER_THAN_IMPLEMENTATION signal count
 *   unverified            10      — last_verified_call null (flat penalty)
 *   orphaned              8      — no invocations in evolution-log/llm-ledger
 *   deprecatedApis        × 8     — ENDPOINT_DEPRECATED signal count
 *   unusedTools           × 4     — tool never invoked in ledger
 *
 * Output: ranked list (highest debt first). Persisted to
 *   agent_work/evolution/capability-debt.json
 *
 * The idle evolution loop consumes the top-N items as work candidates.
 */

const fs   = require('fs');
const path = require('path');

const freshness = require('./freshness');
const skillRegistry = require('../skill-registry');
const providerHealth = require('../provider-health');

const ROOT = path.resolve(__dirname, '..', '..');
const SNAPSHOT_FILE = path.join(ROOT, 'agent_work', 'evolution', 'capability-debt.json');
const LEDGER_FILE  = path.join(ROOT, 'agent_work', 'llm-ledger.jsonl');
const LOG_FILE     = path.join(ROOT, 'agent_work', 'evolution-log.jsonl');

const STALENESS_CAP_DAYS = 30;

function _ensureDir() {
  try { fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true }); } catch {}
}

/** Read set of integration_ids that have been invoked in the ledger/log. */
function _invokedIds() {
  const ids = new Set();
  for (const file of [LEDGER_FILE, LOG_FILE]) {
    try {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      for (const line of lines.slice(-200)) {
        try {
          const obj = JSON.parse(line);
          if (obj.integrationId) ids.add(obj.integrationId);
          if (obj.provider) ids.add(obj.provider);
          if (obj.skill) ids.add(obj.skill);
          if (obj.topic) ids.add(obj.topic);
        } catch {}
      }
    } catch {}
  }
  return ids;
}

/** Count failed calls for a provider id from provider-health snapshot. */
function _failedCallCount(providerId, healthSnap) {
  const rec = healthSnap && healthSnap[providerId];
  if (!rec) return 0;
  // Count any non-ONLINE/UNKNOWN as a failure footprint.
  const failStates = new Set(['DEGRADED', 'RATE_LIMITED', 'AUTH_REQUIRED', 'QUOTA_EXHAUSTED', 'OFFLINE']);
  return failStates.has(rec.state) ? 1 : 0;
}

/**
 * Compute the debt snapshot over the live system.
 * @param {object} opts { skills?, healthSnapshot?, freshnessStore? }
 * @returns {object} { computedAt, totalScore, items: [{integration_id, type, score, signals, debt}] }
 */
function computeDebtSnapshot(opts = {}) {
  const skills = opts.skills || skillRegistry.discover(ROOT);
  const healthSnap = opts.healthSnapshot || providerHealth.snapshot();
  const fstore = opts.freshnessStore || freshness.load();
  const invoked = _invokedIds();

  const items = [];

  // ── Skills ──────────────────────────────────────────────────────────────────
  for (const skill of skills) {
    const id = skill.name;
    const entry = freshness.getEntry(fstore, id);
    const signals = entry ? freshness.driftSignals(entry, null) : [];
    let score = 0;
    const debt = {};

    // staleness
    if (entry && entry.last_verified_call) {
      const days = Math.min(STALENESS_CAP_DAYS,
        (Date.now() - Date.parse(entry.last_verified_call)) / (24 * 60 * 60 * 1000));
      debt.stalenessDays = Math.round(days);
      score += days * 2;
    } else {
      debt.stalenessDays = null;
      // unverified
      score += 10;
      debt.unverified = true;
    }

    // docs drift
    const docsDrift = signals.filter(s => s.type === 'DOCS_NEWER_THAN_IMPLEMENTATION').length;
    if (docsDrift) { score += docsDrift * 5; debt.docsDrift = docsDrift; }

    // deprecated
    const deps = signals.filter(s => s.type === 'ENDPOINT_DEPRECATED').length;
    if (deps) { score += deps * 8; debt.deprecatedApis = deps; }

    // orphaned
    if (!invoked.has(id)) {
      score += 8;
      debt.orphaned = true;
    }

    items.push({
      integration_id: id,
      type: 'skill',
      score: Math.round(score),
      signals: signals.map(s => s.type),
      debt,
      source: skill.source || 'disk',
    });
  }

  // ── Providers ─────────────────────────────────────────────────────────────────
  for (const providerId of Object.keys(healthSnap)) {
    const entry = freshness.getEntry(fstore, providerId);
    const failedCalls = _failedCallCount(providerId, healthSnap);
    let score = 0;
    const debt = {};

    if (entry && entry.last_verified_call) {
      const days = Math.min(STALENESS_CAP_DAYS,
        (Date.now() - Date.parse(entry.last_verified_call)) / (24 * 60 * 60 * 1000));
      debt.stalenessDays = Math.round(days);
      score += days * 2;
    } else {
      score += 10;
      debt.unverified = true;
    }

    if (failedCalls) { score += failedCalls * 3; debt.failedCallCount = failedCalls; }

    if (!invoked.has(providerId)) {
      score += 8;
      debt.orphaned = true;
    }

    items.push({
      integration_id: providerId,
      type: 'provider',
      score: Math.round(score),
      signals: [],
      debt,
    });
  }

  // ── Tools ────────────────────────────────────────────────────────────────────
  try {
    const tools = require('../tools').list();
    for (const tool of tools) {
      const id = tool.name || tool.id || String(tool);
      if (invoked.has(id)) continue;
      items.push({
        integration_id: id,
        type: 'tool',
        score: 4, // unused tool flat
        signals: [],
        debt: { unused: true },
      });
    }
  } catch {}

  // Rank: highest score first
  items.sort((a, b) => b.score - a.score);
  const totalScore = items.reduce((s, i) => s + i.score, 0);

  const snapshot = {
    computedAt: new Date().toISOString(),
    totalScore,
    itemCount: items.length,
    items,
  };

  return snapshot;
}

/** Persist a debt snapshot to disk. */
function persistSnapshot(snapshot) {
  _ensureDir();
  try { fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2)); } catch {}
}

/** Load the last persisted snapshot, or null. */
function loadSnapshot() {
  try { return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8')); } catch { return null; }
}

module.exports = {
  SNAPSHOT_FILE,
  computeDebtSnapshot,
  persistSnapshot,
  loadSnapshot,
};
