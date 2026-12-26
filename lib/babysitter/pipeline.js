'use strict';
/**
 * babysitter/pipeline.js — per-turn gate façade (Capability Gate + events)
 *
 * GATE LAW: semantic intent narrows WHICH tools may reach the provider when a
 * lease is active. It never GRANTS execution (that is the lease's job — see
 * unified_api.js GATE 1). This module only ever NARROWS an already-authorized
 * tool set; it can never widen it.
 */

const TA = require('../turn-authority');
const IC = TA.INTENT_CLASSES;

// Intent-class → allowed tool-name substrings. A tool passes if its name
// contains any substring (case-insensitive). EXECUTE/COMMAND/CONTINUE/RETRY/
// STEER/MODIFY = full set (no narrowing). Empty allowlist = no tools pass.
const INTENT_TOOL_ALLOWLIST = Object.freeze({
  [IC.STATUS_QUERY]: ['status', 'health', 'list', 'get_', 'read', 'search', 'query', 'whoami', 'mission'],
  [IC.PROVENANCE_QUERY]: ['read', 'search', 'query', 'ledger', 'proof', 'event', 'log'],
  [IC.AGENT_CONTROL]: ['agent', 'soul', 'crew', 'spawn', 'list', 'status'],
  // Pure conversation never executes even if a lease somehow lingers.
  [IC.CHAT]: [],
  [IC.QUESTION]: [],
});

function _toolName(t) {
  return String((t && t.function && t.function.name) || (t && t.name) || '');
}

/** True when the intent class has NO narrowing rule (= full set). */
function isUnrestricted(intentClass) {
  return !Object.prototype.hasOwnProperty.call(INTENT_TOOL_ALLOWLIST, intentClass);
}

/**
 * Capability Gate: narrow an authorized tool list by intent class.
 * @param {{intentClass:string, tools:Array, route:string, leaseSource:(string|null)}} p
 * @returns {{tools:Array, denied:string[], narrowed:boolean}}
 */
function capabilityGate({ intentClass, tools, route, leaseSource }) {
  const all = Array.isArray(tools) ? tools : [];
  if (!leaseSource || isUnrestricted(intentClass)) {
    return { tools: all, denied: [], narrowed: false };
  }
  const allow = INTENT_TOOL_ALLOWLIST[intentClass] || [];
  const lowerAllow = allow.map(s => s.toLowerCase());
  const kept = [];
  const denied = [];
  for (const t of all) {
    const n = _toolName(t).toLowerCase();
    if (lowerAllow.some(s => n.includes(s))) kept.push(t);
    else denied.push(_toolName(t));
  }
  return { tools: kept, denied, narrowed: true };
}

// ─── BABYSITTER LOOP WIRING: drift detector + state packet roll-forward ────

const sp = (() => { try { return require('./state-packet'); } catch { return null; } })();
const DD = (() => { try { return require('./drift-detector'); } catch { return null; } })();

// Mutation-shaped tool names — executing one under a conversational intent is
// an instant drift flag regardless of file-path heuristics.
const MUTATION_TOOL_RE = /^(write|create|delete|edit|update|remove|move|rename|install|uninstall|kill|restart|shutdown|execute|run)/i;
const DRIFT_CHECK_EVERY = 3;   // tool calls between drift evaluations
let _callsSinceCheck = 0;

/**
 * Called by agent-loop after every completed tool step.
 * Rolls the state packet forward and evaluates deterministic drift.
 */
function recordToolStep({ prompt, tool, ok, argsPreview }) {
  const packet = sp ? sp.beginFromTurn({ prompt, intentClass: null }) : null;
  if (packet && sp) {
    sp.patch({
      lastTool: tool,
      toolCallDelta: 1,
      filesTouched: _extractPaths(argsPreview),
    });
  }
  _callsSinceCheck++;
  if (!DD) return;
  if (_callsSinceCheck % DRIFT_CHECK_EVERY !== 0) return;

  const verdict = DD.evaluate({
    rootRequest: packet ? packet.rootRequest : (prompt ? { text: String(prompt) } : null),
    recentTools: [tool],
    mutationTool: MUTATION_TOOL_RE.test(String(tool || '')),
    filesTouched: packet ? packet.filesTouched : _extractPaths(argsPreview),
    nextActions: packet ? packet.nextActions : [],
  });
  try {
    const { announce } = require('../events');
    announce.tool('gate', {
      source: 'babysitter', step: 'drift_check',
      score: verdict.score, flagged: verdict.flagged,
      reasons: verdict.reasons, steering: verdict.steering || null,
    });
  } catch { /* eventbus down — detection still logged below */ }
  if (verdict.flagged) {
    console.warn(`[babysitter] DRIFT score=${verdict.score} reasons=${JSON.stringify(verdict.reasons)}`);
  }
}

// Pull plausible file paths out of a tool-arguments preview (no FS access).
function _extractPaths(preview) {
  if (!preview) return [];
  const out = [];
  const re = /[A-Za-z0-9_\-./\\]{3,}\.(js|mjs|cjs|ts|tsx|json|md|yaml|yml|py|sh|bat|cmd|sql|html|css|env)/g;
  let m; let guard = 0;
  while ((m = re.exec(String(preview))) !== null && guard++ < 8) {
    if (!m[0].includes('node_modules')) out.push(m[0]);
  }
  return out;
}

module.exports = { capabilityGate, isUnrestricted, INTENT_TOOL_ALLOWLIST, recordToolStep,
  // Babysitter loop-facing surface (re-exported so agent-loop needs one require).
  statePacket: require('./state-packet'),
  drift: require('./drift-detector'),
  claimGate: require('../execution-claim-gate'),
  reAnchor: require('./re-anchor').reAnchor };
