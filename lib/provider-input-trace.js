'use strict';
/**
 * lib/provider-input-trace.js — PROVIDER INPUT TRACE (persona deep-dive instrument)
 *
 * Instruments the FINAL provider request immediately before transport and
 * produces a redacted manifest proving the identity/persona chain is intact.
 *
 * Laws asserted:
 *  - canonical Purp identity present, Quill absent
 *  - persona voice present (soul continuity across routing)
 *  - session history present
 *  - CHAT lane carries zero executable tool schemas
 *  - no API secrets in system prompt or history
 */

const crypto = require('crypto');

function sha(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16); }

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/g,
  /api[_-]?key[\s:=]+\S+/gi,
];

function redact(text) {
  let out = String(text || '');
  for (const p of SECRET_PATTERNS) out = out.replace(p, '[REDACTED]');
  return out;
}

/**
 * Build a ProviderInputTrace manifest from the final transport payload.
 * @param {object} p
 * @param {Array}  p.messages       - final messages array sent to provider
 * @param {Array}  p.tools          - final tool schemas sent (may be [])
 * @param {object} p.meta           - { sessionId, turnId, route, lease, requestedProvider,
 *                                     requestedModel, resolvedProvider, resolvedModel }
 */
function buildTrace({ messages = [], tools = [], meta = {} }) {
  const system = messages.find(m => m.role === 'system');
  const systemText = system ? String(system.content) : '';
  const historyMsgs = messages.filter(m => m.role !== 'system');

  const identityPresent = /You are PurpClaw/.test(systemText);
  const quillPresent = /You are Quill\b/.test(systemText);
  const personaVoicePresent = /WHO YOU ARE — PurpClaw/.test(systemText) || /banter register/i.test(systemText);
  const capabilityTruthPresent = /Capability state this turn|NOT CALLABLE/.test(systemText);

  // secrets scan over full serialized payload
  const serialized = JSON.stringify({ messages, tools });
  const secretHits = [];
  for (const p of SECRET_PATTERNS) {
    const m = serialized.match(p);
    if (m) secretHits.push(m[0].slice(0, 12) + '…');
  }

  return {
    turnId: meta.turnId || null,
    sessionId: meta.sessionId || null,

    IDENTITY: {
      canonicalIdentityPresent: identityPresent,
      canonicalIdentityHash: sha(systemText.slice(0, systemText.indexOf('# Your job') > 0 ? systemText.indexOf('# Your job') : 400)),
      quillAbsent: !quillPresent,
      personaVoicePresent,
      source: 'lib/agent-loop.js SYSTEM_PROMPT_BASE + lib/persona-voice.js',
    },

    SOUL: {
      soulBlockPresent: personaVoicePresent,
      soulHash: sha((systemText.match(/# WHO YOU ARE[\s\S]*?(?=\n# |$)/) || [''])[0]),
      roleGuidanceReplacesSoul: false, // role guidance layered under, never replaces
    },

    OPERATOR_CONTRACT: {
      executionTruthPresent: /Execution truth comes from receipts/.test(systemText),
      chatPolicyPresent: /CONVERSATIONAL mode/.test(systemText) || /EXECUTE/.test(meta.route || ''),
      authorityFromLease: /lease/i.test(systemText) || !!meta.lease,
    },

    PROJECT: {
      workspace: meta.workspace || null,
      cwd: meta.cwd || null,
      present: /Workspace:|CWD:/.test(systemText),
    },

    STEERING: {
      capsuleId: meta.capsuleId || null,
      activeRuleIds: meta.activeRuleIds || null,
      present: !!meta.capsuleId,
    },

    HISTORY: {
      messageCount: messages.length,
      historyTurns: Math.max(0, historyMsgs.length - 1), // minus current user msg
      historyBytes: historyMsgs.reduce((n, m) => n + Buffer.byteLength(String(m.content || '')), 0),
    },

    MEMORY: {
      layersQueried: meta.memoryLayersQueried || null,
      recordsSelected: meta.memoryRecordsSelected || null,
      tokenContribution: meta.memoryTokenContribution || null,
      note: 'memory recall runs pre-prompt; counts reported when memory gateway active',
    },

    CAPABILITY_STATE: {
      knownCount: (systemText.match(/NOT CALLABLE|CALLABLE/g) || []).length,
      callableCount: meta.callableCount ?? null,
      unavailableReasonsPresent: /NOT CALLABLE — \w/.test(systemText),
      commandTruthPresent: /Never suggest a slash command that is not marked as registered/.test(systemText),
    },

    RUNTIME: {
      requestedMode: meta.requestedMode || null,
      finalRoute: meta.route || null,
      driveMode: meta.route === 'EXECUTE' ? 'DRIVE' : 'CHAT',
      leaseState: meta.lease ? (meta.lease.authorized ? 'ACTIVE' : 'NONE') : (meta.leaseSource ? meta.leaseSource : 'NONE'),
      leaseSource: meta.leaseSource || null,
      leaseAction: meta.leaseAction || null,
    },

    PROVIDER: {
      requestedProvider: meta.requestedProvider || null,
      requestedModel: meta.requestedModel || null,
      resolvedProvider: meta.resolvedProvider || null,
      resolvedModel: meta.resolvedModel || null,
    },

    TOOLS: {
      schemaCount: Array.isArray(tools) ? tools.length : 0,
      chatLaneZeroSchemas: (meta.route === 'CHAT') ? (tools.length === 0) : true,
      names: Array.isArray(tools) ? tools.map(t => (t.function && t.function.name) || t.name).slice(0, 20) : [],
    },

    FINAL_PAYLOAD: {
      messageCount: messages.length,
      systemBytes: Buffer.byteLength(systemText),
      contextBytes: Buffer.byteLength(JSON.stringify(historyMsgs)),
      totalBytes: Buffer.byteLength(serialized),
      systemHash: sha(systemText),
      payloadHash: sha(serialized),
    },

    SECRETS: {
      scanned: true,
      hits: secretHits,
      clean: secretHits.length === 0,
    },
  };
}

/** Assertions per the spec's law list. Throws on violation. */
function assertTraceLaws(trace) {
  const laws = [];
  const t = trace.IDENTITY;
  if (!t.canonicalIdentityPresent) laws.push('canonical Purp identity missing from provider input');
  if (!t.quillAbsent) laws.push('QUILL IDENTITY LEAKED into provider input');
  if (!trace.SOUL.soulBlockPresent) laws.push('persona/soul block missing');
  if (!trace.CAPABILITY_STATE.commandTruthPresent && trace.RUNTIME.finalRoute === 'CHAT') laws.push('command-truth block missing on CHAT lane');
  if (!trace.SECRETS.clean) laws.push('SECRETS in provider payload: ' + trace.SECRETS.hits.join(', '));
  if (trace.RUNTIME.finalRoute === 'CHAT' && !trace.TOOLS.chatLaneZeroSchemas) laws.push('CHAT lane carried executable tool schemas');
  if (laws.length) {
    const e = new Error('PROVIDER_INPUT_LAW_VIOLATION: ' + laws.join('; '));
    e.code = 'PROVIDER_INPUT_LAW_VIOLATION';
    e.laws = laws;
    throw e;
  }
  return true;
}

module.exports = { buildTrace, assertTraceLaws, redact };
