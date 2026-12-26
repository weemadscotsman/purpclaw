'use strict';

/**
 * PURPCLAW Memory & Audit — Stage 5
 * ==================================
 * Writes structured audit records per run. Supports resume from last
 * successful step and task lineage tracking.
 *
 * Audit record shape:
 * {
 *   auditId, taskId, projectId, goal, harness,
 *   startedAt, endedAt, totalDurationMs,
 *   status: 'passed'|'partial'|'blocked'|'failed',
 *   lineage: { parentAuditId, retryCount, rootTaskId },
 *   toolCalls: [{ tool, args, startedAt, durationMs, ok, output }[]]
 *   filesRead: [],
 *   filesChanged: [],
 *   subtasks: [{ id, description, state, attempts, verdict, output }[]],
 *   verification: { ok, results[], totalDurationMs },
 *   errors: [],
 *   resumeFrom: { subtaskIndex, reason } | null
 * }
 */

const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const AUDIT_DIR = path.join(ROOT, 'agent_work', 'harness', 'audits');

// ── ID generation ───────────────────────────────────────────────────────────

function mkAuditId() {
  return `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

// ── Directory setup ──────────────────────────────────────────────────────────

function ensureAuditDir() {
  try { fs.mkdirSync(AUDIT_DIR, { recursive: true }); } catch {}
}

// ── Core audit record ───────────────────────────────────────────────────────

/**
 * Create a new audit record from a task + job.
 * @param {Object} task  — PurpClawTask
 * @param {Object} job   — HarnessEngine job object
 * @returns {Object}     — audit record (not yet written)
 */
function createAuditRecord(task, job) {
  ensureAuditDir();
  const now = new Date().toISOString();
  return {
    auditId:       mkAuditId(),
    taskId:        task.taskId      || null,
    projectId:      task.projectId   || null,
    goal:           task.goal        || job.goal || '',
    harness:        task.preferredHarness || job.harnessMode || 'auto',
    startedAt:      job.startedAt    || now,
    endedAt:        null,
    totalDurationMs: 0,
    status:         'running',       // updated on finalize
    lineage: {
      parentAuditId: task.parentAuditId || null,
      retryCount:    task.retryCount    || 0,
      rootTaskId:    task.rootTaskId    || task.taskId || null,
    },
    toolCalls:     [],              // populated by recordToolCall()
    filesRead:     [],
    filesChanged:  [],
    subtasks:      (job.plan || []).map((s, i) => ({
      index:       i,
      id:          s.id,
      description: s.description,
      state:       s.state  || 'pending',
      attempts:    s.attempts || 0,
      verdict:     s.verdict || null,
      verdictReason: s.verdictReason || null,
      outputPreview: String(s.output || '').slice(0, 1000),
      escalatedToKaren: Boolean(s.karenEscalations && s.karenEscalations.length > 0),
    })),
    verification:  null,           // populated by recordVerification()
    errors:        [],
    resumeFrom:    null,           // populated by findLastSuccessfulStep()
  };
}

/**
 * Write an audit record to disk. Overwrites existing record.
 * @param {Object} record
 */
function writeAuditRecord(record) {
  ensureAuditDir();
  const file = path.join(AUDIT_DIR, `${record.auditId}.json`);
  fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
  return file;
}

// ── Tool call recording ──────────────────────────────────────────────────────

/**
 * Append a tool call to an in-memory audit record.
 * @param {Object} record    — audit record (modified in place)
 * @param {Object} toolCall  — { tool, args, startedAt, durationMs, ok, output }
 */
function recordToolCall(record, toolCall) {
  record.toolCalls.push({
    tool:        toolCall.tool        || 'unknown',
    argsPreview: String(JSON.stringify(toolCall.args || {})).slice(0, 200),
    startedAt:   toolCall.startedAt   || new Date().toISOString(),
    durationMs:   toolCall.durationMs || 0,
    ok:          Boolean(toolCall.ok),
    outputSize:  toolCall.output ? toolCall.output.length : 0,
    error:       toolCall.error       || null,
  });
  // Also track files read/changed from args
  const args = toolCall.args || {};
  if (args.file || args.path) {
    const p = args.file || args.path;
    if (!record.filesRead.includes(p)) record.filesRead.push(p);
  }
  if (args.target || args.output) {
    const p = args.target || args.output;
    if (!record.filesChanged.includes(p)) record.filesChanged.push(p);
  }
}

/**
 * Record a verification result in the audit.
 * @param {Object} record
 * @param {Object} verificationResult — from verification-core.verify()
 */
function recordVerification(record, verificationResult) {
  record.verification = {
    ok:               verificationResult.ok,
    totalDurationMs:  verificationResult.totalDurationMs || 0,
    passedGates:      verificationResult.passedGates    || [],
    failedGates:      verificationResult.failedGates    || [],
    skippedGates:     verificationResult.skippedGates   || [],
    summary:          verificationResult.summary         || '',
    details:          verificationResult.results        || [],
  };
}

/**
 * Record an error in the audit.
 * @param {Object} record
 * @param {Object} error — { message, stage, subtaskIndex? }
 */
function recordError(record, error) {
  record.errors.push({
    message:      error.message     || String(error),
    stage:       error.stage       || 'unknown',
    subtaskIndex: error.subtaskIndex || null,
    timestamp:   new Date().toISOString(),
  });
}

/**
 * Finalize an audit record — set status, endedAt, duration.
 * @param {Object} record
 * @param {string} status — passed | partial | blocked | failed
 * @param {Object} job   — optional job object for additional data
 */
function finalizeAudit(record, status, job) {
  const endedAt = new Date().toISOString();
  record.endedAt       = endedAt;
  record.status        = status;
  record.totalDurationMs = new Date(endedAt) - new Date(record.startedAt);

  // Attach final subtask states from job if available
  if (job && job.plan) {
    job.plan.forEach((s, i) => {
      if (record.subtasks[i]) {
        record.subtasks[i].state         = s.state         || record.subtasks[i].state;
        record.subtasks[i].verdict       = s.verdict       || record.subtasks[i].verdict;
        record.subtasks[i].verdictReason = s.verdictReason || record.subtasks[i].verdictReason;
        record.subtasks[i].outputPreview  = String(s.output || '').slice(0, 1000);
        record.subtasks[i].attempts      = s.attempts      || record.subtasks[i].attempts;
      }
    });
    if (job.filesChanged) {
      job.filesChanged.forEach(f => {
        if (!record.filesChanged.includes(f)) record.filesChanged.push(f);
      });
    }
  }

  // Find last successful step for resume
  record.resumeFrom = findLastSuccessfulStep(record);

  writeAuditRecord(record);
  return record;
}

// ── Resume support ───────────────────────────────────────────────────────────

/**
 * Find the last subtask index that was accepted (successful).
 * Returns null if no successful step found.
 * @param {Object} record — audit record
 * @returns {{ subtaskIndex: number, description: string, reason: string } | null}
 */
function findLastSuccessfulStep(record) {
  if (!record.subtasks || record.subtasks.length === 0) return null;
  for (let i = record.subtasks.length - 1; i >= 0; i--) {
    const s = record.subtasks[i];
    if (s.state === 'accepted') {
      return {
        subtaskIndex: i,
        description:   s.description,
        reason:       `resume from accepted subtask #${i + 1}`,
      };
    }
  }
  return null;
}

/**
 * Load an audit record by auditId.
 * @param {string} auditId
 * @returns {Object|null}
 */
function loadAuditRecord(auditId) {
  const file = path.join(AUDIT_DIR, `${auditId}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Build a resume context string from an audit record.
 * Shows what was completed and what remains.
 * @param {Object} record — audit record
 * @returns {string}
 */
function buildResumeContext(record) {
  const lines = [`[RESUME — audit ${record.auditId}]`, `goal: ${record.goal}`, ''];

  for (const s of record.subtasks) {
    const stateIcon = s.state === 'accepted' ? '✅' : s.state === 'rejected' ? '❌' : s.state === 'challenged' ? '⚠️' : '⏳';
    lines.push(`${stateIcon} #${s.index + 1}: ${s.description}`);
    if (s.verdictReason) lines.push(`   → ${s.verdictReason}`);
  }

  if (record.resumeFrom) {
    lines.push(`\n→ Resume from subtask #${record.resumeFrom.subtaskIndex + 1}: ${record.resumeFrom.description}`);
  }

  if (record.verification && record.verification.failedGates?.length > 0) {
    lines.push(`\n⚠️  Failed verification gates: ${record.verification.failedGates.join(', ')}`);
  }

  return lines.join('\n');
}

/**
 * List all audit records in the audit directory, newest first.
 * @param {number} limit
 * @returns {Object[]} — array of { auditId, goal, status, endedAt }
 */
function listAuditRecords(limit = 20) {
  ensureAuditDir();
  let files;
  try {
    files = fs.readdirSync(AUDIT_DIR).filter(f => f.endsWith('.json'));
  } catch {
    return [];
  }

  const records = files
    .map(f => {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, f), 'utf8'));
        return { auditId: r.auditId, goal: r.goal, status: r.status, endedAt: r.endedAt, harness: r.harness };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.endedAt || '').localeCompare(a.endedAt || ''))
    .slice(0, limit);

  return records;
}

/**
 * Get the next subtask index to execute (skipping completed ones).
 * @param {Object} record — audit record
 * @returns {number}
 */
function getNextSubtaskIndex(record) {
  if (!record.subtasks) return 0;
  for (let i = 0; i < record.subtasks.length; i++) {
    if (record.subtasks[i].state !== 'accepted') return i;
  }
  return record.subtasks.length; // all done
}

module.exports = {
  createAuditRecord,
  writeAuditRecord,
  recordToolCall,
  recordVerification,
  recordError,
  finalizeAudit,
  findLastSuccessfulStep,
  loadAuditRecord,
  buildResumeContext,
  listAuditRecords,
  getNextSubtaskIndex,
};
