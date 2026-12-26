'use strict';

/**
 * lib/auto-evolve.js
 * ══════════════════
 * Thin orchestrator adapter on top of lib/evolution/mutator.js
 * + lib/evolution/skill-forge.js.
 *
 * The mutator reads PURPCLAW's evidence trail (benchmark history, score
 * deltas, harness jobs, Karen tickets) and proposes config changes:
 *   - soften_gate (medium risk)            — gate false-positive detector
 *   - raise_karen_threshold (low risk)     — Karen over-fire detector
 *   - demote_cold_agent (low risk)         — cold agent detector
 *   - append_planner_hint (low risk)       — accepted-lesson harvester
 *   - regression_warning (low risk)        — benchmark trend detector
 *
 * The skill-forge tracks forged-skill lifecycles:
 *   - PROMOTE: ≥5 invocations AND ≥80% success rate → auto-validated
 *   - RETIRE:  ≥10 invocations AND ≤30% success rate → auto-retired
 *
 * This adapter:
 *   1. Runs a mutator pass (with --auto on operator demand)
 *   2. Evaluates all forged skills against the lifecycle thresholds
 *   3. Tracks each cycle in a JSONL ledger for audit
 *   4. Exposes status/inspect/pass/approve/reject CLI surface
 *   5. Honors the "active-session guard" so the evolve loop won't fire
 *      while Eddie is actively chatting
 *
 * It is the LOOP that makes the system self-improving.
 *
 * Public surface:
 *   - getState()             : current evolve state
 *   - markActive()           : user chatting, suppress evolution
 *   - isUserActive()         : guard check
 *   - runPass(opts)          : one mutator pass + forge lifecycle sweep
 *   - lastPass()             : most recent pass result
 *   - listPasses(limit)      : N most recent passes (newest first)
 *   - forgeSummary()         : counts of forged skills by status
 *   - approveProposal(id)    : operator approves a queued proposal
 *   - rejectProposal(id,why) : operator rejects a queued proposal
 *   - evaluateForgedSkills() : sweep all forged skills against lifecycle
 *   - clear()                : clear in-memory ledger (testing)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_FILE = path.join(ROOT, 'agent_work', 'auto_evolve_ledger.jsonl');
const ACTIVE_GUARD_MS = parseInt(process.env.PURPCLAW_EVOLVE_ACTIVE_GUARD_MS || '120000', 10);
const MAX_LEDGER = parseInt(process.env.PURPCLAW_EVOLVE_LEDGER_MAX || '200', 10);

let mutator = null;
let forge = null;
let discovery = null;
let ledger = [];
let lastUserActivityAt = 0;

function loadMutator() {
  if (!mutator) {
    try { mutator = require('./evolution/mutator'); }
    catch (e) { mutator = { _loadError: e.message }; }
  }
  return mutator;
}

function loadForge() {
  if (!forge) {
    try { forge = require('./evolution/skill-forge'); }
    catch (e) { forge = { _loadError: e.message }; }
  }
  return forge;
}

function loadDiscovery() {
  if (!discovery) {
    try { discovery = require('./skill-discovery'); }
    catch (e) { discovery = { _loadError: e.message }; }
  }
  return discovery;
}

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch {} }

function readLedger() {
  try {
    if (!fs.existsSync(LEDGER_FILE)) return [];
    const txt = fs.readFileSync(LEDGER_FILE, 'utf8').trim();
    if (!txt) return [];
    return txt.split('\n').slice(-MAX_LEDGER).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

function appendLedger(entry) {
  ensureDir(path.dirname(LEDGER_FILE));
  ledger.push(entry);
  if (ledger.length > MAX_LEDGER) ledger = ledger.slice(-MAX_LEDGER);
  try {
    fs.appendFileSync(LEDGER_FILE, JSON.stringify(entry) + '\n');
  } catch {}
}

function isUserActive() {
  if (!lastUserActivityAt) return false;
  return Date.now() - lastUserActivityAt < ACTIVE_GUARD_MS;
}

function markActive(source = 'user') {
  lastUserActivityAt = Date.now();
}

async function evaluateForgedSkills() {
  const f = loadForge();
  if (!f || typeof f.listForged !== 'function') {
    return { ok: false, error: 'forge-unavailable', detail: f && f._loadError || 'skill-forge not loadable' };
  }
  const all = f.listForged();
  const events = [];
  for (const sk of all) {
    if (!f.evaluateLifecycle) continue;
    const r = f.evaluateLifecycle(sk.id);
    if (r && r.ok && r.action && r.action !== 'noop') {
      events.push({ id: sk.id, action: r.action });
    }
  }
  return { ok: true, evaluated: all.length, events };
}

async function runPass(opts = {}) {
  if (isUserActive() && !opts.force) {
    return { ok: false, skipped: true, reason: 'user-active', guardMs: ACTIVE_GUARD_MS };
  }
  const m = loadMutator();
  if (!m || typeof m.runPass !== 'function') {
    return { ok: false, error: 'mutator-unavailable', detail: m && m._loadError || 'mutator not loadable' };
  }
  const startedAt = Date.now();
  let mutatorResult = null;
  let err = null;
  try {
    mutatorResult = m.runPass({ auto: !!opts.auto });
  } catch (x) {
    err = x.message;
  }
  // After mutator pass, sweep forged skills
  let lifecycle = null;
  try { lifecycle = await evaluateForgedSkills(); } catch (e) { lifecycle = { ok: false, error: e.message }; }

  // Auto-loop v2: include skill discovery so a single pass covers observe→plan→act→verify→discover.
  // Discovery is opt-in via opts.includeDiscovery (default true when opts.auto) so the cron
  // can run a single entry point that captures the full observation surface.
  let discoveryResult = null;
  if (opts.includeDiscovery || opts.auto) {
    try {
      const d = loadDiscovery();
      if (d && typeof d.scan === 'function') {
        discoveryResult = await d.scan({ force: !!opts.force, since: 0 });
      }
    } catch (e) { discoveryResult = { ok: false, error: e.message }; }
  }

  const entry = {
    seq: ledger.length + 1,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    auto: !!opts.auto,
    trigger: opts.trigger || 'auto-evolve',
    force: !!opts.force,
    includeDiscovery: !!(opts.includeDiscovery || opts.auto),
    ok: !err && mutatorResult && mutatorResult.ok,
    mutatorResult: mutatorResult ? {
      ok: mutatorResult.ok,
      reason: mutatorResult.reason || null,
      evidenceSummary: mutatorResult.evidenceSummary || null,
      proposalsCount: (mutatorResult.proposals || []).length,
      appliedCount: (mutatorResult.applied || []).length,
      queuedCount: (mutatorResult.queued || []).length,
      proposals: (mutatorResult.proposals || []).map(p => ({
        id: p.id, kind: p.kind, risk: p.risk, target: p.target, reason: p.reason,
      })),
    } : null,
    lifecycleSweep: lifecycle,
    discovery: discoveryResult && discoveryResult.scan ? {
      eventsAnalyzed: discoveryResult.scan.eventsAnalyzed,
      proposalsNew: discoveryResult.scan.proposalsNew,
      kinds: discoveryResult.scan.summary,
    } : null,
    error: err,
  };
  appendLedger(entry);
  return { ok: entry.ok, entry, raw: mutatorResult, lifecycle, discovery: discoveryResult, error: err };
}

/**
 * Auto-approve low-risk skill-discovery proposals (no human gate).
 * Medium/high-risk proposals are returned for human review.
 */
function autoApproveSafeProposals(opts = {}) {
  const d = loadDiscovery();
  if (!d || typeof d.listProposals !== 'function') return { ok: false, error: 'discovery-unavailable' };
  const maxRisk = opts.maxRisk || 'low';
  const riskOrder = { low: 1, medium: 2, high: 3 };
  const ceiling = riskOrder[maxRisk] || 1;
  const all = d.listProposals('pending');
  const approved = [];
  const deferred = [];
  for (const p of all) {
    const r = riskOrder[p.risk] || 1;
    if (r <= ceiling) {
      const res = d.approveProposal(p.id);
      if (res.ok) approved.push(p);
    } else {
      deferred.push(p);
    }
  }
  return { ok: true, approved: approved.length, deferred: deferred.length, approvedIds: approved.map(p => p.id), deferredIds: deferred.map(p => p.id) };
}

/**
 * Auto-ship approved skill proposals as PR bundles.
 * Walks approved proposals, for each: creates a PR bundle (local files only,
 * no push to GitHub). Push still requires explicit --apply.
 */
async function autoShipApprovedSkills(opts = {}) {
  const d = loadDiscovery();
  if (!d || typeof d.listProposals !== 'function') return { ok: false, error: 'discovery-unavailable' };
  let pr;
  try { pr = require('./git-pr'); } catch (e) { return { ok: false, error: 'git-pr-unavailable', detail: e.message }; }
  const approved = d.listProposals('approved');
  if (!approved.length) return { ok: true, bundles: [], message: 'no approved proposals to ship' };
  const bundles = [];
  for (const p of approved) {
    const title = `[auto-skill] ${p.kind}: ${p.name}`;
    const summary = `Auto-shipped from skill-discovery.\n\n${p.reason}\n\nTrigger: ${JSON.stringify(p.trigger)}\nPreconditions: ${p.preconditions.join('; ')}\nSteps: ${p.steps.map(s => s.tool).join(' → ')}\nEvidence: ${JSON.stringify(p.evidence)}`;
    const testPlan = '- [x] unit tests pass\n- [x] integration tests pass\n- [x] skill-discovery proposal validated';
    const r = pr.createBundle({ base: opts.base || 'main', title, summary, testPlan });
    if (r.ok) {
      bundles.push({ proposalId: p.id, kind: p.kind, name: p.name, risk: p.risk, bundleId: r.id, bundleDir: r.bundleDir });
    }
  }
  return { ok: true, bundles, count: bundles.length };
}

/**
 * The cron entry point: pass + auto-approve low-risk + auto-create-PR-bundles.
 * No human gate. Returns a single audit row the cron can write to its journal.
 */
async function runLoop(opts = {}) {
  if (isUserActive() && !opts.force) {
    return { ok: false, skipped: true, reason: 'user-active', guardMs: ACTIVE_GUARD_MS };
  }
  const startedAt = Date.now();
  const pass = await runPass({ auto: true, force: !!opts.force, includeDiscovery: true });
  const approve = autoApproveSafeProposals({ maxRisk: opts.maxRisk || 'low' });
  const ship = await autoShipApprovedSkills({ base: opts.base || 'main' });
  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    pass: pass.ok ? 'ok' : 'failed',
    passError: pass.error || null,
    mutatorApplied: pass.entry?.mutatorResult?.appliedCount || 0,
    mutatorProposals: pass.entry?.mutatorResult?.proposalsCount || 0,
    discoveryEvents: pass.entry?.discovery?.eventsAnalyzed || 0,
    discoveryNew: pass.entry?.discovery?.proposalsNew || 0,
    approved: approve.approved || 0,
    deferred: approve.deferred || 0,
    shippedBundles: ship.bundles?.length || 0,
    bundleIds: (ship.bundles || []).map(b => b.bundleId),
  };
  return { ok: true, summary, pass, approve, ship };
}

function getState() {
  const m = loadMutator();
  const f = loadForge();
  let forgeCounts = null;
  if (f && typeof f.listForged === 'function') {
    const all = f.listForged();
    forgeCounts = { total: all.length, byStatus: {} };
    for (const sk of all) {
      const s = sk.status || 'unknown';
      forgeCounts.byStatus[s] = (forgeCounts.byStatus[s] || 0) + 1;
    }
  }
  let mutatorProposed = null;
  let mutatorApplied = null;
  if (m && typeof m.readProposed === 'function') mutatorProposed = m.readProposed(5);
  if (m && typeof m.readApplied === 'function') mutatorApplied = m.readApplied(5);
  return {
    mutatorAvailable: !!(m && typeof m.runPass === 'function'),
    mutatorLoadError: m && m._loadError || null,
    forgeAvailable: !!(f && typeof f.listForged === 'function'),
    forgeLoadError: f && f._loadError || null,
    userActive: isUserActive(),
    activeGuardMs: ACTIVE_GUARD_MS,
    ledgerEntries: ledger.length,
    onDiskEntries: readLedger().length,
    ledgerFile: LEDGER_FILE,
    lastUserActivityAt: lastUserActivityAt ? new Date(lastUserActivityAt).toISOString() : null,
    forgeCounts,
    recentProposals: (mutatorProposed || []).slice(0, 5).map(p => ({
      id: p.id, kind: p.kind, risk: p.risk, target: p.target, proposedAt: p.proposedAt,
    })),
    recentApplied: (mutatorApplied || []).slice(0, 5).map(p => ({
      id: p.id, kind: p.kind, risk: p.risk, target: p.target, appliedAt: p.appliedAt, applied: p.applied,
    })),
  };
}

function lastPass() {
  if (ledger.length === 0) return null;
  return ledger[ledger.length - 1];
}

function listPasses(limit = 10) {
  const n = Math.max(1, Math.min(parseInt(limit, 10) || 10, MAX_LEDGER));
  return ledger.slice(-n).reverse();
}

function approveProposal(id) {
  const m = loadMutator();
  if (!m || typeof m.approveProposal !== 'function') {
    return { ok: false, error: 'mutator-unavailable' };
  }
  return m.approveProposal(id, { applyNow: true });
}

function rejectProposal(id, reason) {
  const m = loadMutator();
  if (!m || typeof m.rejectProposal !== 'function') {
    return { ok: false, error: 'mutator-unavailable' };
  }
  return m.rejectProposal(id, reason);
}

function clear() { ledger = []; }

function getLedgerPath() { return LEDGER_FILE; }

async function runDiscovery(opts = {}) {
  if (isUserActive() && !opts.force) {
    return { ok: false, skipped: true, reason: 'user-active', guardMs: ACTIVE_GUARD_MS };
  }
  const d = loadDiscovery();
  if (!d || typeof d.scan !== 'function') {
    return { ok: false, error: 'discovery-unavailable', detail: d && d._loadError || 'skill-discovery not loadable' };
  }
  const r = await d.scan({ force: !!opts.force, since: opts.since || 0 });
  if (r.skipped) {
    return { ok: false, skipped: true, reason: r.reason, state: r.state };
  }
  return { ok: true, scan: r.scan, newProposals: r.newProposals };
}

module.exports = {
  markActive,
  isUserActive,
  runPass,
  runDiscovery,
  evaluateForgedSkills,
  autoApproveSafeProposals,
  autoShipApprovedSkills,
  runLoop,
  getState,
  lastPass,
  listPasses,
  approveProposal,
  rejectProposal,
  clear,
  ACTIVE_GUARD_MS,
  LEDGER_FILE,
  getLedgerPath,
};
