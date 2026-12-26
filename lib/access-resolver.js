'use strict';
// lib/access-resolver.js
//
// Canonical access gate for MessageActionService destructive + session-minting
// actions (DELETE, BRANCH, SEND_AGENT). Per docs/PURPCLAW_MESSAGE_ACTION_SPEC.md
// §"Wiring Rule 4":
//   "destructive actions (delete, branch) and bridge actions that mint sessions
//    (send_agent, branch) consult the same `lib/access-resolver.js` access gate
//    the agent-loop already uses. No special-case logic."
//
// Contract:
//   - resolve({ surface, action, bubbleId, sessionId, args?, profile?, envelope? }) →
//       { allow: true }
//       | { allow: false, reason, code: 'ACCESS_DENIED' | 'APPROVAL_REQUIRED' | ... }
//   - Routes through lib/permission-manager.evaluate(profile, tool) — the SAME
//     function agent-loop.js:1302 calls. So dispatcher and agent-loop share one
//     authorization source; no duplicate policy table.
//   - Profile resolution:
//       * If caller passes req.profile, use it.
//       * Else if req.envelope.access is set, map via PERMISSION_PROFILE_FOR_ACCESS.
//       * Else default to 'unattended-safe-mode' (fail-closed for background).
//   - Never throws across the boundary; failures return {allow:false, reason}.
//
// Failures:
//   ACCESS_DENIED       — verdict.action === 'deny'
//   APPROVAL_REQUIRED   — verdict.action === 'ask' (caller needs user decision)
//   GATE_UNAVAILABLE    — permission-manager missing (fail-closed for destructive)

let _pm = null;
let _pmErr = null;
try { _pm = require('./permission-manager'); } catch (e) { _pmErr = e; }

// Map the dispatcher-friendly envelope.access labels to permission-manager profiles.
// agent-loop's toolContext.permissionProfile is the same axis; reusing the mapping
// keeps dispatcher + agent-loop verdicts reproducible.
const PERMISSION_PROFILE_FOR_ACCESS = {
  'read-only':       'workspace-read-only',
  'review':          'standard',         // read OK; mutations ask
  'agent-actions':   'trusted',          // agent works freely; only irreversible asks
  'full-system':     'dangerous',        // allow all (operator takes responsibility)
  // Sensible fallbacks for missing labels
  'chat':            'standard',
  'work':            'unattended-safe-mode',
  'unattended':      'unattended-safe-mode',
};

// Actions that mint sessions or destroy state — these ALWAYS go through the gate.
// Per spec: DELETE, BRANCH, SEND_AGENT. We also include EXPORT and REGENERATE
// because they write or re-fire state the operator may want to gate.
const GATED_ACTIONS = new Set([
  'delete',
  'branch',
  'send_agent',
  'export',
  'regenerate',
]);

function _isGated(action) {
  return GATED_ACTIONS.has(String(action || ''));
}

function _resolveProfile(req) {
  if (req.profile && typeof req.profile === 'string') return req.profile;
  const access = (req.envelope && req.envelope.access) || req.access || 'unattended';
  return PERMISSION_PROFILE_FOR_ACCESS[access] || 'unattended-safe-mode';
}

function resolve(req) {
  if (!req || typeof req !== 'object') {
    return { allow: false, reason: 'request must be an object', code: 'INVALID_ARGS' };
  }
  const action = String(req.action || '');
  if (!_isGated(action)) {
    // Non-gated actions pass; per spec only destructive + minting actions consult the gate.
    return { allow: true };
  }
  if (!_pm || typeof _pm.evaluate !== 'function') {
    // Fail closed on destructive actions when the gate itself is unavailable.
    return {
      allow: false,
      reason: `permission-manager not loadable: ${_pmErr && _pmErr.message}`,
      code: 'GATE_UNAVAILABLE',
    };
  }

  const profile = _resolveProfile(req);
  let verdict;
  try {
    verdict = _pm.evaluate(profile, action);
  } catch (e) {
    return { allow: false, reason: `permission-manager.evaluate threw: ${e.message}`, code: 'GATE_UNAVAILABLE' };
  }
  if (!verdict || !verdict.action) {
    return { allow: false, reason: `empty verdict for profile=${profile} action=${action}`, code: 'GATE_UNAVAILABLE' };
  }

  if (verdict.action === 'allow' || verdict.action === 'defer') return { allow: true, profile, verdict: verdict.action };
  if (verdict.action === 'deny')  return { allow: false, reason: verdict.reason || `denied by profile "${profile}"`, code: 'ACCESS_DENIED', profile };
  if (verdict.action === 'ask')   return { allow: false, reason: verdict.reason || `approval required at profile "${profile}"`, code: 'APPROVAL_REQUIRED', profile };

  // Unknown verdict shape → fail closed.
  return { allow: false, reason: `unknown verdict action "${verdict.action}"`, code: 'ACCESS_DENIED', profile };
}

module.exports = {
  resolve,
  GATED_ACTIONS,
  PERMISSION_PROFILE_FOR_ACCESS,
  // Test helpers
  _isGated,
  _resolveProfile,
  _state: () => ({ pmOk: !!_pm, pmErr: _pmErr && _pmErr.message }),
};
