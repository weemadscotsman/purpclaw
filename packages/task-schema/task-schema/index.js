'use strict';

/**
 * packages/task-schema — Shared Task Input Schema
 * ================================================
 * Canonical shape every harness adapter must accept.
 * Rejects invalid tasks early with specific error messages.
 *
 * From PURPCLAW_AGENT_HARNESS_PARITY_BLUEPRINT.md §2.1
 *
 * Task shape:
 * {
 *   taskId:    string? — auto-generated if omitted
 *   projectId: string? — project scope
 *   goal:      string  — what to accomplish
 *   repoPath:  string? — path to codebase (default: cwd)
 *   knownFiles:string[]?— files agent should read first
 *   constraints:string[]?— forbidden actions
 *   requiredOutputs:string[]?— files/artifacts that must exist
 *   acceptanceCriteria:string[]?— explicit pass conditions
 *   preferredHarness:string?— 'codex'|'claude'|'hermes'|'minimax'|'auto'
 *   fallbackHarness:string?  — harness to use if preferred unavailable
 *   priority:  number?  — 1=critical 2=high 3=normal 4=low (default:3)
 * }
 */

const PURPOSE = 'PURPCLAW_TASK_SCHEMA_v1';

const PRIORITIES = { 1: 'critical', 2: 'high', 3: 'normal', 4: 'low' };
const HARNESSES = ['codex', 'claude', 'hermes', 'minimax', 'auto'];

function generateTaskId() {
  return 'tsk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

/**
 * Fill defaults on a raw task object (or string goal).
 * Handles null/undefined input gracefully.
 */
function normaliseTask(raw) {
  // String goal shorthand
  if (typeof raw === 'string') {
    return {
      taskId:           generateTaskId(),
      projectId:        null,
      goal:             raw.trim(),
      repoPath:         process.cwd(),
      knownFiles:       [],
      constraints:      [],
      requiredOutputs:  [],
      acceptanceCriteria: [],
      preferredHarness: 'auto',
      fallbackHarness:  null,
      priority:         3,
      createdAt:        new Date().toISOString(),
      schema:          PURPOSE,
    };
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error(`${PURPOSE} | normaliseTask: raw must be string or object, got: ${typeof raw}`);
  }
  return {
    taskId:           raw.taskId           || generateTaskId(),
    projectId:        raw.projectId        || null,
    goal:             (raw.goal || '').trim ? String(raw.goal).trim() : '',
    repoPath:         raw.repoPath         || process.cwd(),
    knownFiles:       Array.isArray(raw.knownFiles) ? raw.knownFiles : [],
    constraints:      Array.isArray(raw.constraints) ? raw.constraints : [],
    requiredOutputs:   Array.isArray(raw.requiredOutputs) ? raw.requiredOutputs : [],
    acceptanceCriteria: Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : [],
    preferredHarness: raw.preferredHarness || 'auto',
    fallbackHarness:  raw.fallbackHarness  || null,
    priority:         raw.priority         || 3,
    createdAt:        raw.createdAt        || new Date().toISOString(),
    schema:           PURPOSE,
  };
}

/**
 * Validate + normalise a raw task object.
 * Throws with specific messages; never returns null.
 */
function validateTask(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`${PURPOSE} | task must be an object, got: ${typeof raw}`);
  }

  const errors = [];

  // goal is required
  if (!raw.goal || typeof raw.goal !== 'string') {
    errors.push(`goal required (string), got: ${JSON.stringify(raw.goal)}`);
  } else if (String(raw.goal).trim().length < 3) {
    errors.push(`goal too short (min 3 chars): ${raw.goal}`);
  }

  // taskId is optional but if provided must be valid
  if (raw.taskId !== undefined && raw.taskId !== null) {
    if (typeof raw.taskId !== 'string') {
      errors.push(`taskId must be string, got: ${typeof raw.taskId}`);
    } else if (!/^[\w-]+$/.test(raw.taskId)) {
      errors.push(`taskId must be alphanumeric+hyphen+underscore, got: ${raw.taskId}`);
    }
  }

  // Optional fields with type checks
  if (raw.repoPath !== undefined && typeof raw.repoPath !== 'string') {
    errors.push(`repoPath must be string, got: ${typeof raw.repoPath}`);
  }

  if (raw.knownFiles !== undefined && !Array.isArray(raw.knownFiles)) {
    errors.push(`knownFiles must be array, got: ${typeof raw.knownFiles}`);
  }

  if (raw.constraints !== undefined && !Array.isArray(raw.constraints)) {
    errors.push(`constraints must be array, got: ${typeof raw.constraints}`);
  }

  if (raw.requiredOutputs !== undefined && !Array.isArray(raw.requiredOutputs)) {
    errors.push(`requiredOutputs must be array, got: ${typeof raw.requiredOutputs}`);
  }

  if (raw.acceptanceCriteria !== undefined && !Array.isArray(raw.acceptanceCriteria)) {
    errors.push(`acceptanceCriteria must be array, got: ${typeof raw.acceptanceCriteria}`);
  }

  if (raw.preferredHarness !== undefined && !HARNESSES.includes(raw.preferredHarness)) {
    errors.push(`preferredHarness must be one of ${HARNESSES.join(',')}, got: ${raw.preferredHarness}`);
  }

  if (raw.fallbackHarness != null && !HARNESSES.includes(raw.fallbackHarness)) {
    errors.push(`fallbackHarness must be one of ${HARNESSES.join(',')}, got: ${raw.fallbackHarness}`);
  }

  if (raw.priority !== undefined) {
    if (!PRIORITIES[raw.priority]) {
      errors.push(`priority must be 1|2|3|4, got: ${raw.priority}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`${PURPOSE} | VALIDATION_FAILED:\n  ${errors.join('\n  ')}`);
  }

  return normaliseTask(raw);
}

/**
 * Check if a harness name is valid.
 */
function isValidHarness(name) {
  return HARNESSES.includes(name);
}

module.exports = {
  PURPOSE,
  HARNESSES,
  PRIORITIES,
  validateTask,
  normaliseTask,
  isValidHarness,
};
