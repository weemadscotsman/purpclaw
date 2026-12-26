'use strict';
/**
 * Scored AUTO router — thin ranking layer over lib/model-registry.js.
 *
 * Law (per CANONICAL_PARITY spec): model-registry owns DISCOVERY + hard
 * compat (modelsForTask/supportsTask). This module never re-implements
 * compatibility; it only ORDERS the candidates that pass the hard gate.
 *
 * Scoring dimensions (all normalized 0..1, weighted):
 *   - capability fit   : toolCalling / vision / context need vs task
 *   - price            : cheaper prompt+completion = higher score
 *   - context          : larger context_length = higher score (capped)
 *   - latency class    : provider-level observed latency if recorded
 *   - cooldown         : providers cooling down are pushed to the back
 */
const reg = require('./model-registry.js');

// Weights per task class. Sum < 1 so unknown dims don't overflow.
const WEIGHTS = {
  CHAT: { price: 0.30, context: 0.20, latency: 0.25, capability: 0.15, cooldown: 0.10 },
  CODE: { price: 0.20, context: 0.25, latency: 0.15, capability: 0.30, cooldown: 0.10 },
  TOOL_CALL: { price: 0.15, context: 0.10, latency: 0.20, capability: 0.45, cooldown: 0.10 },
  VISION: { price: 0.25, context: 0.15, latency: 0.20, capability: 0.30, cooldown: 0.10 },
  LONG_CONTEXT: { price: 0.20, context: 0.50, latency: 0.15, capability: 0.05, cooldown: 0.10 },
};

const DEFAULT_WEIGHTS = { price: 0.25, context: 0.25, latency: 0.20, capability: 0.20, cooldown: 0.10 };
const CONTEXT_CAP = 200000; // beyond this, no extra credit

/** Observed provider health, fed by llm-provider failover outcomes. */
const providerStats = new Map(); // provider -> { failures, lastFailureAt, avgLatencyMs, samples }

function recordOutcome(provider, { ok, latencyMs }) {
  const s = providerStats.get(provider) || { failures: 0, lastFailureAt: 0, avgLatencyMs: null, samples: 0 };
  if (!ok) {
    s.failures += 1;
    s.lastFailureAt = Date.now();
  } else if (latencyMs) {
    s.avgLatencyMs = s.avgLatencyMs == null ? latencyMs : (s.avgLatencyMs * 0.7 + latencyMs * 0.3);
  }
  s.samples += 1;
  providerStats.set(provider, s);
}

function cooldownPenalty(provider) {
  const s = providerStats.get(provider);
  if (!s || !s.lastFailureAt) return 1; // healthy
  const sinceMin = (Date.now() - s.lastFailureAt) / 60000;
  // recovery curve: 0 immediately after failure -> ~0.86 at 5 min -> 1
  // (old formula was inverted: fresh failures looked healthy)
  const healed = 1 - Math.exp(-sinceMin / 2.5);
  return healed < 0.05 ? 0 : healed;
}

function latencyScore(provider) {
  const s = providerStats.get(provider);
  if (!s || s.avgLatencyMs == null) return 0.6; // neutral-ish for unproven
  // 500ms -> ~1.0, 10s -> ~0.2 (log scale)
  const v = 1 - Math.min(1, Math.log10(Math.max(250, s.avgLatencyMs) / 250) / Math.log10(40));
  return v;
}

function priceScore(model) {
  const p = model.pricing || {};
  const prompt = parseFloat(p.prompt) || 0;
  const completion = parseFloat(p.completion) || 0;
  // free models max out; $10+/M tokens approach 0
  const cost = prompt + completion;
  return Math.max(0, 1 - cost / 10);
}

function contextScore(model) {
  const ctx = model.context_length || 0;
  if (!ctx) return 0.4; // unknown context gets modest credit
  return Math.min(1, Math.log10(ctx) / Math.log10(CONTEXT_CAP));
}

function capabilityScore(model, taskClass) {
  let score = 0.3;
  if (model.toolCalling) score += 0.35;
  if ((taskClass === 'VISION') && (model.input_modalities || []).includes('image')) score += 0.35;
  if (Array.isArray(model.supported_parameters) && model.supported_parameters.includes('tools')) score += 0.2;
  if (model.deprecated) score -= 0.5;
  return Math.max(0, Math.min(1, score));
}

/**
 * Rank all registry models that pass the hard compat gate for taskClass.
 * @returns {Promise<Array<{model, score, breakdown}>>} best-first
 */
async function rankModels(taskClass, opts = {}) {
  const weights = WEIGHTS[taskClass] || opts.weights || DEFAULT_WEIGHTS;
  const hardGate = await reg.modelsForTask(taskClass, opts.provider);
  const ranked = [];
  for (const model of hardGate) {
    const cd = cooldownPenalty(model.provider);
    const b = {
      price: priceScore(model),
      context: contextScore(model),
      latency: latencyScore(model.provider),
      capability: capabilityScore(model, taskClass),
      cooldown: cd,
    };
    let score = 0;
    for (const [dim, w] of Object.entries(weights)) score += (b[dim] ?? 0) * w;
    // hard demotion for cooling providers rather than soft weight only
    if (cd < 0.3) score *= 0.25;
    ranked.push({ model, score, breakdown: b });
  }
  ranked.sort((a, z) => z.score - a.score);
  return ranked;
}

/** Convenience: just pick the winner's model object, or null. */
async function pickModel(taskClass, opts = {}) {
  const ranked = await rankModels(taskClass, opts);
  return ranked.length ? ranked[0].model : null;
}

module.exports = { rankModels, pickModel, recordOutcome, TASK_CLASSES: reg.TASK_CLASSES };
