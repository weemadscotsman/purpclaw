'use strict';
/**
 * packages/memory/context/ranker.js
 * version : 1.0.0
 * created : 2026-08-04T16:00:00Z
 * session : memory-lifecycle-v1
 * purpose : Eight-dimension memory scoring for context injection.
 *           Part of the canonical memory contract.
 */

/**
 * packages/memory/context/ranker.js
 * ================================
 * Scores and orders memory items for context injection.
 *
 * Scoring dimensions:
 *   relevance       — query match (semantic/tag/entity)
 *   authority       — verified > asserted > inferred > unverified
 *   evidenceQuality — proof-linked > tool-result > agent-reasoning
 *   recency         — newer = higher (decays over 30 days)
 *   projectMatch    — same project = bonus
 *   taskMatch       — same task = bonus
 *   scopeMatch      — user/session scope alignment
 *   contradictionPenalty — penalise items flagged as contradicted
 */

const DEFAULT_WEIGHTS = {
  relevance:            1.0,
  authority:            0.8,
  evidenceQuality:      0.7,
  recency:              0.5,
  projectMatch:         0.9,
  taskMatch:            0.6,
  scopeMatch:           0.5,
  contradictionPenalty:  0.5,
};

const AUTHORITY_RANK = {
  verified:           1.0,
  asserted:           0.7,
  inferred:           0.4,
  unverified:         0.1,
  contradicted:       0.0,
  superseded:         0.0,
};

const SOURCE_RANK = {
  proof:               1.0,
  tool_result:         0.9,
  immutable_ledger:    0.9,
  document:            0.7,
  user_input:          0.8,
  manual:              0.7,
  agent_reasoning:     0.4,
};

/**
 * Score a single memory item against a query + scope.
 *
 * @param {Object} item     - Memory envelope
 * @param {Object} query   - Query object (query string, scope, taskId, etc.)
 * @param {Object} [weights] - Scoring weight overrides
 * @returns {number} score  - Higher = more relevant
 */
function scoreItem(item, query = {}, weights = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  let s = 0;

  // Authority score
  const authScore = AUTHORITY_RANK[item.truth?.status] ?? 0;
  s += w.authority * authScore * 0.25;

  // Evidence quality
  const srcScore = SOURCE_RANK[item.truth?.sourceType] ?? 0.3;
  s += w.evidenceQuality * srcScore * 0.15;

  // Recency (decays linearly over 30 days)
  if (item.time?.createdAt) {
    const ageDays = (Date.now() - new Date(item.time.createdAt).getTime()) / 86_400_000;
    const recencyScore = Math.max(0, 1 - ageDays / 30);
    s += w.recency * recencyScore * 0.2;
  }

  // Project match
  if (query.scope?.project && item.scope?.project === query.scope.project) {
    s += w.projectMatch * 0.15;
  }

  // Task match
  if (query.taskId && item.lineage?.taskId === query.taskId) {
    s += w.taskMatch * 0.1;
  }

  // Session match
  if (query.scope?.sessionId && item.lineage?.sessionId === query.scope.sessionId) {
    s += w.scopeMatch * 0.05;
  }

  // User match
  if (query.scope?.user && item.scope?.user === query.scope.user) {
    s += w.scopeMatch * 0.05;
  }

  // Query relevance (text/tag/entity match)
  if (query.query) {
    const q = query.query.toLowerCase();
    const summary = (item.content?.summary || '').toLowerCase();
    const tags = (item.content?.tags || []).map(t => t.toLowerCase());
    const entities = (item.content?.entities || []).map(e => e.toLowerCase());

    const summaryMatch = summary.includes(q) ? 0.5 : 0;
    const tagMatch = tags.some(t => t.includes(q) || q.includes(t)) ? 0.3 : 0;
    const entityMatch = entities.some(e => e.includes(q) || q.includes(e)) ? 0.2 : 0;
    s += w.relevance * (summaryMatch + tagMatch + entityMatch) * 0.05;
  }

  // Contradiction penalty
  if (item.truth?.status === 'contradicted' || item._flagged) {
    s -= w.contradictionPenalty * 0.3;
  }

  // Sensitivity penalty — restricted items score lower
  if (item.policy?.sensitivity === 'restricted') {
    s *= 0.5;
  }

  return Math.max(0, s);
}

/**
 * Rank a list of memory items, returning them sorted by score descending.
 * Attaches provenance fields required by the harness contract.
 *
 * @param {Object[]} items       - Memory envelopes
 * @param {Object} query        - Query object
 * @param {Object} [weights]    - Scoring weight overrides
 * @returns {Object[]}           - Ranked items with _score and provenance fields
 */
function rank(items, query = {}, weights = {}) {
  return items
    .map(item => ({
      ...item,
      _score: scoreItem(item, query, weights),
      _provenance: {
        source: item.truth?.sourceType || 'unknown',
        layer: item.layer,
        confidence: item.truth?.confidence ?? 0,
        timestamp: item.time?.createdAt,
        scope: item.scope?.project || item.scope?.workspace || null,
        verified: item.truth?.status === 'verified',
      },
    }))
    .sort((a, b) => b._score - a._score);
}

module.exports = {
  scoreItem,
  rank,
  DEFAULT_WEIGHTS,
  AUTHORITY_RANK,
  SOURCE_RANK,
};
