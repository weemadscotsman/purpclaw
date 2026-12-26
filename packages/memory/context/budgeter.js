'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Token budget enforcement for memory context injection. 5 tiers, greedy allocation.
 */

/**
 * packages/memory/context/budgeter.js
 * ===================================
 * Enforces token budgets on ranked, deduplicated memory items.
 *
 * The budgeter receives a list of items (already ranked + deduped) and
 * decides how many fit within the available token budget.
 *
 * Token estimation: 4 chars per token (conservative for mixed content).
 * Item overhead: each injected memory item adds ~50 tokens of framing
 * (source, layer, timestamp, confidence, separator lines).
 *
 * Budget tiers:
 *   critical  — 500 tokens (single tool-result or error)
 *   minimal   — 1500 tokens (1-2 high-signal items)
 *   standard  — 4000 tokens (5-10 items)
 *   generous  — 8000 tokens (15-20 items, used for planning)
 *   full      — no limit
 *
 * Priority order for budget allocation:
 *   1. Verified facts with proof
 *   2. Recent errors and failures (within 24h)
 *   3. Active task context
 *   4. Project facts
 *   5. Procedures
 *   6. Everything else
 */

const OVERHEAD_PER_ITEM = 50; // tokens of framing per injected item
const CHARS_PER_TOKEN = 4;

/**
 * Estimate token count for a single memory item.
 */
function estimateTokens(item) {
  const content = JSON.stringify(item.content || {});
  const base = Math.ceil(content.length / CHARS_PER_TOKEN);
  return base + OVERHEAD_PER_ITEM;
}

/**
 * Estimate total tokens for a list of items.
 */
function estimateTotal(items) {
  return items.reduce((sum, item) => sum + estimateTokens(item), 0);
}

/**
 * Allocate items within a token budget, preferring high-value items.
 *
 * @param {Object[]} items         - Ranked, deduplicated items
 * @param {Object} [options]
 * @param {number} [options.tokenBudget=8000]  - Max tokens
 * @param {string} [options.tier='standard']   - Budget tier preset
 * @param {Object} [options.priorities]        - Layer priority overrides
 * @returns {{ items: Object[], totalTokens: number, budgetUsed: number, withinBudget: boolean, truncated: boolean }}
 */
function allocate(items, options = {}) {
  if (!items || items.length === 0) {
    return { items: [], totalTokens: 0, budgetUsed: 0, withinBudget: true, truncated: false, budget: options.tokenBudget || 8000 };
  }

  // Resolve budget
  let budget;
  if (options.tier) {
    const TIERS = { critical: 500, minimal: 1500, standard: 4000, generous: 8000, full: Infinity };
    budget = TIERS[options.tier] ?? 8000;
  } else {
    budget = options.tokenBudget ?? 8000;
  }

  // Priority map: layer → base priority (higher = kept first when budget is tight)
  const LAYER_PRIORITY = {
    symbolic:        100,
    semantic:        90,
    procedural:      80,
    episodic:        70,
    temporal:        60,
    counterfactual:  50,
    affective:       40,
  };
  const priorities = { ...LAYER_PRIORITY, ...options.priorities };

  // Attach priority score to each item
  const scored = items.map(item => ({
    ...item,
    _budgetPriority: priorities[item.layer] ?? 50,
    _budgetTokens: estimateTokens(item),
  }));

  // Sort by budget priority then by rank score
  scored.sort((a, b) => {
    if (b._budgetPriority !== a._budgetPriority) return b._budgetPriority - a._budgetPriority;
    return (b._score || 0) - (a._score || 0);
  });

  // Greedy allocation
  const selected = [];
  let totalTokens = 0;
  let truncated = false;

  for (const item of scored) {
    if (totalTokens + item._budgetTokens > budget) {
      // If this is the very first item and it alone exceeds budget,
      // include it anyway (at least one memory is better than none)
      if (selected.length === 0) {
        selected.push(item);
        totalTokens += item._budgetTokens;
      } else {
        truncated = true;
      }
      break;
    }
    selected.push(item);
    totalTokens += item._budgetTokens;
  }

  // Re-sort selected items back to original rank order for context injection
  selected.sort((a, b) => (b._score || 0) - (a._score || 0));

  return {
    items: selected,
    totalTokens,
    budgetUsed: budget,
    withinBudget: totalTokens <= budget,
    truncated,
    layerBreakdown: _layerBreakdown(selected),
  };
}

/**
 * Build a memory context string for injection into a prompt.
 * Returns a formatted text block, NOT a JSON array.
 *
 * @param {Object[]} items   - Allocated items
 * @param {Object} [opts]
 * @param {boolean} [opts.includeProvenance=true]  - Show source/layer/confidence
 * @returns {string}
 */
function formatContext(items, opts = {}) {
  if (!items || items.length === 0) return '';
  const { includeProvenance = true } = opts;

  const lines = ['[Memory Context]'];
  for (const item of items) {
    lines.push('');
    if (includeProvenance) {
      const prov = item._provenance || {};
      lines.push(`--- ${item.layer} | ${item.kind} | conf ${((item.truth?.confidence ?? 0) * 100).toFixed(0)}% | ${prov.source || item.truth?.sourceType || '?'} | ${item.time?.createdAt ? new Date(item.time.createdAt).toISOString().slice(0, 16) : '?'} ---`);
    }
    lines.push(item.content?.summary || '(no summary)');
    if (item.content?.details && Object.keys(item.content.details).length > 0) {
      lines.push(`  details: ${JSON.stringify(item.content.details)}`);
    }
    if (item.content?.tags?.length) {
      lines.push(`  tags: ${item.content.tags.join(', ')}`);
    }
    if (item._flagged) {
      lines.push(`  ⚠️  [contradicted]`);
    }
  }
  lines.push('');
  lines.push('[End Memory Context]');
  return lines.join('\n');
}

function _layerBreakdown(items) {
  const breakdown = {};
  for (const item of items) {
    if (!breakdown[item.layer]) breakdown[item.layer] = { count: 0, tokens: 0 };
    breakdown[item.layer].count++;
    breakdown[item.layer].tokens += item._budgetTokens || 0;
  }
  return breakdown;
}

module.exports = { allocate, estimateTokens, estimateTotal, formatContext };
