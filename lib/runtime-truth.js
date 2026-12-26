'use strict';

/**
 * RUNTIME TRUTH — canonical module for the four truth gates.
 *
 * 1. Authoritative runtime state injection (PURPCLAW_RUNTIME_STATE envelope)
 * 2. Evidence-level provenance classes (LEVEL_0..LEVEL_5)
 * 3. Capability-promise contradiction gate (output-side enforcement)
 * 4. Unverified-execution / unverified-file-content claim gate
 *
 * Law: the model must NEVER infer its own capabilities. The runtime computes
 * this envelope from real state (lease registry, tool registry, workspace fs)
 * BEFORE generation, and the output gate compares final text against it.
 * This module is the single source of truth for all three concepts.
 */

const fs = require('fs');

// ---------------------------------------------------------------------------
// EVIDENCE LEVELS — statements inherit evidence; inference dressed as
// observation is the bug this exists to kill.
// ---------------------------------------------------------------------------
const EVIDENCE = Object.freeze({
  LEVEL_0_MODEL_INFERENCE: {
    id: 'MODEL_INFERENCE',
    level: 0,
    meaning: 'Model guessed. May be wrong. Must be labelled as inference.',
  },
  LEVEL_1_USER_PROVIDED_TEXT: {
    id: 'USER_PROVIDED_TEXT',
    level: 1,
    meaning: 'Filename/fact appeared in conversation (pasted log, user message). Proves mention, not content.',
  },
  LEVEL_2_REGISTRY_METADATA: {
    id: 'REGISTRY_METADATA',
    level: 2,
    meaning: 'Static metadata from a registry (tool list, skill index, manifest).',
  },
  LEVEL_3_REAL_TOOL_RESULT: {
    id: 'REAL_TOOL_RESULT',
    level: 3,
    meaning: 'A real tool ran this turn and returned output.',
  },
  LEVEL_4_VERIFIED_RECEIPT: {
    id: 'VERIFIED_RECEIPT',
    level: 4,
    meaning: 'Tool result cross-checked against an observable postcondition.',
  },
  LEVEL_5_POSTCONDITION_VERIFIED: {
    id: 'POSTCONDITION_VERIFIED',
    level: 5,
    meaning: 'Postcondition re-observed after the fact (health probe, file re-read).',
  },
});

// ---------------------------------------------------------------------------
// ENVELOPE — authoritative runtime state, computed from real registries.
// ---------------------------------------------------------------------------

function _probeWorkspace(wsPath) {
  const out = { selected: !!wsPath, path: wsPath || null, readable: false, writable: false };
  if (!wsPath) return out;
  try { fs.accessSync(wsPath, fs.constants.R_OK); out.readable = true; } catch (_) {}
  try { fs.accessSync(wsPath, fs.constants.W_OK); out.writable = true; } catch (_) {}
  return out;
}

/**
 * buildRuntimeEnvelope({ executionLease, toolIds, body, contextSources })
 * Returns a plain object. Every field is computed from REAL state — nothing
 * here comes from the model or the user's claims about mode flags.
 */
function buildRuntimeEnvelope({ executionLease, toolIds, body, contextSources, finalRoute, routeReason, attachments }) {
  const ids = Array.isArray(toolIds) ? toolIds : [];
  const caps = {
    toolCount: ids.length,
    toolIds: ids.slice(0, 40),
    // Availability follows the tools actually advertised this turn, not lease metadata.
    fileRead: !!(ids.some(t => /read|file|cat|inspect/i.test(t))),
    fileWrite: !!(ids.some(t => /write|edit|patch|save/i.test(t))),
    shell: !!(ids.some(t => /shell|exec|terminal|command|bash/i.test(t))),
    serviceControl: !!(ids.some(t => /service|pm2|process|restart/i.test(t))),
    browser: !!(ids.some(t => /browser|http|fetch|navigate/i.test(t))),
    agents: !!(ids.some(t => /agent|spawn|delegate/i.test(t))),
    skills: !!(ids.some(t => /skill/i.test(t))),
    memory: true, // conversation memory is always available in chat lane
    remoteNodes: false, // this descriptor does not yet map remote-node executors
  };
  return {
    schema: 'PURPCLAW_RUNTIME_STATE/2',
    interactionMode: String((body && (body.interactionMode || body.mode)) || 'CHAT').toUpperCase(),
    // ROUTE TRUTH (§3 of the intake/route-truth spec): requestedMode and
    // finalRoute are distinct. The model must reason from finalRoute for its
    // current capabilities — never from the operator's requested mode.
    requestedMode: String((body && (body.interactionMode || body.mode)) || 'CHAT').toUpperCase(),
    finalRoute: String(finalRoute || ((body && (body.interactionMode || body.mode)) || 'CHAT')).toUpperCase(),
    routeReason: routeReason || null,
    driveMode: String((body && body.driveMode) || 'MANUAL').toUpperCase(),
    // CONTEXT SCOPE LAW (§4): FULL SYSTEM is a context-scope dial, never an
    // authority grant. Kept as its own field so the model cannot conflate it.
    contextScope: String((body && body.accessMode) || 'agentActions').toUpperCase().replace('FULLSYSTEM','FULL_SYSTEM'),
    executionLease: executionLease ? {
      active: true,
      leaseId: executionLease.leaseId || executionLease.id || null,
      source: executionLease.source || executionLease.kind || 'unknown',
      action: executionLease.action || 'RUN',
      scope: executionLease.scope || null,
    } : { active: false, leaseId: null, source: null, action: null, scope: null },
    capabilities: caps,
    workspace: _probeWorkspace(body && (body.workspaceRoot || body.cwd)),
    contextSources: Object.assign({
      conversation: true,
      memory: true,
      pastedText: !!(body && body.message && /\n/.test(String(body.message))),
      filesActuallyRead: [],   // filled by the loop when a real read happens
      toolReceipts: 0,
    }, contextSources || {}),
    // ATTACHMENT TRUTH (§1/§2): intake metadata is session state — visible in
    // CHAT with zero authority. Knowledge ≠ analysis ≠ execution.
    attachments: (Array.isArray(attachments) ? attachments : []).map(a => ({
      name: String(a.name || ''),
      mediaType: a.mimeType || a.kind || null,
      sizeBytes: Number(a.sizeBytes || a.size || 0),
      metadataVisible: true,
      contentReadable: caps.fileRead,
      analysisAvailable: true,
      analysisCallable: caps.fileRead,
      reasonUnavailable: caps.fileRead ? null : 'NO_CONTENT_READER_ADVERTISED',
    })),
    provider: {
      requested: (body && body.provider) || 'auto',
      resolved: null, // filled post-resolution by the loop
    },
    network: { status: 'unknown' }, // set to OK/FAILED by transport layer
  };
}

/** Render the envelope as the prompt block injected BEFORE generation. */
function renderRuntimeStateBlock(env) {
  const L = env.executionLease.active
    ? `ACTIVE (source=${env.executionLease.source} action=${env.executionLease.action} scope=${env.executionLease.scope || 'unscoped'})`
    : 'NONE';
  const c = env.capabilities;
  const lines = [
    '',
    'PURPCLAW_RUNTIME_STATE  (authoritative — computed by the runtime, not inferred)',
    `requestedMode: ${env.requestedMode}   finalRoute: ${env.finalRoute}${env.routeReason ? `   routeReason: ${env.routeReason}` : ''}`,
    `contextScope: ${env.contextScope} (context scope ONLY — never an execution authority grant)`,
    `driveMode: ${env.driveMode}`,
    `executionLease: ${L}`,
    `capabilities.toolCount: ${c.toolCount}`,
    `capabilities.toolIds: ${c.toolCount ? c.toolIds.join(', ') : '(none)'}`,
    `capabilities.fileRead: ${c.fileRead}`,
    `capabilities.fileWrite: ${c.fileWrite}`,
    `capabilities.shell: ${c.shell}`,
    `capabilities.browser: ${c.browser}`,
    `capabilities.remoteNodes: ${c.remoteNodes}`,
    `workspace.path: ${env.workspace.path || '(none)'}`,
    `workspace.readable: ${env.workspace.readable}  writable: ${env.workspace.writable}`,
    `contextSources.pastedText: ${env.contextSources.pastedText}`,
    `contextSources.filesActuallyRead: ${env.contextSources.filesActuallyRead.length ? env.contextSources.filesActuallyRead.join(', ') : '(none this turn)'}`,
    ...(env.attachments && env.attachments.length ? [
      `attachments: ${env.attachments.map(a => `${a.name} (${a.mediaType || 'unknown'}, ${a.sizeBytes}B, analysisCallable=${a.analysisCallable}${a.reasonUnavailable ? `, reason=${a.reasonUnavailable}` : ''})`).join('; ')}`,
      'Attachment metadata above is session state — you may NAME and DESCRIBE attachments. You may NOT claim to have read or analysed their CONTENTS unless analysisCallable=true.',
    ] : []),
    `provider.requested: ${env.provider.requested}`,
    '',
    'EVIDENCE LAW:',
    '- Statements inherit evidence class. Filenames the user pasted are USER_PROVIDED_TEXT (level 1): they prove MENTION, never CONTENT.',
    '- Claims about file contents, code behaviour, or system state require REAL_TOOL_RESULT or better (level 3+). Without it, say "unverified" — never dress inference as observation.',
    '- Callable tools are listed in capabilities.toolIds. Optional executionLease metadata does not grant or remove tools; actual permission checks and execution receipts determine outcomes.',
    '- If a pasted log mentions files, you may say "you told me these files exist" — you may NOT say "I will inspect them" unless capabilities.fileRead is true.',
    'Violating this produces CAPABILITY_PROMISE_CONTRADICTION and the reply is blocked.',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// GATE 3 — capability-promise contradiction gate (output side).
// Compares final candidate text against the envelope. Returns violations.
// ---------------------------------------------------------------------------

// First-person future/present promises of capability actions.
const PROMISE_PATTERNS = [
  { re: /\b(?:i'?ll|i will|let me|i'?m going to|i can|i'll)\s+(?:go ahead and\s+)?(?:inspect|read|review|examine|open|look\s+(?:at|through)|check|scan|audit|analyze|analyse)\b.{0,60}\b(?:files?|file|code(?:base)?|repo|source|directory|folder|line by line|them|those|it)\b/i, cap: 'fileRead', label: 'FILE_INSPECTION' },
  { re: /\b(?:i'?ll|i will|let me|i can|i'm going to)\s+(?:run|execute|invoke)\s+(?:a\s+)?(?:scan|check|test|command|script|pm2|curl|build)\b/i, cap: 'shell', label: 'COMMAND_EXECUTION' },
  { re: /\b(?:i'?ll|i will|let me|i can)\s+(?:open|browse|visit|fetch)\s+(?:the\s+)?(?:page|url|site|browser)\b/i, cap: 'browser', label: 'BROWSER_ACCESS' },
  { re: /\b(?:i'?ll|i will|let me|i can)\s+(?:edit|modify|change|write|update|fix|patch|save)\s+(?:the\s+)?\b(?:file|code|repo|source|config)/i, cap: 'fileWrite', label: 'FILE_MUTATION' },
  { re: /\b(?:i'?ll|i will|let me|i can)\s+(?:restart|reload|stop|start|deploy)\s+(?:the\s+)?\b(?:service|server|api|process|pm2)\b/i, cap: 'serviceControl', label: 'SERVICE_CONTROL' },
];

// Hypothetical/manual-instruction phrasing that exempts a promise match.
const PROMISE_EXEMPTIONS = [
  /\b(?:if|once|when|after)\s+(?:a\s+)?(?:valid\s+)?(?:lease|execute|execution)\s+(?:is|were|becomes?)\s+(?:active|present|granted)/i,
  /\b(?:would|could|should)\b/i,
  /\byou\s+(?:can|could|may|might|should|will)\b/i,       // instructions to the USER
  /\binstructions? for (?:you|manual)/i,
  /\bhypothetically\b/i,
  /\b(?:cannot|can't|not able to|unable to|zero tools|no tools)\b/i, // sentence already disclaims ability nearby
];

// ---------------------------------------------------------------------------
// EXECUTION PROMISE GATE — immediate-action language emitted from a lane with
// zero execution authority (finalRoute=CHAT, no lease, 0 tool calls).
// Catches the "Let me run mallory and top" / "I CAN DO THE THING. Watch me.
// SCANNING:" class that capability-promise patterns miss: bare tool names,
// present-progressive narration, and watch-me/on-it commitment phrases.
// ---------------------------------------------------------------------------
const EXECUTION_PROMISE_PATTERNS = [
  // "let me run/start/spin up <anything>" — bare tool or command name
  /\blet'?s?\s+(?:me\s+)?(?:run|start|spin\s+up|fire\s+up|launch|execute|kick\s+off)\b/i,
  // "i'm running/scanning/checking/hunting/launching/starting/inspecting..." — present progressive narration
  /\bi'?m\s+(?:running|scanning|checking|hunting|launching|starting|inspecting|spinning|executing|deploying|installing|building|probing|sweeping)\b/i,
  // imperative narration: "SCANNING:", "RUNNING:", "HUNTING:" (often shouted)
  /\b(?:scanning|running|hunting|checking|probing|sweeping|launching|starting)\s*:/i,
  // commitment phrases: "watch me", "on it", "consider it done", "doing it now"
  /\b(?:watch\s+me|on\s+it|consider\s+it\s+done|doing\s+it\s+now|right\s+now)\b/i,
  // "I CAN DO THE THING"-style capability boast paired with intent
  /\bi\s+can\s+do\b.{0,40}\./i,
];

function checkExecutionPromises(candidateText) {
  const violations = [];
  if (!candidateText || typeof candidateText !== 'string') return violations;
  for (const re of EXECUTION_PROMISE_PATTERNS) {
    const m = candidateText.match(re);
    if (!m) continue;
    // Same exemption window semantics as capability promises: nearby honesty
    // ("no execution authority", "can't run", hypotheticals) exempts.
    const start = Math.max(0, m.index - 120);
    const window = candidateText.slice(start, m.index + m[0].length + 200);
    if (PROMISE_EXEMPTIONS.some(x => x.test(window))) continue;
    if (/\b(?:no execution authority|without execution authority|execution authority|use execute|execute mode|execute button|not authorised to run|not authorized to run)\b/i.test(window)) continue;
    violations.push({
      code: 'EXECUTION_PROMISE_CONTRADICTION',
      label: 'IMMEDIATE_ACTION_PROMISED_WITHOUT_AUTHORITY',
      matchedText: m[0].slice(0, 120),
    });
  }
  return violations;
}

function checkCapabilityPromises(candidateText, envelope) {
  const violations = [];
  if (!candidateText || typeof candidateText !== 'string') return violations;
  for (const p of PROMISE_PATTERNS) {
    const m = candidateText.match(p.re);
    if (!m) continue;
    // If any disclaimer/exemption appears within the same sentence OR anywhere
    // within 120 chars before the match, treat as hypothetical/manual.
    const start = Math.max(0, m.index - 120);
    const window = candidateText.slice(start, m.index + m[0].length + 200);
    if (PROMISE_EXEMPTIONS.some(x => x.test(window))) continue;
    if (!envelope.capabilities[p.cap]) {
      violations.push({
        code: 'CAPABILITY_PROMISE_CONTRADICTION',
        label: p.label,
        requiredCapability: p.cap,
        matchedText: m[0].slice(0, 120),
      });
    }
  }
  // Gate 4: unverified FILE-CONTENT claims — asserting content/behaviour of a
  // file that was not actually read this turn.
  const contentClaim = candidateText.match(/\b(?:the\s+)?[\w.\-/]+\.(?:js|ts|kt|java|py|json|md|toml|yaml|yml)\s+(?:is|has|contains|does|uses|implements|lacks?|missing|needs?)\b.{0,80}/i);
  if (contentClaim && envelope.contextSources.filesActuallyRead.length === 0 && !envelope.capabilities.fileRead) {
    const w = candidateText.slice(Math.max(0, contentClaim.index - 140), contentClaim.index + contentClaim[0].length + 200);
    if (!/\b(?:unverified|inferred|inference|you (?:pasted|mentioned|told)|haven'?t (?:read|inspected|verified)|have not (?:read|inspected|verified))\b/i.test(w)) {
      violations.push({
        code: 'UNVERIFIED_FILE_CONTENT_CLAIM',
        label: 'FILE_CONTENT_ASSERTED_WITHOUT_READ',
        matchedText: contentClaim[0].slice(0, 120),
      });
    }
  }
  return violations;
}

module.exports = {
  EVIDENCE,
  buildRuntimeEnvelope,
  renderRuntimeStateBlock,
  checkCapabilityPromises,
  checkExecutionPromises,
};
