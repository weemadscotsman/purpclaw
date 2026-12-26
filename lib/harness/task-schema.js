'use strict';

/**
 * PURPCLAW_TASK — Unified Task Schema v1.0
 * =========================================
 * Canonical task shape per PURPCLAW AGENT HARNESS PARITY BLUEPRINT (Local operator 2026-08-04).
 * Every harness entry point must validate against this schema before processing.
 *
 * Field names match the blueprint exactly:
 *   taskId, projectId, goal, repoPath, knownFiles, constraints,
 *   requiredOutputs, acceptanceCriteria, preferredHarness, fallbackHarness
 *
 * Build order (blueprint §10):
 *   1 → task-schema   ← you are here
 *   2 → result-schema ← next
 *   3 → context-spine
 *   4 → verification-core
 *   5 → memory-audit
 *   6 → Codex harness
 *   ...
 */

// ── Harness modes ────────────────────────────────────────────────────────────

/** @type {Record<string, string>} */
const HARNESS_MODE = Object.freeze({
  CODEX:   'codex',
  CLAUDE:  'claude',
  HERMES:  'hermes',
  MINIMAX: 'minimax',
  AUTO:    'auto',
});

const HARNESS_MODES = Object.values(HARNESS_MODE);

// ── Priority levels ───────────────────────────────────────────────────────────

/** @type {Record<string, number>} */
const PRIORITY = Object.freeze({
  CRITICAL: 1,
  HIGH:     2,
  NORMAL:   3,
  LOW:      4,
});

// ── Required task fields ────────────────────────────────────────────────────────

/** Fields that must be present and non-empty (taskId is auto-generated — not required) */
const REQUIRED_FIELDS = ['goal'];

/** Fields that must be arrays (or null) */
const ARRAY_FIELDS = ['knownFiles', 'constraints', 'requiredOutputs', 'acceptanceCriteria'];

// ── Task schema ───────────────────────────────────────────────────────────────

/**
 * @typedef {Object} PurpClawTask
 * @property {string}           taskId              Unique id — auto-generated if omitted
 * @property {string}          projectId            Project name or id
 * @property {string}           goal                What the user wants (required)
 * @property {string}          repoPath            Repo or directory the task operates on
 * @property {string[]}         knownFiles          Files known to be relevant
 * @property {string[]}         constraints         Non-functional requirements, limits, style rules
 * @property {string[]}         requiredOutputs     What must exist for success
 * @property {string[]}         acceptanceCriteria  How to verify success (verifiable conditions)
 * @property {number}           [priority=3]        1=CRITICAL 2=HIGH 3=NORMAL 4=LOW
 * @property {string}          [preferredHarness]  Preferred harness: codex|claude|hermes|minimax|auto
 * @property {string}          [fallbackHarness]   Fallback harness if preferred fails
 */

/**
 * Validate a raw task against the canonical schema.
 * @param {Partial<PurpClawTask>|string} raw
 * @returns {{ ok: boolean, task: PurpClawTask|null, errors: string[] }}
 */
function validateTask(raw) {
  const errors = [];

  if (!raw || typeof raw !== 'object') {
    return { ok: false, task: null, errors: ['task must be a plain object'] };
  }

  // Required fields
  for (const field of REQUIRED_FIELDS) {
    if (!raw[field] || String(raw[field]).trim() === '') {
      errors.push(`missing required field: ${field}`);
    }
  }

  // Harness mode
  if (raw.preferredHarness && !HARNESS_MODES.includes(raw.preferredHarness)) {
    errors.push(`invalid preferredHarness: '${raw.preferredHarness}' — must be one of: ${HARNESS_MODES.join('|')}`);
  }
  if (raw.fallbackHarness && !HARNESS_MODES.includes(raw.fallbackHarness)) {
    errors.push(`invalid fallbackHarness: '${raw.fallbackHarness}' — must be one of: ${HARNESS_MODES.join('|')}`);
  }

  // Priority
  if (raw.priority != null && !(raw.priority in PRIORITY)) {
    errors.push(`invalid priority: '${raw.priority}' — must be one of: ${Object.keys(PRIORITY).join('|')}`);
  }

  // Array fields
  for (const field of ARRAY_FIELDS) {
    if (raw[field] != null && !Array.isArray(raw[field])) {
      errors.push(`${field} must be an array or null`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, task: null, errors };
  }

  /** @type {PurpClawTask} */
  const task = {
    taskId:             raw.taskId             || `tsk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    projectId:          raw.projectId          || null,
    goal:               String(raw.goal || '').trim(),
    repoPath:           raw.repoPath           || null,
    knownFiles:          Array.isArray(raw.knownFiles) ? raw.knownFiles : null,
    constraints:        Array.isArray(raw.constraints) ? raw.constraints : null,
    requiredOutputs:    Array.isArray(raw.requiredOutputs) ? raw.requiredOutputs : null,
    acceptanceCriteria: Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : null,
    priority:           PRIORITY[raw.priority] || PRIORITY.NORMAL,
    preferredHarness:   raw.preferredHarness   || HARNESS_MODE.AUTO,
    fallbackHarness:   raw.fallbackHarness   || null,
  };

  return { ok: true, task, errors: [] };
}

// ── Mode selector ─────────────────────────────────────────────────────────────

/** @type {Record<string, string[]>} */
const MODE_KEYWORDS = {
  [HARNESS_MODE.CODEX]: [
    'fix', 'patch', 'diff', 'refactor', 'test', 'build', 'wire', 'connect',
    'component', 'api route', 'endpoint', 'hook', 'middleware', 'tdd',
    'write test', 'add test', 'bug', 'error', 'crash', 'broken',
  ],
  [HARNESS_MODE.CLAUDE]: [
    'design', 'architecture', 'plan', 'analyse', 'analyze', 'system',
    'research', 'spec', 'document', 'compare', 'evaluate', 'audit',
    'assess', 'investigate', 'deep', 'understand', 'explain',
  ],
  [HARNESS_MODE.HERMES]: [
    'deploy', 'run', 'execute', 'orchestrate', 'pipeline', 'workflow',
    'automate', 'script', 'batch', 'schedule', 'trigger', 'invoke',
    'connect', 'integrate', 'setup', 'configure',
  ],
  [HARNESS_MODE.MINIMAX]: [
    'generate', 'create', 'build UI', 'design page', 'make a', 'component',
    'transform', 'rewrite', 'convert', 'migrate', 'style', 'theme',
    'mockup', 'prototype', 'sketch',
  ],
};

/**
 * Auto-select harness mode from goal text.
 * @param {string} goal
 * @returns {string}
 */
function selectHarnessMode(goal) {
  const lower = goal.toLowerCase();
  let bestMode = HARNESS_MODE.AUTO;
  let bestScore = 0;

  for (const [mode, keywords] of Object.entries(MODE_KEYWORDS)) {
    const score = keywords.reduce((acc, kw) => acc + (lower.includes(kw) ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      bestMode = mode;
    }
  }

  return bestMode;
}

// ── Normalise ────────────────────────────────────────────────────────────────

/**
 * Public entry point — normalise any input to a validated PurpClawTask.
 * Handles string goals, partial objects, legacy shapes.
 *
 * @param {string | Partial<PurpClawTask>} raw
 * @returns {{ ok: boolean, task: PurpClawTask|null, errors: string[] }}
 */
function normaliseTask(raw) {
  // Legacy: raw string goal
  if (typeof raw === 'string') {
    return normaliseTask({ goal: raw });
  }

  const validated = validateTask(raw);
  if (!validated.ok) return validated;

  // Auto-select harness mode if AUTO
  if (validated.task.preferredHarness === HARNESS_MODE.AUTO) {
    validated.task.preferredHarness = selectHarnessMode(validated.task.goal);
  }

  return validated;
}

// ── Export ────────────────────────────────────────────────────────────────────

module.exports = {
  HARNESS_MODE,
  HARNESS_MODES,
  PRIORITY,
  validateTask,
  normaliseTask,
  selectHarnessMode,
};
