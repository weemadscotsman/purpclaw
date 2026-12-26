'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Retention tiers, TTL enforcement, promotion candidate evaluation, quarantine detection.
 */

/**
 * packages/memory/policy/retention.js
 * ====================================
 * Retention rules and cleanup scheduling.
 *
 * Retention tiers:
 *   ephemeral  — raw event only, cleaned up within 1 hour of capture
 *   session    — retained until session ends, then evaluated for promotion
 *   durable     — retained until explicitly deleted or superseded
 *   immutable   — never deleted, stored in append-only ledger
 *
 * Per-layer defaults:
 *   episodic         session
 *   semantic         durable
 *   procedural       durable
 *   symbolic         immutable
 *   temporal         durable
 *   counterfactual   durable
 *   affective        session
 *
 * Cleanup schedule (called by background consolidation job):
 *   - ephemeral: check every 30 minutes, purge items older than 1 hour
 *   - session:   check at session end, promote or discard
 *   - durable:   check monthly, remove items older than 1 year unless verified
 */

const LAYER_RETENTION = {
  episodic:        'session',
  semantic:        'durable',
  procedural:      'durable',
  symbolic:        'immutable',
  temporal:        'durable',
  counterfactual:  'durable',
  affective:       'session',
};

const TTL_MS = {
  ephemeral:  60 * 60 * 1000,            // 1 hour
  session:    8 * 60 * 60 * 1000,        // 8 hours (session lifetime)
  durable:    365 * 24 * 60 * 60 * 1000, // 1 year
  immutable:  Infinity,
};

const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Get the default retention tier for a layer.
 */
function defaultRetention(layer) {
  return LAYER_RETENTION[layer] || 'durable';
}

/**
 * Determine if a memory item has expired based on its retention policy.
 *
 * @param {Object} envelope  - Memory envelope
 * @returns {{ expired: boolean, reason?: string, promote?: boolean }}
 */
function isExpired(envelope) {
  if (!envelope || !envelope.policy) return { expired: false };

  const { retention } = envelope.policy;
  const ttl = TTL_MS[retention] ?? TTL_MS.durable;
  const createdAt = envelope.time?.createdAt ? new Date(envelope.time.createdAt).getTime() : Date.now();
  const age = Date.now() - createdAt;

  if (ttl === Infinity) return { expired: false };

  if (age > ttl) {
    const reason = retention === 'ephemeral'
      ? 'ephemeral event exceeded 1-hour TTL'
      : retention === 'session'
        ? 'session ended and item not promoted'
        : `item exceeded ${Math.round(ttl / 86_400_000)}d TTL`;

    return {
      expired: true,
      reason,
      promote: false,
      age,
      ttl,
    };
  }

  return { expired: false, age, ttl };
}

/**
 * Build a promotion candidate record for items nearing TTL.
 *
 * @param {Object} envelope
 * @returns {Object} candidate record
 */
function toPromotionCandidate(envelope) {
  return {
    memoryId: envelope.memoryId,
    layer: envelope.layer,
    kind: envelope.kind,
    summary: envelope.content?.summary,
    confidence: envelope.truth?.confidence ?? 0.5,
    status: envelope.truth?.status ?? 'asserted',
    sourceType: envelope.truth?.sourceType ?? 'agent_reasoning',
    age: envelope.time?.createdAt ? Date.now() - new Date(envelope.time.createdAt).getTime() : 0,
    reason: isExpired(envelope).reason || 'session-end evaluation',
    recommendPromote: _shouldPromote(envelope),
  };
}

/**
 * Decide if an item should be promoted to durable storage.
 * Conservative: prefer verified, high-confidence, tool-result items.
 */
function _shouldPromote(envelope) {
  const { status, confidence, sourceType } = envelope.truth || {};
  const { retention, mutable } = envelope.policy || {};

  // Already durable or immutable — no promotion needed
  if (retention === 'durable' || retention === 'immutable') return false;

  // Verified + high confidence = promote
  if (status === 'verified' && (confidence ?? 0) >= 0.8) return true;

  // Tool results with any confidence = promote
  if (sourceType === 'tool_result') return true;

  // Proof-linked items = promote
  if (sourceType === 'proof' || sourceType === 'immutable_ledger') return true;

  // User input = promote
  if (sourceType === 'user_input') return true;

  // Symbolic/policy items = promote (they're authoritative)
  if (envelope.layer === 'symbolic') return true;

  // Session items with medium confidence = review
  if (retention === 'session' && (confidence ?? 0) >= 0.6) return 'review';

  return false;
}

/**
 * Check if an item should be moved to quarantine (suspected corruption/injection).
 */
function shouldQuarantine(envelope) {
  if (!envelope) return false;

  // Completely empty required fields
  if (!envelope.memoryId || !envelope.layer || !envelope.content?.summary) return true;

  // MemoryId format check
  if (!/^mem_[a-z0-9]{6,}_[a-z0-9]+$/.test(envelope.memoryId)) return true;

  // Unknown layer
  const VALID_LAYERS = ['episodic', 'semantic', 'procedural', 'symbolic', 'temporal', 'counterfactual', 'affective'];
  if (!VALID_LAYERS.includes(envelope.layer)) return true;

  // Suspiciously large content (potential injection)
  const contentLen = JSON.stringify(envelope.content).length;
  if (contentLen > 100_000) return true;

  return false;
}

/**
 * Mark an envelope with its default retention policy (if not already set).
 */
function applyDefaults(envelope) {
  const existing = envelope.policy?.retention;
  const applied = existing || defaultRetention(envelope.layer);
  return {
    ...envelope,
    policy: {
      ...(envelope.policy || {}),
      retention: applied,
      mutable: applied !== 'immutable',
    },
  };
}

module.exports = {
  defaultRetention,
  isExpired,
  toPromotionCandidate,
  shouldQuarantine,
  applyDefaults,
  TTL_MS,
  LAYER_RETENTION,
};
