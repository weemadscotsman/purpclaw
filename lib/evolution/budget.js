'use strict';

/**
 * lib/evolution/budget.js
 * ═══════════════════════════
 * Consolidated budget ceilings for the evolution subsystem.
 *
 * Wraps + re-exports the existing self-evolution-loop budget model
 * (spendToday, ticksToday, DAILY_COST_USD, MAX_TICKS_DAY) and adds
 * per-run ceilings that lane jobs / skill-forge must respect before
 * spawning work.
 *
 * Per-run ceilings (env-overridable):
 *   EVOLUTION_MAX_IDLE_JOBS_PER_PERIOD  default 4   — idle-loop jobs/period
 *   EVOLUTION_TOKEN_CEILING             default 50000 — tokens per single job
 *   EVOLUTION_COST_CEILING              default 0.05 — USD per single job
 *   EVOLUTION_WALLCLOCK_CEILING_MS      default 120000 — 2min per job
 *   EVOLUTION_CONCURRENCY_CEILING       default 3   — concurrent jobs
 *   EVOLUTION_PER_AGENT_SPAWN_LIMIT     default 2   — spawns per agent per job
 */

const fs   = require('fs');
const path = require('path');

const LEDGER_FILE = path.join(__dirname, '..', '..', 'agent_work', 'llm-ledger.jsonl');
const LOG_FILE    = path.join(__dirname, '..', '..', 'agent_work', 'evolution-log.jsonl');

// Re-export the loop's authoritative spend/tick accounting so consumers
// have one import for both the daily breaker and per-run ceilings.
const loop = require('../self-evolution-loop');

const MAX_IDLE_JOBS_PER_PERIOD = process.env.EVOLUTION_MAX_IDLE_JOBS_PER_PERIOD == null ? null : parseInt(process.env.EVOLUTION_MAX_IDLE_JOBS_PER_PERIOD, 10);
const TOKEN_CEILING             = process.env.EVOLUTION_TOKEN_CEILING == null ? null : parseInt(process.env.EVOLUTION_TOKEN_CEILING, 10);
const COST_CEILING              = process.env.EVOLUTION_COST_CEILING == null ? null : parseFloat(process.env.EVOLUTION_COST_CEILING);
const WALLCLOCK_CEILING_MS      = process.env.EVOLUTION_WALLCLOCK_CEILING_MS == null ? null : parseInt(process.env.EVOLUTION_WALLCLOCK_CEILING_MS, 10);
const CONCURRENCY_CEILING       = process.env.EVOLUTION_CONCURRENCY_CEILING == null ? null : parseInt(process.env.EVOLUTION_CONCURRENCY_CEILING, 10);
const PER_AGENT_SPAWN_LIMIT     = process.env.EVOLUTION_PER_AGENT_SPAWN_LIMIT == null ? null : parseInt(process.env.EVOLUTION_PER_AGENT_SPAWN_LIMIT, 10);

// Track live in-flight jobs for concurrency check.
const _inFlight = new Set();

function _todayKey() { return new Date().toISOString().slice(0, 10); }

function spendToday() {
  try {
    const day = _todayKey();
    return fs.readFileSync(LEDGER_FILE, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(e => e && (e.timestamp || '').slice(0, 10) === day)
      .reduce((sum, e) => sum + (e.estimatedCost || 0), 0);
  } catch { return 0; }
}

function ticksToday() {
  try {
    const day = _todayKey();
    return fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n')
      .filter(l => l.includes(day))
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(t => t && (t.startedAt || '').slice(0, 10) === day).length;
  } catch { return 0; }
}

function inFlightCount() { return _inFlight.size; }

function trackJob(jobId) {
  if (CONCURRENCY_CEILING != null && _inFlight.size >= CONCURRENCY_CEILING) return false;
  _inFlight.add(jobId);
  return true;
}

function releaseJob(jobId) { _inFlight.delete(jobId); }

/**
 * Check a job estimate against all ceilings.
 * estimate shape: { tokens?, costUSD?, wallMs?, spawns?, idleJobsThisPeriod? }
 * Returns { allowed: boolean, reason?: string, checked: string[] }
 */
function checkBudget(estimate = {}) {
  const checked = [];
  const reasons = [];

  if (TOKEN_CEILING != null && estimate.tokens !== undefined && estimate.tokens > TOKEN_CEILING) {
    reasons.push(`tokens ${estimate.tokens} > ceiling ${TOKEN_CEILING}`);
  }
  checked.push('tokens');

  if (COST_CEILING != null && estimate.costUSD !== undefined && estimate.costUSD > COST_CEILING) {
    reasons.push(`cost $${estimate.costUSD.toFixed(4)} > ceiling $${COST_CEILING.toFixed(4)}`);
  }
  checked.push('costUSD');

  if (WALLCLOCK_CEILING_MS != null && estimate.wallMs !== undefined && estimate.wallMs > WALLCLOCK_CEILING_MS) {
    reasons.push(`wall ${estimate.wallMs}ms > ceiling ${WALLCLOCK_CEILING_MS}ms`);
  }
  checked.push('wallMs');

  if (PER_AGENT_SPAWN_LIMIT != null && estimate.spawns !== undefined && estimate.spawns > PER_AGENT_SPAWN_LIMIT) {
    reasons.push(`spawns ${estimate.spawns} > limit ${PER_AGENT_SPAWN_LIMIT}`);
  }
  checked.push('spawns');

  if (MAX_IDLE_JOBS_PER_PERIOD != null && estimate.idleJobsThisPeriod !== undefined &&
      estimate.idleJobsThisPeriod >= MAX_IDLE_JOBS_PER_PERIOD) {
    reasons.push(`idle jobs ${estimate.idleJobsThisPeriod} >= period cap ${MAX_IDLE_JOBS_PER_PERIOD}`);
  }
  checked.push('idleJobsThisPeriod');

  // Concurrency: refuse if already at ceiling.
  if (CONCURRENCY_CEILING != null && _inFlight.size >= CONCURRENCY_CEILING) {
    reasons.push(`concurrency ${_inFlight.size} >= ceiling ${CONCURRENCY_CEILING}`);
  }
  checked.push('concurrency');

  // Daily breaker: delegate to loop's spendToday.
  const spent = spendToday();
  const dailyCeiling = process.env.EVOLUTION_DAILY_COST_USD == null ? null : parseFloat(process.env.EVOLUTION_DAILY_COST_USD);
  if (dailyCeiling != null && spent >= dailyCeiling) {
    reasons.push(`daily spend $${spent.toFixed(2)} >= breaker $${dailyCeiling.toFixed(2)}`);
  }
  checked.push('dailySpend');

  if (reasons.length) {
    return { allowed: false, reason: reasons.join('; '), checked };
  }
  return { allowed: true, checked };
}

module.exports = {
  // re-exports from the loop for single-import convenience
  spendToday,
  ticksToday,
  getStatus: loop.getStatus,
  // per-run ceilings
  MAX_IDLE_JOBS_PER_PERIOD,
  TOKEN_CEILING,
  COST_CEILING,
  WALLCLOCK_CEILING_MS,
  CONCURRENCY_CEILING,
  PER_AGENT_SPAWN_LIMIT,
  // concurrency tracking
  inFlightCount,
  trackJob,
  releaseJob,
  // guard
  checkBudget,
};
