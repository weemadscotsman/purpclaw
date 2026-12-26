'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Canonical context assembly pipeline: recall→rank→dedup→contradict→allocate→format.
 */

/**
 * packages/memory/context/assembler.js
 * ====================================
 * Canonical context assembly pipeline.
 *
 * Assembles a ranked, deduplicated, contradiction-checked, budget-limited
 * memory context package for injection into any agent prompt.
 *
 * Pipeline:
 *   Gateway.recall(query)
 *       ↓
 *   ranker.rank(items, query, weights)
 *       ↓
 *   deduplicator.deduplicate(items)
 *       ↓
 *   contradiction-detector.detect(incoming, existing)
 *       ↓
 *   budgeter.allocate(items, budget)
 *       ↓
 *   formatContext(items) → text block
 *
 * Output shape:
 * {
 *   context,        — formatted text string for injection
 *   items,          — the actual memory envelopes
 *   tokenCount,     — estimated tokens used
 *   budgetUsed,     — budget limit applied
 *   truncated,      — true if items were cut due to budget
 *   layerBreakdown, — per-layer item counts
 *   contradictions, — any detected conflicts (for display)
 *   ok
 * }
 *
 * Usage:
 *   const { assemble } = require('./assembler');
 *   const ctx = await assemble({ query: 'API service location', scope: { project: 'purpclaw-core' }, tokenBudget: 4000 });
 */

const { rank }              = require('./ranker');
const { deduplicate }       = require('./deduplicator');
const { detect, format: formatContradiction } = require('./contradiction-detector');
const { allocate, formatContext, estimateTotal } = require('./budgeter');

// Lazy-load the memory gateway to avoid circular requires
let _gateway = null;
function getGateway() {
  if (!_gateway) {
    try {
      _gateway = require('../gateway');
    } catch {
      return null;
    }
  }
  return _gateway;
}

// In-memory store of recent items per layer (for contradiction detection)
// This is a lightweight approximation — the full implementation would query storage.
const _recentCache = new Map(); // layer → [{item, seenAt}]

function _pruneCache() {
  const MAX_AGE_MS = 5 * 60_000; // 5 minutes
  const now = Date.now();
  for (const [layer, items] of _recentCache.entries()) {
    const fresh = items.filter(x => now - x.seenAt < MAX_AGE_MS);
    if (fresh.length === 0) _recentCache.delete(layer);
    else _recentCache.set(layer, fresh);
  }
}

/**
 * Assemble a memory context package from the gateway.
 *
 * @param {Object} query
 * @param {string} [query.query]           - Natural language query
 * @param {Object} [query.scope]            - Scope filter
 * @param {string[]} [query.layers]        - Layers to search (default: all)
 * @param {string} [query.harness]         - Harness profile: codex|claude|hermes|minimax|auto
 * @param {Object} [query.rank]             - Scoring weight overrides
 * @param {Object} [query.filters]          - Memory filters
 * @param {number} [query.tokenBudget=8000] - Token budget
 * @param {string} [query.tier]            - Budget tier preset
 * @param {boolean} [query.includeContradictions=true] - Include contradiction warnings
 * @param {boolean} [query.skipDedup]      - Skip deduplication (for streaming/low-latency)
 * @returns {Promise<Object>} context package
 */
async function assemble(query = {}) {
  const gateway = getGateway();

  // ── Step 1: Retrieve from gateway ─────────────────────────────────────────
  let rawItems = [];
  if (gateway) {
    try {
      const result = gateway.recall({
        ...query,
        maxItems: query.maxItems || 50, // retrieve more than needed, let pipeline trim
      });
      if (result.ok && Array.isArray(result.items)) {
        rawItems = result.items;
      }
    } catch (err) {
      return {
        ok: false,
        context: '',
        items: [],
        tokenCount: 0,
        budgetUsed: 0,
        truncated: false,
        layerBreakdown: {},
        contradictions: [],
        error: `gateway recall failed: ${err.message}`,
      };
    }
  }

  // ── Step 2: Rank ────────────────────────────────────────────────────────────
  const ranked = rank(rawItems, query, query.rank);

  // ── Step 3: Deduplicate ─────────────────────────────────────────────────────
  _pruneCache();
  const deduped = query.skipDedup
    ? ranked
    : deduplicate(ranked, { exact: true, content: true, entity: true, temporal: true }).items;

  // ── Step 4: Contradiction detection ────────────────────────────────────────
  const contradictions = [];
  if (query.includeContradictions !== false) {
    for (const item of deduped) {
      const layerCache = _recentCache.get(item.layer) || [];
      const existing = layerCache.map(x => x.item);
      const detected = detect(item, existing);
      if (detected.length > 0) {
        for (const c of detected) {
          contradictions.push({
            ...c,
            formatted: formatContradiction(c),
          });
        }
      }
    }
    // Update cache with current items
    for (const item of deduped) {
      if (!_recentCache.has(item.layer)) _recentCache.set(item.layer, []);
      _recentCache.get(item.layer).push({ item, seenAt: Date.now() });
    }
  }

  // ── Step 5: Budget allocation ───────────────────────────────────────────────
  const allocated = allocate(deduped, {
    tokenBudget: query.tokenBudget,
    tier: query.tier,
    priorities: query.priorities,
  });

  // ── Step 6: Format ─────────────────────────────────────────────────────────
  const context = formatContext(allocated.items, { includeProvenance: true });

  return {
    ok: true,
    context,                        // text block for prompt injection
    items: allocated.items,          // raw envelopes (with _score, _provenance)
    tokenCount: allocated.totalTokens,
    budgetUsed: allocated.budgetUsed,
    budgetLimit: allocated.budgetUsed,
    withinBudget: allocated.withinBudget,
    truncated: allocated.truncated,
    layerBreakdown: allocated.layerBreakdown,
    contradictions,                 // [{type, incomingId, existingId, formatted}]
    rawRetrieved: rawItems.length,
    afterRank: ranked.length,
    afterDedup: deduped.length,
  };
}

/**
 * Assemble a context specifically for pre-flight (before task execution).
 * Pre-flight is lightweight: minimal budget, recent episodic + active procedures.
 *
 * @param {Object} scope  - { project, sessionId, taskId, agent }
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function preFlight(scope, opts = {}) {
  return assemble({
    scope,
    layers: ['episodic', 'procedural', 'symbolic'],
    tier: opts.tier || 'standard',
    tokenBudget: opts.tokenBudget || 4000,
    maxItems: 15,
    includeContradictions: true,
    ...opts,
  });
}

/**
 * Assemble a context for active task execution.
 * More generous budget, includes semantic + procedural.
 */
async function forTask(scope, taskId, opts = {}) {
  return assemble({
    scope,
    taskId,
    layers: ['episodic', 'semantic', 'procedural', 'symbolic', 'temporal'],
    tier: 'generous',
    tokenBudget: opts.tokenBudget || 8000,
    maxItems: 30,
    includeContradictions: true,
    ...opts,
  });
}

/**
 * Assemble a context for planning / critique.
 * Full budget, all layers including counterfactual.
 */
async function forPlanning(scope, opts = {}) {
  return assemble({
    scope,
    layers: ['semantic', 'procedural', 'symbolic', 'counterfactual', 'temporal'],
    tier: 'full',
    tokenBudget: opts.tokenBudget || 8000,
    maxItems: 50,
    includeContradictions: true,
    ...opts,
  });
}

module.exports = { assemble, preFlight, forTask, forPlanning };
