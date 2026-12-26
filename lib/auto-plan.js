// AUTO-PLAN state machine (Eddie law 2026-08-26): long-horizon WORK jobs
// auto-switch into PLAN phase; the plan must pass triple verification
// (structure, feasibility, blast-radius) before EXECUTE resumes.
'use strict';

const LONG_HORIZON_RE = /\b(build|create|implement|migrate|refactor|rewrite|design)\b[\s\S]{0,120}?\b(site|website|app|application|dashboard|service|api|pipeline|installer|game|bot|clone|port)\b/i;

function isLongHorizon(text) {
  return typeof text === 'string' && text.length > 24 && LONG_HORIZON_RE.test(text);
}

/**
 * Classify a turn: does it need a plan gate?
 * @returns {{planRequired:boolean, reason:string}}
 */
function classifyPlanNeed({ message, workSessionActive, planApproved }) {
  if (!workSessionActive) return { planRequired: false, reason: 'NOT_WORK' };
  if (planApproved) return { planRequired: false, reason: 'PLAN_ALREADY_APPROVED' };
  if (isLongHorizon(message)) return { planRequired: true, reason: 'LONG_HORIZON_DETECTED' };
  return { planRequired: false, reason: 'SHORT_OR_AMBIGUOUS' };
}

/** Verify a plan object. Returns {verdict:'PASS'|'FAIL', checks:[...]} */
function verifyPlan(plan) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  // V1 structure: has ordered steps with actions
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  add('V1-has-steps', steps.length >= 2 && steps.length <= 50, `steps=${steps.length}`);
  add('V1-steps-ordered', steps.every((s, i) => s.order == null || Number(s.order) === i + 1), 'order field monotonic or absent');

  // V2 feasibility: every step names an action and either a target or command
  add('V2-actionable', steps.every((s) => (s.action || s.command || s.file)), 'each step has action/command/file');

  // V3 blast radius: destructive ops must be declared
  const DESTRUCTIVE = /rm\s+-rf|del\s+\/[sq]|drop\s+(table|database)|taskkill|kill\b|format\s+[a-z]:/i;
  const destructive = steps.filter((s) => DESTRUCTIVE.test(`${s.command || ''}${s.action || ''}`));
  add('V3-destructive-declared', destructive.every((s) => s.destructive === true), `${destructive.length} destructive step(s), all flagged`);

  // V4 bounded: at least one verification/exit step
  add('V4-exit-criteria', steps.some((s) => /verif|test|check|accept/i.test(`${s.action || ''}${s.name || ''}`)), 'has verification step');

  const ok = checks.every((c) => c.ok);
  return { verdict: ok ? 'PASS' : 'FAIL', checks };
}

/** Parse a model's plan-proposal text into a plan object for verifyPlan(). */
function parsePlanText(text) {
  const lines = String(text || '').split('\n');
  const steps = [];
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)[.)]\s+(.{2,})$/);
    if (m) steps.push({ order: Number(m[1]), action: m[2].trim() });
  }
  return { steps };
}

module.exports = { classifyPlanNeed, verifyPlan, isLongHorizon, parsePlanText };
