'use strict';

/**
 * CHILD JOB COORDINATOR — async supervisor lifecycle around EXISTING runtime.
 *
 * Spec law (Eddie 2026-08-24): PurpClaw is the persistent supervisor; children
 * are bounded, model-routed, tool-equipped jobs reporting asynchronously.
 * This module creates NO new agent runtime — it wraps:
 *   missions.record/begin   (persistence + recovery)
 *   agents/AGENT_REGISTRY   (soul assignment; 44 souls)
 *   smart-router.selectModel(per-job)  (model per JOB, not per agent name)
 *   execution-lease         (own bounded lease per mutating child)
 *   runAgent                (the one and only agent executor)
 *   events bus              (structured child events)
 *
 * The main chat turn NEVER awaits a child: start() detaches via setImmediate.
 */

const fs = require('fs');
const path = require('path');
const EVENTS = require('./events');

const FILE = path.join(__dirname, '..', 'var', 'child-jobs.jsonl');
const LIMITS = {
  maxActive: Number(process.env.CHILD_JOBS_MAX_ACTIVE || 4),
  maxMutating: Number(process.env.CHILD_JOBS_MAX_MUTATING || 2),
};

function readAll() {
  try {
    return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function append(job) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.appendFileSync(FILE, JSON.stringify(job) + '\n');
}

/** Latest state per job_id (file is append-only event log). */
function latest() {
  const map = new Map();
  for (const j of readAll()) map.set(j.job_id, j);
  return [...map.values()];
}

function get(jobId) { return latest().find(j => j.job_id === jobId) || null; }

function ev(type, job, extra = {}) {
  EVENTS.emit({
    namespace: 'children', action: type.toLowerCase(), source: 'child-jobs',
    step: type, payload: { job_id: job.job_id, child_agent_id: job.child_agent_id,
                           soul: job.soul_id, status: job.status, ...extra },
  });
}

function activeCount(statuses = ['running', 'queued']) {
  return latest().filter(j => statuses.includes(j.status)).length;
}
function mutatingCount() {
  return latest().filter(j => ['running', 'queued'].includes(j.status) && j.mutating).length;
}

/**
 * Create + persist a child job. Does NOT execute (see start).
 * @param {object} spec - {task, taskClass, soul?, providerPin?, modelPin?,
 *   thinkLevel?, minContext?, tools?, workspace?, mutating?, parentSessionId?}
 */
async function create(spec) {
  if (!spec || !spec.task) throw new Error('child job requires task');
  if (activeCount() >= LIMITS.maxActive)
    throw new Error(`concurrency cap: ${activeCount()}/${LIMITS.maxActive} active child jobs`);

  // Soul assignment: existing canonical soul, else bounded ephemeral persona.
  let soul = null;
  try {
    const reg = require('../agents/AGENT_REGISTRY.json');
    const list = Array.isArray(reg) ? reg : (reg.agents || Object.values(reg));
    const want = String(spec.soul || '').toLowerCase();
    soul = list.find(s => (s.key === want || s.name === want)) ||
           list.find(s => spec.taskClass && String(s.role || '').toLowerCase().includes(spec.taskClass.toLowerCase())) ||
           list.find(s => s.key === 'engineer') || null;
  } catch (_) {}
  const soulKey = soul ? (soul.key || soul.name) : `ephemeral-${spec.taskClass || 'JOB'}`;

  // Per-JOB model routing via scored router (AUTO default; pins respected).
  let routing = { mode: 'auto', provider: null, model_id: null, thinking_level: spec.thinkLevel || 'normal' };
  try {
    const R = require('./smart-router');
    const sel = await R.selectModel({
      taskClass: spec.taskClass || 'CHAT',
      provider: spec.providerPin || undefined,
      thinkLevel: spec.thinkLevel || 'normal',
      minContext: spec.minContext || 0,
    });
    if (sel.selected) {
      // POOL-ISOLATION LAW (2026-08-26): scored picks from ANY registered
      // provider are honored — the old openrouter-only gate nulled model_id
      // for NIM/Native picks, silently breaking child-job routing.
      routing.provider = spec.providerPin || sel.selected.provider;
      routing.model_id = spec.modelPin || sel.selected.id;
      routing.reason = sel.reason;
      routing.fallbacks = sel.fallbacks;
      if (sel.poolId) routing.pool_id = sel.poolId;
    }
  } catch (_) {}

  const job = {
    job_id: 'job_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    parent_session_id: spec.parentSessionId || null,
    parent_agent_id: 'purpclaw',
    child_agent_id: soulKey + '-' + Date.now().toString(36).slice(-4),
    soul_id: soulKey,
    task: spec.task,
    task_class: spec.taskClass || 'CHAT',
    status: 'queued',
    workspace: spec.workspace || null,
    allowed_tools: spec.tools || [],
    lease_id: null,
    mutating: Boolean(spec.mutating),
    routing,
    context: { budget: spec.minContext || null, memory_scope: 'project' },
    created_at: new Date().toISOString(),
    started_at: null, finished_at: null,
    progress: null, last_event: null, result: null, evidence: [],
  };
  append(job);
  ev('QUEUED', job);
  return job;
}

/** Detached execution. Returns immediately; caller (chat turn) does NOT await. */
function start(jobId) {
  setImmediate(() => _run(jobId).catch(e => {
    const j = get(jobId);
    if (j) { _transition(j, 'FAILED', { error: String(e.message).slice(0, 300) }); }
  }));
  return get(jobId);
}

async function _run(jobId) {
  const job = get(jobId);
  if (!job) throw new Error('job vanished: ' + jobId);
  if (job.status !== 'queued') return; // paused/cancelled before start

  if (activeCount(['running']) >= LIMITS.maxActive) {
    // queue full → stay queued, retry later
    setTimeout(() => start(jobId), 5000);
    return;
  }

  job.status = 'running';
  job.started_at = new Date().toISOString();
  append(job);
  ev('STARTED', job, { model: job.routing.model_id, provider: job.routing.provider });

  // Own bounded execution lease for mutating children.
  let lease = null;
  if (job.mutating) {
    if (mutatingCount() > LIMITS.maxMutating) {
      _transition(job, 'BLOCKED', { reason: 'mutating cap reached' });
      return;
    }
    try {
      const L = require('./execution-lease');
      lease = L.issueLease ? L.issueLease({ jobId: job.job_id, tools: job.allowed_tools })
                           : { id: 'lease_' + job.job_id, tools: job.allowed_tools };
      job.lease_id = lease.id || lease.leaseId || null;
    } catch (_) { /* lease module shape varies; job proceeds read-only */ }
  }

  try {
    const { runAgent } = require('./agent-loop');
    const prompt =
      `You are ${job.soul_id}, a focused child agent.\n` +
      `TASK CLASS: ${job.task_class}\nLEASE: ${job.lease_id || 'read-only'}\n` +
      `Report findings as concise structured statements with evidence paths.\n\n` +
      `TASK: ${job.task}`;
    let resultText = '';
    const opts = {
      sessionId: job.job_id,
      model: job.routing.model_id || undefined,
      provider: job.routing.provider && job.routing.provider !== 'auto' ? job.routing.provider : undefined,
      thinkLevel: job.routing.thinking_level,
      maxTokens: 2048,
      tools: job.mutating ? (job.allowed_tools.length ? job.allowed_tools : undefined) : [],
    };
    for await (const step of runAgent({ prompt, history: [], opts })) {
      if (!step) continue;
      // runAgent protocol: token{content} accumulates; turn-done{text} finalizes;
      // error{error} aborts. (No 'content'/'tool_result'/'finding' types exist.)
      if (step.type === 'token' && step.content) resultText += step.content;
      if (step.type === 'turn-done' && step.text) resultText = step.text;
      if (step.type === 'error') throw new Error(step.error || 'agent step error');
      if (step.type === 'interrupted') throw new Error('interrupted: ' + (step.reason || ''));
    }
    job.status = 'completed';
    job.finished_at = new Date().toISOString();
    // Think-leak law: reasoning content never enters the visible result
    // (same rule as the cockpit chat lane).
    job.result = resultText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().slice(0, 8000);
    append(job);
    ev('COMPLETED', job, { resultHead: job.result.slice(0, 200) });
  } catch (e) {
    // Model failover: classify once, reroute once via router fallbacks.
    const H = require('./provider-health');
    const cls = H.classify(e);
    if ((cls === 'RATE_LIMITED' || cls === 'OFFLINE') && job.routing.fallbacks && job.routing.fallbacks.length) {
      const next = job.routing.fallbacks.shift();
      job.routing.model_id = next.id || job.routing.model_id;
      job.routing.provider = next.provider || job.routing.provider;
      job.routing.thinking_level = job.routing.thinking_level;
      append(job);
      ev('MODEL_SWITCH', job, { to: job.routing.provider + '::' + job.routing.model_id, because: cls });
      return start(jobId); // retry once on fallback candidate
    }
    _transition(job, 'FAILED', { error: `${cls}: ${String(e.message).slice(0, 240)}` });
  }
}

function _transition(job, status, extra = {}) {
  job.status = status;
  job.finished_at = status === 'FAILED' || status === 'CANCELLED' || status === 'COMPLETED'
    ? new Date().toISOString() : null;
  job.last_event = { type: status, at: new Date().toISOString(), ...extra };
  append(job);
  ev(status, job, extra);
}

/* ── operator controls (spec §11/§21/§26) ─────────────────────────────── */
function pause(jobId)   { const j = get(jobId); if (j && j.status === 'running') _transition(j, 'PAUSED'); return !!j; }
function resume(jobId)  { const j = get(jobId); if (j && j.status === 'PAUSED')
                            { j.status = 'queued'; append(j); start(jobId); } return !!j; }
function cancel(jobId)  { const j = get(jobId); if (j && !['completed','failed','cancelled'].includes(j.status))
                            _transition(j, 'CANCELLED'); return !!j; }
function cancelAll()    { let n = 0; for (const j of latest())
                            if (['running','queued','PAUSED'].includes(j.status)) { cancel(j.job_id); n++; } return n; }
function reroute(jobId, { provider, model, thinkLevel }) {
  const j = get(jobId); if (!j) return null;
  if (provider) j.routing.provider = provider;
  if (model) j.routing.model_id = model;
  if (thinkLevel) j.routing.thinking_level = thinkLevel;
  j.routing.mode = (provider || model) ? 'pin' : 'auto';
  append(j); ev('MODEL_SWITCH', j, { operatorReroute: true }); return j;
}
function listActive() { return latest().filter(j => !['completed','failed','cancelled'].includes(j.status)); }

/** Boot-time truth: persisted running jobs died with the old process. */
function restartRecovery() {
  let n = 0;
  for (const j of latest()) {
    if (j.status === 'running' || j.status === 'queued') {
      j.status = 'INTERRUPTED';
      j.last_event = { type: 'INTERRUPTED', at: new Date().toISOString(), reason: 'process restart' };
      append(j); n++;
    }
  }
  return n;
}

module.exports = { create, start, get, latest, listActive, pause, resume, cancel, cancelAll,
                   reroute, restartRecovery, LIMITS };
