'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Auto-classify sensitivity level: public/internal/confidential/restricted.
 */

/**
 * packages/memory/policy/sensitivity.js
 * =====================================
 * Sensitivity classification for memory items.
 *
 * Sensitivity levels:
 *   public       — safe to share with any agent/harness
 *   internal     — same organisation only
 *   confidential — same project + role; needs explicit justification to share
 *   restricted   — operator only; never injected into agent context
 *
 * Classification rules (evaluated in order):
 *   1. Layer default (symbolic=internal, affective=confidential, etc.)
 *   2. Kind override (error=internal, user_preference=confidential)
 *   3. Explicit policy field (takes precedence)
 *   4. Content analysis (heuristic)
 *
 * The sensitivity label is advisory — permissions.js enforces the gates.
 */

const LAYER_DEFAULTS = {
  episodic:        'internal',
  semantic:        'internal',
  procedural:      'internal',
  symbolic:        'internal',
  temporal:        'internal',
  counterfactual:  'internal',
  affective:       'confidential',
};

const KIND_OVERRIDES = {
  // Confidential
  user_preference:        'confidential',
  communication_style:    'confidential',
  meeting_atmosphere:     'confidential',
  agent_confidence:       'confidential',
  disagreement_intensity: 'confidential',
  // Internal
  error:                  'internal',
  failed_attempt:         'internal',
  rejected_plan:          'internal',
  tool_result:            'internal',
  // Restricted
  security_constraint:    'restricted',
  permission:             'restricted',
  authority_rule:         'restricted',
};

// Patterns that auto-upgrade sensitivity
const SENSITIVE_PATTERNS = [
  { pattern: /api[_-]?key|secret|token|password|credential/i, upgrade: 'confidential' },
  { pattern: /eval|evalute|evalulate|function\s*\(/i, upgrade: null }, // just flag, don't upgrade
  { pattern: /proprietary|confidential|internal\s+only/i, upgrade: 'confidential' },
  { pattern: /classified|restricted|top\s*secret/i, upgrade: 'restricted' },
];

/**
 * Classify the sensitivity level for a memory envelope.
 *
 * @param {Object} envelope
 * @returns {{ sensitivity: string, reason: string, autoClassified: boolean }}
 */
function classify(envelope) {
  // 1. Explicit policy field wins
  if (envelope.policy?.sensitivity) {
    return {
      sensitivity: envelope.policy.sensitivity,
      reason: 'explicit_policy',
      autoClassified: false,
    };
  }

  // 2. Kind override
  if (envelope.kind && KIND_OVERRIDES[envelope.kind]) {
    return {
      sensitivity: KIND_OVERRIDES[envelope.kind],
      reason: `kind_override:${envelope.kind}`,
      autoClassified: true,
    };
  }

  // 3. Layer default
  const layerDefault = LAYER_DEFAULTS[envelope.layer] || 'internal';

  // 4. Content pattern scan
  const summary = envelope.content?.summary || '';
  const details = envelope.content?.details || {};
  const detailsStr = JSON.stringify(details);

  let upgrade = null;
  for (const { pattern, upgrade: up } of SENSITIVE_PATTERNS) {
    if (pattern.test(summary) || pattern.test(detailsStr)) {
      upgrade = up; // null means just flag, keep current
      if (up) break;
    }
  }

  const sensitivity = upgrade || layerDefault;
  const reason = upgrade ? `content_pattern:${upgrade}` : `layer_default:${envelope.layer}`;

  return { sensitivity, reason, autoClassified: true };
}

/**
 * Apply the determined sensitivity level to an envelope.
 * Returns a new envelope with the sensitivity field set.
 */
function label(envelope) {
  const { sensitivity, reason, autoClassified } = classify(envelope);
  return {
    ...envelope,
    policy: {
      ...(envelope.policy || {}),
      sensitivity,
    },
    _sensitivityMeta: { reason, autoClassified },
  };
}

/**
 * Check if a memory item should be blocked from agent context injection.
 * Restricted items are never injected.
 *
 * @param {Object} envelope
 * @returns {{ blocked: boolean, reason?: string }}
 */
function isBlocked(envelope) {
  const { sensitivity } = classify(envelope);
  if (sensitivity === 'restricted') {
    return { blocked: true, reason: 'restricted memory never injected into agent context' };
  }
  return { blocked: false };
}

/**
 * Get a display label for a sensitivity level.
 */
function labelText(sensitivity) {
  const LABELS = {
    public:        '🔓 Public',
    internal:      '🔒 Internal',
    confidential:  '🔐 Confidential',
    restricted:    '☠️  Restricted',
  };
  return LABELS[sensitivity] || sensitivity;
}

module.exports = { classify, label, isBlocked, labelText };
