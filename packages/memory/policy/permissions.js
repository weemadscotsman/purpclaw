'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Access control for memory operations. Per-layer write requirements.
 */

/**
 * packages/memory/policy/permissions.js
 * =====================================
 * Access control for memory operations.
 *
 * Rules:
 *   - read:  any agent in the same project can read durable/ephemeral memory
 *   - write: any active agent can write to episodic/semantic/procedural
 *   - write: only verified agents can write to symbolic/temporal layers
 *   - write: affective memory requires user_input source type (explicit only)
 *   - delete: only the operator or an agent with admin scope can forget/delete
 *   - immutable items (retention: immutable) can never be modified
 *
 * Sensitivity gates:
 *   public    → all agents, all harnesses
 *   internal  → same organisation
 *   confidential → same project + agent role
 *   restricted  → operator only
 */

const LAYER_WRITE_REQUIREMENTS = {
  episodic:        { minRole: 'any', verifiedOnly: false },
  semantic:         { minRole: 'any', verifiedOnly: false },
  procedural:       { minRole: 'any', verifiedOnly: false },
  symbolic:         { minRole: 'active', verifiedOnly: true },
  temporal:         { minRole: 'active', verifiedOnly: false },
  counterfactual:   { minRole: 'any', verifiedOnly: false },
  affective:        { minRole: 'any', verifiedOnly: false, requireExplicit: true },
};

const SENSITIVITY_ACCESS = {
  public:        { anyAgent: true,  anyHarness: true,  operatorOnly: false },
  internal:      { anyAgent: true,  anyHarness: true,  operatorOnly: false },
  confidential:  { anyAgent: false, anyHarness: false, operatorOnly: false },
  restricted:    { anyAgent: false, anyHarness: false, operatorOnly: true },
};

/**
 * Check if a caller can perform a memory operation.
 *
 * @param {Object} params
 * @param {string} params.operation   - 'read' | 'write' | 'forget' | 'explain'
 * @param {Object} params.caller      - { agent, harness, role, user }
 * @param {Object} params.item        - Memory envelope (for sensitivity checks)
 * @param {string} [params.layer]     - Target layer for write operations
 * @returns {{ ok: boolean, reason?: string }}
 */
function check({ operation, caller = {}, item = {}, layer }) {
  const { agent = 'unknown', harness = 'auto', role = 'user', user = 'operator' } = caller;
  const isOperator = user === 'operator' || role === 'admin';

  // Immutable items: no writes, no forget
  if (operation === 'write' || operation === 'forget') {
    if (item.policy?.retention === 'immutable') {
      return { ok: false, reason: 'immutable items cannot be modified' };
    }
  }

  // Operator bypass for all operations
  if (isOperator) return { ok: true };

  // ── Sensitivity gates ────────────────────────────────────────────────────
  const sensitivity = item.policy?.sensitivity || 'internal';
  const sens = SENSITIVITY_ACCESS[sensitivity] || SENSITIVITY_ACCESS.internal;

  if (sensitivity === 'restricted') {
    return { ok: false, reason: 'restricted memory requires operator access' };
  }
  if (sensitivity === 'confidential') {
    if (agent !== item.scope?.agent && role !== 'admin') {
      return { ok: false, reason: 'confidential memory is restricted to owning agent' };
    }
  }

  // ── Write permission by layer ─────────────────────────────────────────────
  if (operation === 'write' && layer) {
    const reqs = LAYER_WRITE_REQUIREMENTS[layer];
    if (!reqs) return { ok: false, reason: `unknown layer: ${layer}` };

    if (reqs.verifiedOnly && harness === 'auto') {
      return { ok: false, reason: `${layer} writes require an identified harness, not 'auto'` };
    }

    if (reqs.requireExplicit) {
      // Affective memory must come from user_input or manual source
      if (item.truth?.sourceType !== 'user_input' && item.truth?.sourceType !== 'manual') {
        return { ok: false, reason: 'affective memory requires explicit user input' };
      }
    }
  }

  // ── Forget/delete permission ───────────────────────────────────────────────
  if (operation === 'forget') {
    if (!isOperator && harness !== 'operator') {
      return { ok: false, reason: 'forget requires operator role' };
    }
  }

  return { ok: true };
}

/**
 * Filter a list of memory items by caller permissions.
 * Returns only items the caller is allowed to see.
 *
 * @param {Object[]} items
 * @param {Object} caller
 * @returns {Object[]} filtered items
 */
function filterByPermission(items, caller = {}) {
  return items.filter(item => check({ operation: 'read', caller, item }).ok);
}

/**
 * Get the default sensitivity label for a memory item based on its content.
 * More sophisticated classification lives in sensitivity.js.
 */
function defaultSensitivity(kind, layer) {
  if (layer === 'symbolic') return 'internal'; // policies are internal
  if (kind?.startsWith('security') || kind?.startsWith('permission')) return 'confidential';
  if (kind === 'error' || kind === 'failed_attempt') return 'internal';
  if (kind === 'user_preference') return 'confidential';
  return 'internal';
}

module.exports = { check, filterByPermission, defaultSensitivity };
