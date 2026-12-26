'use strict';

/**
 * lib/provider-parliament.js
 * ══════════════════════════════════════════════════════
 * PurpClaw Provider Parliament — dynamic LLM routing
 * with cross-family review and historical success tracking.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md + v0.5 spec:
 *   "Provider Parliament — Cross-provider plan/execute/review/synthesize.
 *    Plan on Opus, code on DeepSeek, review on Kimi.
 *    Reviewer MUST be from a different provider family than executor."
 *
 * Per PURPCLAW_AUTONOMOUS_EXECUTION_CONTRACT.md §10:
 *   "For significant mutations, use a reviewer from another provider family
 *    when available."
 *
 * This module sits ON TOP of lib/llm-provider.js. The Parliament does NOT
 * call the API itself — it picks which provider + model to use, and the
 * caller passes that selection to llm.chat() / llm.swarm() / llm.complete().
 *
 * Routing formula:
 *   score(provider) = (success_rate × 0.5) + (capability_match × 0.3) + (cost_efficiency × 0.2)
 *   Lower cost is better; higher success rate is better.
 *   Capability match is binary (1 if in capability list, 0 if not).
 *
 * Cross-family review: pickReviewer(executor) excludes executor's family.
 *
 * Persistence: this module keeps a small in-memory history. For long-term
 * stats, wire it to lib/llm-status.js (existing) — see P2 backlog.
 *
 * Usage:
 *   const parliament = require('./lib/provider-parliament');
 *   const pick = parliament.pick('review the security of this PR');
 *   // pick.provider === 'anthropic' (or whatever ranks best for "review")
 *   const reviewer = parliament.pickReviewer(pick.provider);
 *   // reviewer is from a different family
 *   parliament.recordOutcome('anthropic', true, 1500);  // after the call
 */

const path = require('path');

// Lazy-require the provider registry to avoid circular imports
function getProviders() {
  try {
    const llm = require('./llm-provider');
    return llm.PROVIDERS || {};
  } catch {
    return {};
  }
}

// Provider families — used to ensure cross-family review
const FAMILIES = {
  anthropic: 'claude',
  openai: 'openai',
  gemini: 'gemini',
  minimax: 'minimax',
  kimi: 'moonshot',
  deepseek: 'deepseek',
  groq: 'groq',
  ollama: 'local',
  lmstudio: 'local',
  openrouter: 'aggregator',
  custom: 'custom',
};

// Capability ranks — first element is the best-fit for that task type
const CAPABILITY = {
  reasoning:  ['anthropic', 'minimax', 'kimi', 'gemini', 'openai', 'deepseek'],
  code:       ['deepseek', 'anthropic', 'openai', 'gemini', 'minimax'],
  speed:      ['groq', 'gemini', 'openai', 'ollama', 'kimi'],
  long:       ['kimi', 'gemini', 'minimax', 'anthropic'],
  cheap:      ['ollama', 'lmstudio', 'deepseek', 'gemini'],
  review:     ['anthropic', 'gemini', 'minimax', 'kimi'],
  creative:   ['minimax', 'anthropic', 'openai', 'gemini'],
};

// Cost tier per provider (lower = cheaper; 0=free, 1=cheap, 5=expensive)
const COST_TIER = {
  'ollama': 0, 'lmstudio': 0,
  'deepseek': 1, 'groq': 1,
  'gemini': 2, 'minimax': 2, 'kimi': 2, 'openai': 2,
  'anthropic': 3, 'openrouter': 2, 'custom': 2,
};

class ProviderParliament {
  constructor(opts = {}) {
    this._history = new Map();  // provider -> { successes, failures, totalLatencyMs, count }
    this._opts = opts;
  }

  /**
   * Pick the best provider for a given task description.
   * @param {string} task
   * @param {object} [opts]
   * @param {string} [opts.preferFamily]  Force selection from this family if available
   * @param {string[]} [opts.avoid]        Providers to avoid
   * @returns {{provider: string|null, taskType: string, candidates: string[], rationale: string}}
   */
  pick(task, opts = {}) {
    const taskLower = (task || '').toLowerCase();
    const type = this._inferTaskType(taskLower);
    const candidates = this._candidates(type, opts);

    if (candidates.length === 0) {
      return { provider: null, taskType: type, candidates: [], rationale: `no available providers for type=${type}` };
    }

    // Score each candidate
    const scored = candidates.map(p => ({
      provider: p,
      score: this._scoreProvider(p, type, opts),
      successRate: this._successRate(p),
      cost: this._cost(p),
    }));
    scored.sort((a, b) => b.score - a.score);

    const top = scored[0];
    return {
      provider: top.provider,
      taskType: type,
      candidates: scored.map(s => s.provider),
      rationale: `type=${type} chosen=${top.provider} score=${top.score.toFixed(2)} success=${(top.successRate * 100).toFixed(0)}% cost_tier=${top.cost}`,
    };
  }

  /**
   * Pick a reviewer from a different provider family than the executor.
   * Per PURPCLAW_AUTONOMOUS_EXECUTION_CONTRACT.md §10:
   *   "Reviewer MUST be from a different provider family than executors."
   * @param {string} executorProvider
   * @param {string} [task]  Optional task description to inform reviewer selection
   * @returns {string|null}
   */
  pickReviewer(executorProvider, task) {
    const execFamily = FAMILIES[executorProvider];
    if (!execFamily) {
      // Unknown executor — just pick the best review-capable provider
      const reviewPool = (CAPABILITY.review || []).filter(p => this._isAvailable(p));
      return reviewPool[0] || null;
    }
    const reviewPool = (CAPABILITY.review || []).filter(p => {
      if (FAMILIES[p] === execFamily) return false;  // cross-family required
      if (p === executorProvider) return false;       // also different provider
      return this._isAvailable(p);
    });
    if (reviewPool.length === 0) {
      // No cross-family available — return null (review should be skipped or warned)
      return null;
    }
    // Sort by review-specific score
    reviewPool.sort((a, b) => this._successRate(b) - this._successRate(a));
    return reviewPool[0];
  }

  /**
   * Record the outcome of a provider call for historical success tracking.
   * @param {string} provider
   * @param {boolean} success
   * @param {number} [latencyMs=0]
   */
  recordOutcome(provider, success, latencyMs) {
    if (!provider) return;
    if (!this._history.has(provider)) {
      this._history.set(provider, { successes: 0, failures: 0, totalLatencyMs: 0, count: 0 });
    }
    const h = this._history.get(provider);
    h.count++;
    h.totalLatencyMs += (latencyMs || 0);
    if (success) h.successes++;
    else h.failures++;
  }

  /**
   * Get the current stats for a provider.
   */
  getStats(provider) {
    return this._history.get(provider) || { successes: 0, failures: 0, totalLatencyMs: 0, count: 0 };
  }

  /**
   * Get all known providers + their families and capabilities.
   */
  listProviders() {
    const providers = Object.keys(getProviders());
    return providers.map(p => ({
      provider: p,
      family: FAMILIES[p] || 'unknown',
      costTier: this._cost(p),
      available: this._isAvailable(p),
      successRate: this._successRate(p),
      capabilities: Object.entries(CAPABILITY).filter(([_, list]) => list.includes(p)).map(([k]) => k),
    }));
  }

  /**
   * Walk the parliament state — used for status / audit.
   */
  summary() {
    return {
      providers: this.listProviders(),
      taskTypes: Object.keys(CAPABILITY),
      families: FAMILIES,
    };
  }

  /**
   * Pick a provider using BOTH the static capability/cost formula AND the
   * empirical per-task benchmark layer (lib/provider-benchmarks.js).
   *
   * The static formula gives the candidate list; the empirical layer
   * re-ranks them. This is opt-in: callers who want a pure-static pick
   * should keep using pick(). Callers who want data-driven routing
   * use pickWithBenchmarks().
   *
   * @param {string} task
   * @param {object} [opts]
   * @param {object} [opts.benchmark] — injected benchmark module (default: require('./provider-benchmarks'))
   * @param {number} [opts.sinceMs]   — restrict benchmark history to recent
   * @param {number} [opts.minSamples=3] — per-provider min samples
   * @returns {object} pick result + empirical ranking
   */
  pickWithBenchmarks(task, opts = {}) {
    const base = this.pick(task, opts);
    let benchmark;
    try {
      benchmark = opts.benchmark || require('./provider-benchmarks');
    } catch {
      return { ...base, empirical: null, note: 'benchmark module unavailable' };
    }
    if (!base.provider) {
      return { ...base, empirical: null, note: 'no candidates' };
    }
    const sinceMs = opts.sinceMs || (Date.now() - 7 * 24 * 60 * 60 * 1000); // last 7 days
    const ranking = benchmark.getProviderRanking(base.taskType, base.candidates, {
      sinceMs,
      minSamples: opts.minSamples != null ? opts.minSamples : 3,
    });
    const top = ranking[0];
    return {
      ...base,
      provider: top ? top.provider : base.provider,
      empirical: {
        ranking,
        top: top ? top.provider : null,
        reason: top
          ? `empirical: top ${top.provider} (success=${(top.successRate*100).toFixed(0)}%, samples=${top.samples}, composite=${top.composite.toFixed(3)})`
          : 'no empirical data',
      },
    };
  }

  // ── Internals ──────────────────────────────────────────────────────

  _inferTaskType(taskLower) {
    if (!taskLower) return 'reasoning';
    if (taskLower.includes('review') || taskLower.includes('audit') || taskLower.includes('check ')) return 'review';
    if (taskLower.includes('code') || taskLower.includes('implement') || taskLower.includes('ship') || taskLower.includes('build')) return 'code';
    if (taskLower.includes('fast') || taskLower.includes('quick') || taskLower.includes('brief') || taskLower.includes('summari')) return 'speed';
    if (taskLower.includes('long') || taskLower.includes('document') || taskLower.includes('analyze') || taskLower.includes('understand')) return 'long';
    if (taskLower.includes('cheap') || taskLower.includes('free') || taskLower.includes('local')) return 'cheap';
    if (taskLower.includes('creat') || taskLower.includes('story') || taskLower.includes('write') || taskLower.includes('narrat')) return 'creative';
    return 'reasoning';
  }

  _candidates(type, opts) {
    const pool = CAPABILITY[type] || CAPABILITY.reasoning;
    return pool.filter(p => {
      if (opts.preferFamily && FAMILIES[p] !== opts.preferFamily) return false;
      if (opts.avoid && opts.avoid.includes(p)) return false;
      return this._isAvailable(p);
    });
  }

  _isAvailable(provider) {
    // A provider is "available" if it has an API key env var set,
    // OR if it's local (ollama / lmstudio), OR if we have an env override.
    if (provider === 'ollama' || provider === 'lmstudio') return true;
    const envKey = (provider.toUpperCase()) + '_API_KEY';
    if (process.env[envKey]) return true;
    // Also check LLM_API_KEY for the main provider
    if (provider === process.env.LLM_PROVIDER && process.env.LLM_API_KEY) return true;
    return false;
  }

  _scoreProvider(provider, type, opts) {
    const sr = this._successRate(provider);  // 0..1
    const cap = (CAPABILITY[type] || []).includes(provider) ? 1.0 : 0.0;
    const cost = this._cost(provider);       // 0..5
    const costEfficiency = Math.max(0, 1 - (cost / 5));  // higher = cheaper
    return (sr * 0.5) + (cap * 0.3) + (costEfficiency * 0.2);
  }

  _successRate(provider) {
    const h = this._history.get(provider);
    if (!h || h.count === 0) return 0.5;  // neutral default
    return h.successes / h.count;
  }

  _cost(provider) {
    return COST_TIER[provider] != null ? COST_TIER[provider] : 2;
  }
}

module.exports = {
  ProviderParliament,
  FAMILIES,
  CAPABILITY,
  COST_TIER,
};
