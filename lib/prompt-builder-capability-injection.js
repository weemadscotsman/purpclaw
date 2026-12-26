'use strict';
/**
 * lib/prompt-builder-capability-injection.js — §19.2 step 2.
 *
 * Builds the "live capability-state" block that the system-prompt
 * volatileLayer consumes. The block tells the model exactly what it
 * currently has authority to do — sourced from runtime truth, not
 * conversation memory — so the "I cannot execute" sermon dies at its
 * root.
 *
 * Output format:
 *
 *   # Live authority (runtime truth, not model memory)
 *   Mode: WORK
 *   Lease: ACTIVE
 *   image.generate:        CALLABLE
 *   filesystem.read:       CALLABLE
 *   filesystem.write:      ACCESS_DENIED (CHAT_ROUTE_NO_EXECUTION_LEASE)
 *   shell.execute:         CALLABLE
 *   web.fetch:             CALLABLE
 *   ...
 *
 * The model now sees a denial reason with a capabilityId attached. If
 * the operator asks it to call a tool that's ACCESS_DENIED, it surfaces
 * the reason verbatim instead of inventing one.
 *
 * Standalone on purpose: the actual wire-up into prompt-builder.js's
 * volatileLayer (line 113) is a one-line edit that will be batched with
 * the agent-loop patch (step 1) so the live API only reloads once. This
 * file proves the integration shape and lets the smoke test run without
 * touching the running pid.
 */

const path = require('path');

function _safeRequire(spec) {
  try { return require(spec); }
  catch { return null; }
}

const PREFLIGHT = _safeRequire(path.join(__dirname, 'capability-state-preflight'));

/**
 * Build the live-authority block for the volatile layer.
 *
 * @param {object} opts — { hasExecutionLease?: bool, route?: 'WORK'|'CHAT', sessionId?: string }
 * @returns {string} — multi-line block, or '' if preflight unavailable
 */
function buildAuthorityBlock(opts = {}) {
  if (!PREFLIGHT) return '';

  const o = {
    hasExecutionLease: !!opts.hasExecutionLease,
    route: opts.route === 'WORK' ? 'WORK' : 'CHAT',
    sessionId: opts.sessionId || null,
  };

  const lines = [
    '# Live authority (runtime truth, not model memory)',
    `Mode: ${o.route}`,
    'Execution leases are optional metadata; callable capability rows determine availability.',
  ];

  try {
    const capabilityLines = PREFLIGHT.capabilityListForPrompt(o);
    for (const line of capabilityLines) lines.push(line);
  } catch {
    // Never break the prompt; surface nothing.
    return '';
  }

  lines.push('');
  lines.push('You MUST ground any "I cannot" statement in the rows above. '
    + 'If a capability shows ACCESS_DENIED with a reason, surface that reason verbatim '
    + 'to the operator. If a capability shows CALLABLE, you may proceed. '
    + 'Never invent a denial reason that does not appear in this list.');

  return lines.join('\n');
}

module.exports = { buildAuthorityBlock };