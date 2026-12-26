'use strict';

/**
 * lib/provider-benchmarks.js
 * ════════════════════════════════════════════════════════════════════
 * PurpClaw Provider Benchmarks — per-(provider, taskType) empirical
 * success / latency / cost / quality aggregation.
 *
 * Sits ON TOP of lib/provider-parliament.js's in-memory history. The
 * parliament tracks coarse success rate in-process; this module adds:
 *   - per-taskType breakdown (so "code" and "review" are separate signals)
 *   - latency + cost tracking
 *   - quality score (0..1) — caller-supplied signal of how good the answer was
 *   - JSONL persistence at agent_work/benchmarks/history.jsonl (mentioned
 *     by lib/evolution/skill-forge.js and lib/provider-parliament.js)
 *   - ranking API that Parliament.pick() can consult for empirical boosting
 *
 * Per PURPCLAW_INTEGRATION_MANIFEST.md + v0.5 spec:
 *   "Per-task model benchmarking for dynamic routing" (P2 #9).
 *
 * The module is conservative: it only EMITS signals. Routing decisions
 * stay in the Parliament. We never auto-bias; we expose a score that the
 * Parliament can fold into its formula.
 *
 * Usage:
 *   const bench = require('./lib/provider-benchmarks');
 *   bench.record({ provider: 'anthropic', taskType: 'code', success: true,
 *                  latencyMs: 1820, costTokens: 1234, qualityScore: 0.9 });
 *   const stats = bench.scoreFor('anthropic', 'code');
 *   // { successRate, avgLatencyMs, avgCostTokens, avgQuality, samples, confidence }
 *   const ranking = bench.getProviderRanking('code', ['anthropic','minimax','deepseek']);
 *   // [ { provider, composite, ... } ] sorted descending
 */

const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BENCH_DIR = path.join(ROOT, 'agent_work', 'benchmark');
const HISTORY_PATH = path.join(BENCH_DIR, 'history.jsonl');

const now = () => Date.now();
const ensureDir = d => { try { fs.mkdirSync(d, { recursive: true }); } catch {} };

// ── Record: append one observation to JSONL history ──────────────────────────

/**
 * Record a provider-call outcome to the persistent benchmark log.
 * Best-effort: never throws. Returns { ok, written }.
 *
 * @param {object} obs
 * @param {string} obs.provider         Provider id (e.g. 'anthropic', 'minimax')
 * @param {string} obs.taskType         Parliament task type: 'reasoning'|'code'|'speed'|'long'|'cheap'|'review'|'creative'
 * @param {boolean} obs.success         Did the call succeed
 * @param {number}  [obs.latencyMs=0]   Wall-clock latency
 * @param {number}  [obs.costTokens=0]  Token cost (input+output) or any normalized cost unit
 * @param {number}  [obs.qualityScore]  Optional 0..1 quality signal (caller-supplied)
 * @param {string}  [obs.context]       Optional tag (e.g. 'forge-loop', 'cross-review')
 */
function record(obs) {
  if (!obs || typeof obs !== 'object') {
    return { ok: false, error: 'observation-required' };
  }
  const { provider, taskType, success } = obs;
  if (!provider || typeof provider !== 'string') {
    return { ok: false, error: 'provider-required' };
  }
  if (!taskType || typeof taskType !== 'string') {
    return { ok: false, error: 'taskType-required' };
  }
  if (typeof success !== 'boolean') {
    return { ok: false, error: 'success-must-be-boolean' };
  }
  const row = {
    ts: now(),
    provider: provider.toLowerCase(),
    taskType: taskType.toLowerCase(),
    success,
    latencyMs: Math.max(0, Number(obs.latencyMs) || 0),
    costTokens: Math.max(0, Number(obs.costTokens) || 0),
    qualityScore: typeof obs.qualityScore === 'number'
      ? Math.max(0, Math.min(1, obs.qualityScore))
      : null,
    context: typeof obs.context === 'string' ? obs.context : null,
  };
  try {
    ensureDir(BENCH_DIR);
    fs.appendFileSync(HISTORY_PATH, JSON.stringify(row) + '\n', 'utf8');
    return { ok: true, written: true };
  } catch (e) {
    return { ok: false, error: e.message, written: false };
  }
}

// ── Read: load and filter history ────────────────────────────────────────────

/**
 * Load recent observations, optionally filtered.
 * @param {object} [opts]
 * @param {string} [opts.provider]
 * @param {string} [opts.taskType]
 * @param {number} [opts.limit=1000]    Hard cap to avoid OOM
 * @param {number} [opts.sinceMs]       Filter to observations with ts >= sinceMs
 * @returns {object[]}
 */
function loadRecent(opts = {}) {
  const limit = Math.max(1, Math.min(100_000, Number(opts.limit) || 1000));
  let rows = [];
  try {
    if (!fs.existsSync(HISTORY_PATH)) return [];
    const text = fs.readFileSync(HISTORY_PATH, 'utf8');
    const lines = text.split('\n');
    // Stream from the end for recency bias on large files
    for (let i = lines.length - 1; i >= 0 && rows.length < limit; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (opts.provider && r.provider !== opts.provider.toLowerCase()) continue;
        if (opts.taskType && r.taskType !== opts.taskType.toLowerCase()) continue;
        if (opts.sinceMs && r.ts < opts.sinceMs) continue;
        rows.push(r);
      } catch { /* skip malformed line */ }
    }
  } catch { return []; }
  return rows; // already in newest-first order
}

// ── Aggregate: per-(provider, taskType) stats ─────────────────────────────────

/**
 * Compute aggregated stats for one provider + taskType combination.
 * Returns neutral defaults when no samples exist (caller can detect).
 *
 * @param {string} provider
 * @param {string} taskType
 * @param {object} [opts]
 * @param {number} [opts.sinceMs]       Only count recent samples
 * @param {number} [opts.minSamples=3]  Below this, confidence is 0 (insufficient evidence)
 * @returns {object} { provider, taskType, samples, successRate, avgLatencyMs,
 *                     avgCostTokens, avgQuality, p95LatencyMs, confidence }
 */
function scoreFor(provider, taskType, opts = {}) {
  const minSamples = Math.max(1, Number(opts.minSamples) || 3);
  const sinceMs = opts.sinceMs || null;
  const rows = loadRecent({
    provider, taskType,
    sinceMs,
    limit: 5000,
  });
  const samples = rows.length;
  if (samples === 0) {
    return {
      provider, taskType,
      samples: 0,
      successRate: 0.5,         // neutral prior
      avgLatencyMs: 0,
      avgCostTokens: 0,
      avgQuality: null,
      p95LatencyMs: 0,
      confidence: 0,
    };
  }
  let succ = 0, latSum = 0, costSum = 0, qualSum = 0, qualN = 0;
  const lats = [];
  for (const r of rows) {
    if (r.success) succ++;
    latSum += r.latencyMs || 0;
    costSum += r.costTokens || 0;
    lats.push(r.latencyMs || 0);
    if (typeof r.qualityScore === 'number') {
      qualSum += r.qualityScore;
      qualN++;
    }
  }
  const successRate = succ / samples;
  const avgLatencyMs = latSum / samples;
  const avgCostTokens = costSum / samples;
  const avgQuality = qualN > 0 ? qualSum / qualN : null;
  lats.sort((a, b) => a - b);
  const p95LatencyMs = lats.length ? lats[Math.floor(lats.length * 0.95)] : 0;
  // Confidence grows with sample count but caps at 1.0
  const confidence = Math.min(1.0, samples / Math.max(minSamples * 2, 10));
  return {
    provider, taskType,
    samples,
    successRate,
    avgLatencyMs,
    avgCostTokens,
    avgQuality,
    p95LatencyMs,
    confidence,
  };
}

// ── Rank: pick best candidate given empirical data ───────────────────────────

/**
 * Rank a list of providers for a given taskType by combining empirical
 * success rate (weighted by confidence) with a latency penalty and a
 * cost penalty. The exact formula is intentionally simple and tunable
 * here — the Parliament can layer its own capability/cost on top.
 *
 * @param {string} taskType
 * @param {string[]} candidates
 * @param {object} [opts]
 * @param {number} [opts.sinceMs]    Restrict to recent history
 * @param {number} [opts.minSamples] Per-provider min samples
 * @param {number} [opts.latencyBudgetMs=5000] Above this, latency is "bad"
 * @param {number} [opts.costBudget=10000]     Above this, cost is "bad"
 * @returns {Array<{ provider, composite, successRate, avgLatencyMs, avgCostTokens, samples, confidence }>}
 *          Sorted descending by composite.
 */
function getProviderRanking(taskType, candidates, opts = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const latencyBudget = Math.max(1, Number(opts.latencyBudgetMs) || 5000);
  const costBudget    = Math.max(1, Number(opts.costBudget) || 10000);
  const scored = candidates.map(p => {
    const s = scoreFor(p, taskType, opts);
    // Composite: success × confidence, minus normalized latency + cost penalties.
    // Penalty is 0..0.5, so even the worst-performing provider with strong
    // data can still beat a high-success provider with zero evidence.
    const latPenalty = Math.min(0.5, s.avgLatencyMs / latencyBudget / 2);
    const costPenalty = Math.min(0.5, s.avgCostTokens / costBudget / 2);
    // No-data penalty: an unknown provider is riskier than a known-bad one
    // because we don't know its failure mode. Subtract a small flat amount
    // so zero-evidence candidates rank below providers with any samples.
    const noDataPenalty = s.confidence === 0 ? 0.05 : 0;
    const composite = (s.successRate * s.confidence) - latPenalty - costPenalty - noDataPenalty;
    return {
      provider: p,
      composite,
      successRate: s.successRate,
      avgLatencyMs: s.avgLatencyMs,
      avgCostTokens: s.avgCostTokens,
      avgQuality: s.avgQuality,
      samples: s.samples,
      confidence: s.confidence,
    };
  });
  scored.sort((a, b) => b.composite - a.composite);
  return scored;
}

// ── Summary: snapshot for status / dashboard ─────────────────────────────────

/**
 * Aggregate summary across all providers × task types.
 * @returns {object} { totalObservations, byProvider, byTaskType, topByTaskType, updatedAt }
 */
function summary() {
  const all = loadRecent({ limit: 10_000 });
  const byProvider = {};
  const byTaskType = {};
  for (const r of all) {
    if (!byProvider[r.provider]) byProvider[r.provider] = { samples: 0, successes: 0 };
    byProvider[r.provider].samples++;
    if (r.success) byProvider[r.provider].successes++;
    if (!byTaskType[r.taskType]) byTaskType[r.taskType] = { samples: 0, successes: 0 };
    byTaskType[r.taskType].samples++;
    if (r.success) byTaskType[r.taskType].successes++;
  }
  for (const k of Object.keys(byProvider)) {
    const e = byProvider[k];
    e.successRate = e.samples > 0 ? e.successes / e.samples : 0;
  }
  for (const k of Object.keys(byTaskType)) {
    const e = byTaskType[k];
    e.successRate = e.samples > 0 ? e.successes / e.samples : 0;
  }
  // Top provider per task type
  const taskTypes = Object.keys(byTaskType);
  const topByTaskType = {};
  for (const t of taskTypes) {
    const rows = loadRecent({ taskType: t, limit: 200 });
    const counts = {};
    for (const r of rows) {
      if (!counts[r.provider]) counts[r.provider] = { samples: 0, successes: 0 };
      counts[r.provider].samples++;
      if (r.success) counts[r.provider].successes++;
    }
    const ranked = Object.entries(counts)
      .map(([p, e]) => ({ provider: p, successRate: e.successes / e.samples, samples: e.samples }))
      .filter(e => e.samples >= 1)
      .sort((a, b) => b.successRate - a.successRate || b.samples - a.samples);
    topByTaskType[t] = ranked[0] || null;
  }
  return {
    totalObservations: all.length,
    byProvider,
    byTaskType,
    topByTaskType,
    updatedAt: new Date().toISOString(),
  };
}

// ── Reset (for tests) ────────────────────────────────────────────────────────

/**
 * Clear the persistent log. Test-only.
 * @returns {boolean}
 */
function _resetForTests() {
  try {
    if (fs.existsSync(HISTORY_PATH)) fs.unlinkSync(HISTORY_PATH);
    return true;
  } catch { return false; }
}

module.exports = {
  record,
  loadRecent,
  scoreFor,
  getProviderRanking,
  summary,
  _resetForTests,
  BENCH_DIR,
  HISTORY_PATH,
};
