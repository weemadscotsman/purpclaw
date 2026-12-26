'use strict';
/**
 * lib/missions.js — durable record of what PurpClaw actually did.
 *
 * Missions lived only in an in-process Map, so a restart erased the operating
 * history entirely — an awkward property for a system with a seven-layer memory
 * spine. Each completed turn is appended here as one JSONL line.
 *
 * This is a LEDGER, not a second source of truth: it records what happened
 * (envelope, tool calls, approvals, déjà vu matches, result), and never
 * duplicates state that a registry already owns. Agent rosters, tool
 * definitions and memory atoms stay where they live; a mission only references
 * them.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const INSTANCE = require('./instance-state');
const DATA = INSTANCE.STATE_DIR;
const FILE = path.join(DATA, 'missions.jsonl');
const MAX = Number(process.env.PURPCLAW_MISSIONS_MAX || 5000);

// Lazy-loaded Accuracy Fish pipeline. When a mission records a `result`,
// fish audits the claim in that result. If the result contains unsupported
// overclaim (security, production-ready, all/every), the mission is recorded
// as 'unverified' instead of 'complete' so the truth dashboard sees the gap.
const fishAudit = (() => {
  try { return require('./accuracy-fish-pipeline'); } catch { return null; }
})();

// Lazy-loaded healing. When a mission fails, optionally dispatch a guided
// recovery proposal so the operator gets a real diagnostic instead of a
// silence. Best-effort: failure to heal must never fail the record() call.
const HEAL = (() => { try { return require('./commands/heal'); } catch { return null; } })();
const BUGHUNT = (() => { try { return require('./commands/bughunt'); } catch { return null; } })();

// Lazy-loaded training buffer — captures proven mission trajectories
// (those that pass fish audit AND had successful tool calls) for later
// training/export. Best-effort: never blocks record().
const TRAINING_BUFFER = (() => {
  try {
    const TB = require('./training-buffer');
    const tb = new TB.TrainingBuffer();
    tb.ensure?.(); // create today's dir if missing
    return tb;
  } catch { return null; }
})();

function auditMissionResult(result, evidence) {
  if (!fishAudit) return { ok: true, skipped: true };
  const text = String(result || '');
  if (!text || text.length < 20) return { ok: true, skipped: true };
  try {
    const audit = fishAudit.audit(text, { evidence: evidence || {} });
    // Map audit's releaseReady to the ok field consumers expect.
    return { ok: audit.releaseReady === true, ...audit };
  } catch (e) {
    return { ok: true, error: e.message };
  }
}

async function proposeFailureRecovery(m) {
  // Only propose when something actually failed. Never block record().
  const errStr = String(m.error || '');
  if (!errStr && !(m.toolCalls || []).some(t => t && t.ok === false)) return null;
  if (!HEAL && !BUGHUNT) return null;
  const out = { proposed: false, source: null, hint: null };
  try {
    if (HEAL) {
      // Heal.run takes (args, ctx). Best-effort: don't await long.
      const r = await Promise.race([
        HEAL.run({ fromMissionFailure: true, err: errStr.slice(0, 200) }, { project: m.project }),
        new Promise(res => setTimeout(() => res(null), 1500)),
      ]);
      if (r && r.ok !== false) {
        out.proposed = true;
        out.source = 'heal';
        out.hint = typeof r === 'string' ? r.slice(0, 300) : (r.hint || r.message || JSON.stringify(r).slice(0, 300));
      }
    }
  } catch (e) { out.healError = e.message; }
  return out;
}

// Fire-and-forget heal dispatch — caller doesn't await. Bounded by a 1.5s
// race in proposeFailureRecovery, so record() never waits on recovery.
function dispatchHealBackground(m, onResult) {
  if (!m.error && !(m.toolCalls || []).some(t => t && t.ok === false)) return;
  if (!HEAL && !BUGHUNT) return;
  proposeFailureRecovery(m).then(out => {
    if (out && out.proposed && onResult) onResult(out);
  }).catch(() => { /* swallow — best-effort */ });
}

// Capture proven mission in training buffer. Only records when fish
// approved (releaseReady=true) AND no tool calls failed. This keeps the
// training set honest — we only learn from missions that actually delivered
// target state with verified claims.
function captureTrainingTrajectory(rec, m) {
  if (!TRAINING_BUFFER) return;
  if (rec.fishReleaseReady !== true) return;
  if ((m.toolCalls || []).some(t => t && t.ok === false)) return;
  try {
    TRAINING_BUFFER.record({
      id:       rec.missionId,
      route:    'mission',
      mode:     rec.status,
      goal:     rec.prompt || '',
      state:    'completed',
      finalReport: rec.result || '',
      trace:    (m.toolCalls || []).map(t => ({ tool: t.tool, ok: t.ok, err: t.err || null })),
      events:   (m.toolCalls || []).map(t => ({ kind: 'tool_call', tool: t.tool, ok: t.ok })),
      tags:     ['mission', rec.status, rec.fishVerdict || 'unknown'],
      source:   rec.model ? `${rec.provider}/${rec.model}` : 'mission',
      createdAt: rec.createdAt,
      finishedAt: rec.completedAt,
      durationMs: rec.durationMs,
    }, { source: 'mission' });
  } catch { /* swallow — best-effort */ }
}

function readAll() {
  try {
    return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/**
 * Append one completed mission. Never throws: losing a history entry must not
 * fail the turn that produced it.
 */
function record(m = {}) {
  const seq = Array.isArray(m.toolCalls) ? m.toolCalls : [];
  const failed = seq.filter(s => s && s.ok === false);

  // Accuracy Fish audit: tool success is not mission success. If the result
  // text contains unsupported claims (security/production-ready/all/every
  // without evidence), downgrade 'complete' → 'unverified' so the truth
  // surface sees the gap.
  let status = m.status || (m.error ? 'failed' : failed.length ? 'partial' : 'complete');
  let fishAuditResult = null;
  if (status === 'complete' && !m.error) {
    fishAuditResult = auditMissionResult(m.result, m.evidence);
    if (fishAuditResult && !fishAuditResult.ok && !fishAuditResult.skipped && !fishAuditResult.error) {
      status = 'unverified';
    }
  }

  // Recovery state: missions interrupted mid-flight get marked recovery_pending.
  // When a mission completes cleanly (no interruption), state is 'completed'.
  const state = m._interrupted ? 'recovery_pending'
    : (m.completionGate && m.completionGate.ok) ? 'verified_complete'
    : status === 'complete' ? 'completed'
    : status === 'partial' ? 'partial'
    : status === 'failed' ? 'failed'
    : status === 'blocked' ? 'blocked'
    : status === 'unverified' ? 'unverified'
    : status === 'interrupted' ? 'interrupted'
    : 'completed';

  const rec = {
    missionId: m.missionId || 'ms_' + crypto.randomUUID(),
    sessionId: m.sessionId || null,
    createdAt: m.startedAt || new Date().toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: m.durationMs ?? null,
    // 'partial' is honest when some tools failed but the turn still answered —
    // calling that success is how a system starts lying to itself.
    status,
    state,
    prompt: String(m.prompt || '').slice(0, 1000),
    envelope: m.envelope || null,
    project: (m.envelope && m.envelope.workspace) || null,
    model: m.model || null,
    provider: m.provider || null,
    providerAttempts: Array.isArray(m.providerAttempts) ? m.providerAttempts.map(a => ({
      provider: a.provider || null,
      ok: a.ok === true,
      reason: a.reason || null,
      statusCode: Number.isFinite(a.statusCode) ? a.statusCode : null,
      cooldownMs: Number.isFinite(a.cooldownMs) ? a.cooldownMs : 0,
      cooldownUntil: Number.isFinite(a.cooldownUntil) ? a.cooldownUntil : null,
      turn: Number.isFinite(a.turn) ? a.turn : null,
    })) : [],
    providerFailovers: Array.isArray(m.providerFailovers) ? m.providerFailovers.map(f => ({
      from: f.from || null,
      to: f.to || null,
      reason: f.reason || null,
      statusCode: Number.isFinite(f.statusCode) ? f.statusCode : null,
      detail: f.detail || null,
      cooldownMs: Number.isFinite(f.cooldownMs) ? f.cooldownMs : 0,
      cooldownUntil: Number.isFinite(f.cooldownUntil) ? f.cooldownUntil : null,
      turn: Number.isFinite(f.turn) ? f.turn : null,
    })) : [],
    // Transport verdicts for this mission — evidence that the stream arrived
    // whole, or proof that it did not.
    turnIntegrity: Array.isArray(m.turnIntegrity) ? m.turnIntegrity.map(t => ({
      turn: Number.isFinite(t.turn) ? t.turn : null,
      ok: t.ok === true,
      classification: t.classification || null,
      defects: Array.isArray(t.defects) ? t.defects.slice(0, 12) : [],
    })) : [],
    toolCalls: seq.map(s => ({ tool: s.tool, ok: s.ok, err: s.err || null })),
    approvals: Array.isArray(m.approvals) ? m.approvals : [],
    dejavu: m.dejavu || null,
    memoryWrites: m.memoryWrites ?? 0,
    // Active action: the last action in flight when this mission was recorded.
    // Used by restart-resume to know what was happening before interruption.
    activeAction: m.activeAction || null,
    completionGate: m.completionGate ? {
      ok: m.completionGate.ok === true,
      retries: Number(m.completionGate.retries) || 0,
      claims: Array.isArray(m.completionGate.claims) ? m.completionGate.claims.slice(0, 8) : [],
      expected: Array.isArray(m.completionGate.expected) ? m.completionGate.expected.slice(0, 8) : [],
      issues: Array.isArray(m.completionGate.issues)
        ? m.completionGate.issues.slice(0, 8).map(issue => ({
            code: String(issue.code || '').slice(0, 80),
            message: String(issue.message || '').slice(0, 240),
          }))
        : [],
      evidence: Array.isArray(m.completionGate.evidenceSummary)
        ? m.completionGate.evidenceSummary.slice(0, 80)
        : [],
    } : null,
    result: String(m.result || '').slice(0, 2000),
    error: m.error ? String(m.error).slice(0, 500) : null,
    // Accuracy Fish integration — populated when pipeline is available
    fishVerdict: fishAuditResult && !fishAuditResult.skipped ? String(fishAuditResult.overallVerdict || '').slice(0, 32) : null,
    fishCertainty: fishAuditResult && !fishAuditResult.skipped ? String(fishAuditResult.overallCertainty || '').slice(0, 32) : null,
    fishSlapCount: fishAuditResult && !fishAuditResult.skipped ? Number(fishAuditResult.slapLog?.length) || 0 : 0,
    fishReleaseReady: fishAuditResult && !fishAuditResult.skipped ? Boolean(fishAuditResult.releaseReady) : null,
  };
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(rec) + '\n', 'utf8');
    const all = readAll();
    if (all.length > MAX) {
      fs.writeFileSync(FILE, all.slice(-MAX).map(r => JSON.stringify(r)).join('\n') + '\n');
    }
  } catch { /* history is best-effort; the turn already succeeded */ }

  // Fire-and-forget: dispatch guided recovery when something failed. The
  // operator gets a diagnostic; record() returns immediately.
  dispatchHealBackground(m);

  // Capture proven trajectories in the training buffer (fish-approved only).
  captureTrainingTrajectory(rec, m);
  INSTANCE.clearActiveMission(rec.missionId);

  return rec;
}

function begin(m = {}) {
  return INSTANCE.setActiveMission(m);
}

function active() {
  return INSTANCE.getActiveMission();
}

// In-place patch of the ACTIVE mission record (no ledger write). Used by the
// babysitter state packet to roll CURRENT_STATE/NEXT_ACTIONS forward.
function updateActive(patch = {}) {
  const current = INSTANCE.getActiveMission();
  if (!current) return null;
  const updated = { ...current, ...patch };
  return INSTANCE.setActiveMission(updated);
}

function list({ limit = 50, status = null, project = null, session = null } = {}) {
  let rows = readAll();
  if (status)  rows = rows.filter(r => r.status === status);
  if (project) rows = rows.filter(r => r.project === project);
  if (session) rows = rows.filter(r => r.sessionId === session);
  rows.reverse();                                   // newest first
  const all = readAll();
  return {
    ok: true,
    count: rows.length,
    totals: {
      all: all.length,
      complete: all.filter(r => r.status === 'complete').length,
      partial:  all.filter(r => r.status === 'partial').length,
      failed:   all.filter(r => r.status === 'failed').length,
      toolCalls: all.reduce((s, r) => s + (r.toolCalls || []).length, 0),
      approvals: all.reduce((s, r) => s + (r.approvals || []).length, 0),
    },
    missions: rows.slice(0, limit),
  };
}

function get(missionId) {
  return readAll().find(r => r.missionId === missionId) || null;
}

/**
 * Scan missions ledger for missions that were interrupted mid-flight.
 *
 * Called at runtime boot: scans the most recent mission record. If that record
 * shows state='recovery_pending', the mission is returned as the candidate for
 * restart-resume. All other missions in the ledger are already complete.
 *
 * Returns: array of missions in 'recovery_pending' state (most recent first).
 */
function scanInterrupted() {
  const all = readAll();
  if (!all.length) return [];
  // Only the most recent mission can possibly be recovery_pending — it was the
  // one in flight when the runtime stopped. Everything older is already resolved.
  const last = all[all.length - 1];
  if (last && last.state === 'recovery_pending') {
    return [last];
  }
  return [];
}

/**
 * Mark a currently-active mission (tracked in instance-state) as recovery_pending.
 * Called when a stream interruption, provider death, or process exit occurs
 * mid-mission. The activeAction record is stored so restart-resume can inspect
 * it before replaying anything.
 *
 * Does NOT write to the ledger — that only happens on record().
 * The recovery_pending state lives in instance-state until the mission resolves.
 */
function setRecoveryPending(activeAction = null) {
  try {
    const current = INSTANCE.getActiveMission();
    if (!current) return null;
    const updated = {
      ...current,
      state: 'recovery_pending',
      interruptedAt: new Date().toISOString(),
      activeAction: activeAction || null,
    };
    return INSTANCE.setActiveMission(updated);
  } catch { return null; }
}

/**
 * Retrieve the activeAction from a recovery-pending mission.
 * Called during restart-resume to know what was in flight.
 */
function getRecoveryPending() {
  const current = INSTANCE.getActiveMission();
  if (!current || current.state !== 'recovery_pending') return null;
  return current;
}

/**
 * Cancel the active mission in flight. Called when the operator clicks STOP
 * (AbortController fires) or when a mission is otherwise canceled by the
 * operator before natural completion.
 *
 * Writes a 'canceled' record to the ledger so the mission appears in history
 * with the correct terminal state, then clears the active mission slot.
 */
function cancelMission() {
  try {
    const current = INSTANCE.getActiveMission();
    if (!current) return null;
    // Write the canceled record — record() appends, so this goes into the ledger.
    const rec = record({
      missionId:  current.missionId,
      sessionId: current.sessionId,
      status:    'canceled',
      result:    'Canceled by operator before completion.',
      activeAction: current.activeAction || null,
      toolCalls:  current._toolSequence || [],
    });
    return rec;
  } catch { return null; }
}

module.exports = { begin, active, updateActive, record, list, get, scanInterrupted, setRecoveryPending, getRecoveryPending, cancelMission, FILE };
