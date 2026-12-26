'use strict';
/**
 * babysitter/claim-gate — thin adapter over lib/execution-claim-gate.js.
 * DONE-vs-CLAIMED_DONE: a completion claim is only accepted when real tool
 * evidence in this run supports it. The heavy lifting (claim detection,
 * evidence matching, correction synthesis) lives in the existing gate;
 * this adapter normalizes the call shape used by agent-loop.
 */

const core = require('../execution-claim-gate');

function evaluate({ prompt = '', reply = '', evidence = [], toolTrace = [] } = {}) {
  // toolTrace entries {tool, args, result} become core-style evidence. Raw
  // evidence[] is normalized too — every entry must carry .ok and .kinds for
  // the core evaluator to classify it.
  const ev = (Array.isArray(evidence) && evidence.length ? evidence : [])
    .concat((toolTrace || []).map((t, i) => ({ tool: t.tool, args: t.args || {}, result: t.result || {} })))
    .map((e, i) => e && Array.isArray(e.kinds)
      ? e
      : core.evidenceEntry(e.tool || 'unknown', (e.args || {}), (e.result !== undefined ? e.result : { ok: e.ok !== false }), i));

  const verdict = core.evaluate({ prompt, reply, evidence: ev });

  // Path-target cross-check: if the prompt names a concrete file target and
  // successful mutation evidence exists, the mutated path must match the
  // claimed one (the core enforces this only for the observation step).
  const issues = Array.isArray(verdict.issues) ? [...verdict.issues] : [];
  let ok = verdict.ok !== false;
  if (ok && ev.length) {
    const claimed = _extractClaimedPath(prompt);
    if (claimed) {
      const mutations = ev.filter(e => e && e.ok && Array.isArray(e.kinds) && e.kinds.includes('mutation'));
      if (mutations.length && !mutations.some(m => _samePath(m.path, claimed))) {
        ok = false;
        issues.push({
          kind: 'mutation',
          code: 'WRONG_TARGET_PATH',
          message: `Evidence targets a different path than the request ("${claimed}").`,
        });
      }
    }
  }

  return {
    ok,
    issues,
    expected: verdict.expected || null,
    claims: verdict.claims || null,
    correctionMessage: !ok ? core.correctionMessage(verdict) : null,
    heldMessage: !ok ? core.heldMessage(verdict) : null,
    postconditionCalls: !ok ? core.postconditionCalls(verdict, ev) : [],
  };
}

// Pull a plausible explicit file target out of an imperative ask.
function _extractClaimedPath(prompt = '') {
  const m = String(prompt).match(/\b(?:file|path)\s+([\w\-./\\]+\.[A-Za-z0-9]{1,6})\b/i)
    || String(prompt).match(/\b([\w\-]+(?:\/[\w\-]+)*\.[A-Za-z0-9]{1,6})\b/);
  return m ? m[1] : null;
}

function _samePath(a, b) {
  if (!a || !b) return false;
  return String(a).replace(/\\/g, '/').toLowerCase() === String(b).replace(/\\/g, '/').toLowerCase();
}

module.exports = { evaluate };
