'use strict';

const crypto = require('crypto');

/**
 * Deterministic completion-claim gate.
 *
 * LLM prose is not evidence. This gate compares claims such as "saved",
 * "installed" and "it's live" with the successful ordered tool trace and
 * an observable postcondition. It does not replace Accuracy Fish; Fish audits
 * broad factual claims, while this module owns the narrower execution fact:
 * did this run actually perform and verify the action it says it performed?
 */

const CLAIMS = Object.freeze({
  // P0 — Claim-scoped gate: only first-person active-voice assertions trigger
  // verification. "X was installed" is a state description (not a claim this run
  // did the installing). "I installed X" is a claim. The distinction prevents the
  // gate from demanding install verification for explanatory mentions of tools.
  mutation: [
    // "I/We have made/built/created/wrote/saved..." — active first-person claim
    /\b(?:i|we)\b.{0,60}\b(?:made|built|created|wrote|saved|updated|changed|modified|fixed|implemented|added|removed)\b/i,
    // Bare "saved/created/built it" — still first-person when reply is direct answer
    /\b(?:i|we)\b.{0,40}\b(?:saved|created|built|updated|fixed)\b/i,
    // "Here's the file" / "Done — built X" / "saved as toy.html" — explicit completion indicators
    /\b(?:here'?s?|here is|there's?|there is|done|complete|finished|saved as)\b.{0,60}\b(?:file|toy|game|artifact|build)\b/i,
  ],
  install: [
    // "I/We installed/added..." — first-person active claim
    /\b(?:i|we)\b.{0,60}\b(?:install|installed|added)\b.{0,40}\b(?:dependency|package|module|library)\b/i,
    // "It's installed" after an install attempt — completion confirmation
    /\b(?:it'?s|it is)\b.{0,40}\b(?:install|installed|added)\b/i,
  ],
  launch: [
    // "I/We opened/launched/started..." — first-person active claim
    /\b(?:i|we)\b.{0,60}\b(?:opened|launched|started|running)\b/i,
    // "It's open/live/running in the browser"
    /\b(?:it(?:'s| is)|the\s+[^.\n]{0,40}\s+is)\s+(?:now\s+)?(?:live|running|open|active)\b/i,
    // "Open it at http://127.0.0.1:..." — explicit launch instruction
    /\b(?:open|running)\s+at\s+http(?:s)?\/\//i,
  ],
  verification: [
    /\b(?:i|we)(?:'ve| have)?\s+(?:verified|tested|confirmed)\b/i,
    /\b(?:verified|tested|confirmed)\s+(?:and|successfully|working|live|the)\b/i,
  ],
});

// Phrases that are conversational/explanatory but contain action words.
// These match the CLAIMS patterns but are NOT completion claims.
const CLAIM_EXCLUSIONS = [
  /I'm trying to install/i,
  /I need to install/i,
  /I was installing/i,
  /I tried to install/i,
  /installing (?:it|the|x)/i,         // ongoing, not completed
  /(?:you|should I|I) install/i,      // question about install, not claim
  /I would (?:install|add|build)/i,    // hypothetical
  /the (?:file|code|toy) (?:was|is|has been)/i,  // passive state description
  // Meta-commentary about evidence requirements is not itself a completion claim.
  /requires? mutation evidence/i,
  /requires? (?:mutation|launch|install) (?:evidence|proof)/i,
  /no successful (?:mutation|launch|install) tool ran/i,
  /could not certify/i,
  /completion (?:held|blocked|withheld)/i,
  /mutation (?:required|needed|requested)/i,
  /without mutation evidence/i,
];

// Speech request patterns — verbal output requests via TTS.
const SPEECH_PATTERNS = /\b(?:speak|talk|voice|say\s+(?:it|this|that)|read\s+this\s+(?:aloud|out)|use\s+(?:your\s+)?voice|hear\s+(?:me\s+)?talk|verbal(?:ly)?|audib(?:le|ly))\b/i;

const PROMPT_ACTIONS = Object.freeze({
  mutation: /\b(?:make|build|create|write|edit|fix|change|modify|update|implement|add|remove)\b/i,
  install: /\binstall\b/i,
  // A runnable/viewable creative artifact is not complete while it only
  // exists on disk. The exact "make a toy" acceptance must include a real
  // launch and a later live observation, even when the operator did not spell
  // out "open it" separately.
  launch: /\b(?:open|launch|start|play|focus|toy|game|sketch)\b/i,
  // Verbal output: "talk", "speak", "say it aloud", "use your voice".
  // A pure speech request should not be gated by mutation/install/launch.
  speech: SPEECH_PATTERNS,
});

function kindsForTool(tool, args = {}, result = {}) {
  const name = String(tool || '').toLowerCase();
  const command = String(args.command || args.cmd || args.script || '');
  const kinds = new Set();

  if (/^(?:write|edit|delete|mkdir|copy|move|apply_patch)(?:_|$)/.test(name)
      || /(?:^|_)(?:write|edit|delete|create|update|patch)(?:_file)?$/.test(name)
      || /^(?:write|create)_?(?:file|text)?$/i.test(name)
      || result.stateChanged === true
      || (Array.isArray(result.artifacts) && result.artifacts.length > 0)) kinds.add('mutation');
  if (/(?:^|_)(?:install|add_dependency)$/.test(name)
      || /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b/i.test(command)) {
    kinds.add('install');kinds.add('mutation');
  }
  const openedTarget = String(args.url || args.path || result.url || result.path || '');
  const rawSourceOpen = /^(?:browser_open|open)$/.test(name)
    && /\.(?:[cm]?js|json|txt|md|css)(?:[?#].*)?$/i.test(openedTarget);
  if (!rawSourceOpen && (/^(?:browser_open|open|browser_play|app_launch|process_start|window_focus)$/.test(name)
      || /(?:^|_)(?:open|launch|start|play|focus)$/.test(name)
      || /\b(?:start|start-process)\b/i.test(command))) kinds.add('launch');
  if (/^(?:read|ls|find|grep|glob|stat|tasklist|window_list|process_list|browser_screenshot|browser_observe|browser_state)$/.test(name)
      || /(?:screenshot|observe|inspect|status|health|verify|list|read|find|query)/.test(name)) kinds.add('observe');
  if (name === 'shell' && /\b(?:test-path|get-item|dir|where|node\s+--check|require\.resolve|npm\s+(?:ls|list)|curl)\b/i.test(command)) kinds.add('observe');
  if (result.verified === true || result.verificationPassed === true
      || result.verification?.passed === true || result.verification?.ok === true) kinds.add('observe');
  // TTS tools generate speech audio — an action, not a mutation.
  if (/tts|speech|speak|voice/i.test(name)) kinds.add('speech');
  return [...kinds];
}

function evidenceEntry(tool, args, result, index) {
  const postcondition = result?.verified === true
    || result?.verificationPassed === true
    || result?.verification?.passed === true
    || result?.verification?.ok === true;
  return {
    index,
    tool: String(tool || ''),
    ok: result?.ok !== false,
    kinds: kindsForTool(tool, args, result),
    noOp: result?.noOp === true,
    postcondition,
    path: args?.path || args?.file || result?.path || null,
    url: args?.url || result?.url || null,
    surface: result?.observation?.surface || result?.surface || null,
    beforeHash: result?.beforeHash || null,
    afterHash: result?.afterHash || null,
    contentHash: result?.contentHash || (typeof result?.content === 'string'
      ? crypto.createHash('sha256').update(result.content).digest('hex')
      : null),
  };
}

function detectClaims(reply = '') {
  const out = new Set();
  const text = String(reply);
  // P0 — Skip false positives: conversational phrases that mention action words
  // but are NOT completion claims. Applied before pattern matching so the
  // exclusions remove the false-positive substring from consideration.
  const masked = CLAIM_EXCLUSIONS.reduce((s, ex) => s.replace(ex, ' '), text);
  for (const [kind, patterns] of Object.entries(CLAIMS)) {
    if (patterns.some(pattern => pattern.test(masked))) out.add(kind);
  }
  return [...out];
}

// ── Intent: an information question is not an execution order ────────────
// "Did you make that blobby toy?" is a provenance question, and "you said
// you installed Puppeteer, did you?" is not an install command. A sentence
// is interrogative when it ends in '?' UNLESS it is a request form —
// "can/could/will/would you …" is an execution order phrased politely.
const REQUEST_QUESTION = /^\s*(?:can|could|will|would|please)\b[^.!?]{0,120}?\byou\b/i;
const sentenceIsQuestion = s => /\?\s*$/.test(s) && !REQUEST_QUESTION.test(s);

function stripNonActions(prompt = '') {
  // Negative constraints are not action requests. Remove the bounded clause
  // before scanning so "do not install anything" cannot manufacture an
  // INSTALL requirement. Positive instructions in later sentences remain.
  return String(prompt)
    .replace(/\b(?:do\s+not|don't|never)\s+[^.!?\n]{0,160}/gi, ' ')
    .replace(/\bwithout\s+[^.!?\n]{0,120}/gi, ' ');
}

function actionableSentences(prompt = '') {
  return stripNonActions(prompt)
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(s => s && !sentenceIsQuestion(s));
}

function expectedFromPrompt(prompt = '') {
  const actionable = actionableSentences(prompt).join(' ');
  const out = [];
  for (const [kind, pattern] of Object.entries(PROMPT_ACTIONS)) {
    if (pattern.test(actionable)) out.push(kind);
  }
  return out;
}

// A prompt is an INFORMATION request when:
// (a) every sentence is interrogative after negation stripping — a
//     provenance/status question with no imperative clause, OR
// (b) the prompt is an inspection/audit imperative — the operator is asking
//     for a read-only report with no expectation of changes.
//
// Answers draw on conversation and mission history; they must not be forced
// through a current-run mutation contract.
const AUDIT_PATTERNS = /\b(?:inspect|audit|reconcile|compare|identify|assess|analyze|review|investigate|evaluate|report|check|catalog|census|inventory|map)\b(?!\s*\.\w{1,5})/i;
function informationalIntent(prompt = '') {
  const sentences = stripNonActions(prompt)
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (!sentences.length) return false;
  // (a) Pure question — every sentence is a question.
  if (sentences.every(sentenceIsQuestion)) return true;
  // (b) Inspection/audit imperative — an explicit read-only request.
  // Recognised by audit/action keyword + no mutation-type keywords.
  // "Do not change anything" or "read only" makes this unambiguous.
  const text = stripNonActions(prompt);
  if (AUDIT_PATTERNS.test(text)) return true;
  return false;
}

// "Talk to me", "say it", "use your voice", "read this aloud" — the
// model should synthesize and speak without being forced through a mutation/
// install/launch evidence contract. Speaking is an action, not a build claim.
function speechIntent(prompt = '') {
  return SPEECH_PATTERNS.test(String(prompt));
}

function successful(evidence, kind) {
  return evidence.filter(entry => entry.ok && entry.kinds.includes(kind)
    && !(kind === 'mutation' && entry.noOp));
}

function samePath(left, right) {
  if (!left || !right) return false;
  return String(left).replace(/\\/g, '/').toLowerCase() === String(right).replace(/\\/g, '/').toLowerCase();
}

function laterObservation(evidence, action, kind) {
  return evidence.find(entry => {
    if (!entry.ok || entry.index <= action.index || !entry.kinds.includes('observe')) return false;
    // A browser screenshot cannot prove that a file was persisted. When the
    // mutation receipt names a path, require a later observation of that same
    // path (normally read/stat) before accepting the mutation claim.
    if (kind === 'mutation' && action.path) return samePath(entry.path, action.path);
    // Conversely, a file read does not prove a launch. Require observation of
    // a running/visible surface after browser/app/window/process launch.
    if (kind === 'launch') {
      return /(?:browser_(?:observe|screenshot|state)|window_list|process_list|tasklist)/i.test(entry.tool);
    }
    return true;
  }) || null;
}

function evaluate({ prompt = '', reply = '', evidence = [] } = {}) {
  const claims = detectClaims(reply);
  const expected = expectedFromPrompt(prompt);
  // Information questions (provenance/status) answer from conversation and
  // mission history. Past-action claims in that scope are not held against
  // this run's tool trace — no new mutation may be demanded to answer "who
  // made this?". Actions this run actually performs are still fully gated.
  // Speech requests (verbal output via TTS) are also exempt: the operator asked
  // for spoken words, not a filesystem mutation. The TTS action itself is the
  // completion — no mutation evidence contract applies.
  const informational = informationalIntent(prompt);
  const speech = speechIntent(prompt);
  // Once this run performs a state-changing action, verification becomes
  // mandatory even if the model tries to escape with a vague "Done".
  const performed = evidence
    .filter(entry => entry.ok)
    .flatMap(entry => entry.kinds.filter(kind => {
      // Install is already the more-specific action contract. Do not make an
      // idempotent "already present" no-op satisfy install and then fail the
      // generic mutation contract for the very same evidence entry.
      return !(kind === 'mutation' && entry.kinds.includes('install'));
    }))
    .filter(kind => ['install', 'mutation', 'launch'].includes(kind));

  // P0 — Claim-scoped gate: required = (reply claims) OR (reply silent on outcome)
  // OR (real work was done). The prompt's expected actions only gate when the
  // reply hasn't already scoped the work itself.
  //
  // Logic:
  // - claims: always gate (reply says "I installed X" → verify X was installed)
  // - expected: gate only if reply makes NO claims at all (silent on outcome).
  //   When reply makes ANY claim, only gate what it actually promised.
  // - performed: mutation/install always gate (operator deserves acknowledgment of
  //   real work). Launch only gates if the reply mentioned launch OR the prompt
  //   expected it — running browser_open without claiming it's live is not a lie.
  const required = new Set([
    ...(informational || speech ? [] : claims),
    // expected: only gate if reply made no claims at all (silent on outcome).
    // Speech does NOT bypass expected: "build me X and talk to me" still requires
    // the mutation because the user explicitly asked for it. Speech only exempts
    // conversational model claims ("I'm speaking") from gate evidence.
    ...(informational ? [] : (claims.length === 0 ? expected : [])),
    // performed: mutation/install/speech always required; launch from performed only when claimed.
    // Also add launch from expected directly — the prompt asked for it regardless of
    // whether performed caught it (e.g. browser_open registered as observe, not launch).
    ...performed.filter(kind => ['install','mutation','speech'].includes(kind) || kind === 'launch' && claims.includes('launch')),
    ...(expected.includes('launch') && !informational && !speech ? ['launch'] : []),
  ]);
  // "verification" is a claim about proof, not a separate action category.
  if (required.has('verification')) required.delete('verification');
  const issues = [];

  for (const kind of ['install', 'mutation', 'launch']) {
    if (!required.has(kind)) continue;
    const actions = successful(evidence, kind);
    if (!actions.length) {
      issues.push({ kind, code: `MISSING_${kind.toUpperCase()}_ACTION`,
        message: `The reply requires ${kind} evidence, but no successful ${kind} tool ran.` });
      continue;
    }
    const last = actions[actions.length - 1];
    // An idempotent package no-op proves the requested dependency is already
    // present. Every other state-changing/launch action needs a later probe.
    if (!(kind === 'install' && last.noOp) && !last.postcondition && !laterObservation(evidence, last, kind)) {
      issues.push({ kind, code: `MISSING_${kind.toUpperCase()}_POSTCONDITION`,
        message: `A ${kind} tool succeeded, but no later observation verified the resulting state.` });
    }
  }

  // A page opened before the last edit only proves the old artifact. When the
  // request requires both building and launching, the final launch must happen
  // after the final mutation and receive its own later observation.
  if (required.has('mutation') && required.has('launch')) {
    const mutations = successful(evidence, 'mutation');
    const launches = successful(evidence, 'launch');
    if (mutations.length && launches.length
        && launches[launches.length - 1].index < mutations[mutations.length - 1].index) {
      issues.push({
        kind: 'launch',
        code: 'LAUNCH_PRECEDES_FINAL_MUTATION',
        message: 'The observed launch happened before the final mutation, so it does not prove the resulting artifact.',
      });
    }
  }

  // Individual edits may be real while cancelling one another. Certification
  // requires a changed final target, not edit churn that returns to baseline.
  if (required.has('mutation')) {
    const mutations = successful(evidence, 'mutation').filter(entry => entry.path);
    if (mutations.length) {
      const firstMutation = mutations[0];
      const target = firstMutation.path;
      const baselineRead = evidence.find(entry => entry.ok && entry.index < firstMutation.index
        && entry.contentHash && samePath(entry.path, target));
      const baselineHash = firstMutation.beforeHash || baselineRead?.contentHash || null;
      const finalRead = [...evidence].reverse().find(entry => entry.ok && entry.index > firstMutation.index
        && entry.contentHash && samePath(entry.path, target));
      const finalHash = finalRead?.contentHash || mutations[mutations.length - 1].afterHash || null;
      if (baselineHash && finalHash && baselineHash === finalHash) {
        issues.push({
          kind: 'mutation',
          code: 'NO_NET_STATE_CHANGE',
          message: 'Mutation calls ran, but the final readback matches the pre-run file exactly.',
        });
      }
    }
  }

  // A console-only HTML shell is not a runnable toy. When browser_observe
  // supplies surface metadata, creative interactive artifacts need at least a
  // canvas, a visible control, or substantial visible content. Older/non-web
  // observations without this metadata retain their existing contracts.
  if (/\b(?:toy|game|sketch)\b/i.test(String(prompt)) && required.has('launch')) {
    const observed = [...evidence].reverse().find(entry => entry.ok
      && /browser_(?:observe|state)/i.test(entry.tool) && entry.surface);
    if (observed) {
      const s = observed.surface || {};
      const meaningful = Number(s.canvasCount) > 0
        || Number(s.interactiveCount) > 0
        || Number(s.visibleTextLength) >= 20;
      if (!meaningful) {
        issues.push({
          kind: 'launch',
          code: 'NON_INTERACTIVE_ARTIFACT',
          message: 'The launched page rendered no meaningful visible or interactive toy surface.',
        });
      }
    }
  }

  // On information questions the model legitimately "confirms" facts from
  // conversation/mission history; demanding a fresh observation tool for that
  // would recreate the hold loop this scope exists to prevent.
  // Speech requests are equally exempt: "I confirmed" in a TTS reply is
  // conversational, not an observation-tool contract.
  if (!informational && !speech && claims.includes('verification') && !successful(evidence, 'observe').length) {
    issues.push({ kind: 'verification', code: 'MISSING_VERIFICATION_EVIDENCE',
      message: 'The reply says verified/tested/confirmed, but no successful observation tool ran.' });
  }

  if (required.has('mutation')
      && /\b(?:want me to|would you like me to|should i|what kind|which (?:one|option))\b[^?]*\?/i.test(String(reply))) {
    issues.push({
      kind: 'completion',
      code: 'UNNECESSARY_EXECUTION_FOLLOWUP',
      message: 'The authorized build turn ended with an unnecessary follow-up question instead of the achieved result.',
    });
  }

  // P0 — UNEXECUTED_TOOL_DRAFT: only block actual pending tool JSON objects,
  // not tool-shaped text in markdown code blocks, inline code, or prose examples.
  // Strip triple-backtick code blocks (fenced) and inline backtick code before
  // checking so `{"tool": "read", "args": ...}` inside a code example is not
  // mistaken for a pending execution call.
  if (required.size) {
    const stripped = String(reply)
      .replace(/```[\s\S]*?```/g, ' ')   // fenced code blocks
      .replace(/`[^`\n]+`/g, ' ');       // inline code
    if (/\{\s*["']tool["']\s*:\s*["'][^"']+["']\s*,\s*["']args["']\s*:/i.test(stripped)) {
      issues.push({
        kind: 'completion',
        code: 'UNEXECUTED_TOOL_DRAFT',
        message: 'The assistant answer still contains a raw unexecuted tool draft.',
      });
    }
  }

  return {
    ok: issues.length === 0,
    claims,
    expected,
    issues,
    evidenceSummary: evidence.map(e => `${e.index}:${e.tool}:${e.ok ? 'ok' : 'fail'}:${e.kinds.join('+') || 'other'}`),
  };
}

function correctionMessage(verdict) {
  const missing = verdict.issues.map(issue => `- ${issue.message}`).join('\n');
  const recipes = [];
  if (verdict.issues.some(issue => issue.code === 'MISSING_MUTATION_ACTION')) {
    recipes.push('For a file mutation, call the canonical write or edit tool directly with JSON arguments. Do NOT put file content inside shell, node -e, PowerShell, echo, or another quoted command.');
  }
  if (verdict.issues.some(issue => issue.code === 'MISSING_MUTATION_POSTCONDITION')) {
    recipes.push('Do not mutate the file again. Call read once on the exact same path to prove the persisted postcondition.');
  }
  if (verdict.issues.some(issue => issue.code === 'MISSING_LAUNCH_ACTION' || issue.code === 'LAUNCH_PRECEDES_FINAL_MUTATION')) {
    recipes.push('For a local web artifact, call browser_open with its served http://127.0.0.1 URL, then call browser_observe.');
  }
  if (verdict.issues.some(issue => issue.code === 'MISSING_LAUNCH_POSTCONDITION')) {
    recipes.push('Do not launch again. Call browser_observe exactly once on the already-open surface, then stop tools.');
  }
  if (verdict.issues.some(issue => issue.code === 'NON_INTERACTIVE_ARTIFACT')) {
    recipes.push('Upgrade toy.html into a self-contained visible interactive toy (canvas or real controls), then read toy.html, browser_open toy.html, and browser_observe the rendered surface. A console-only page is not a toy.');
  }
  if (verdict.issues.some(issue => issue.code === 'NO_NET_STATE_CHANGE')) {
    recipes.push('The attempted edits cancelled out or did not persist. Make one fresh write/edit that leaves the target hash changed, then read the exact file again before relaunching and observing it.');
  }
  if (verdict.issues.some(issue => issue.code === 'UNEXECUTED_TOOL_DRAFT')) {
    recipes.push('Do not print tool JSON in the answer. Execute the canonical tool call through the runtime, then report only after its receipts pass.');
  }
  if (verdict.issues.some(issue => issue.code === 'UNNECESSARY_EXECUTION_FOLLOWUP')) {
    recipes.push('Do not ask another question. Report the exact artifact that the successful readback and live observation actually showed. Do not describe an unpersisted draft.');
  }
  return `[execution completion gate — the previous draft was NOT released]\n${missing}\n`
    + `${recipes.join(' ')} `
    + 'Do not repeat the claim or narrate intentions. Perform the missing action with the appropriate native/canonical tool, then run a later observable postcondition check. '
    + 'Only after both succeed may you give the operator a concise completion answer with the exact evidence.';
}

function heldMessage(verdict) {
  return `I could not certify that the requested work happened. ${verdict.issues.map(x => x.message).join(' ')} The completion claim was withheld.`;
}

function postconditionCalls(verdict, evidence = []) {
  if (!verdict || verdict.ok || !verdict.issues.length) return [];
  const supported = new Set([
    'MISSING_MUTATION_POSTCONDITION',
    'MISSING_LAUNCH_POSTCONDITION',
    'LAUNCH_PRECEDES_FINAL_MUTATION',
  ]);
  if (verdict.issues.some(issue => !supported.has(issue.code))) return [];
  const calls = [];
  if (verdict.issues.some(issue => issue.code === 'MISSING_MUTATION_POSTCONDITION')) {
    const mutation = [...evidence].reverse().find(entry =>
      entry.ok && !entry.noOp && entry.path && entry.kinds.includes('mutation'));
    if (!mutation) return [];
    calls.push({ tool: 'read', args: { path: mutation.path }, id: 'completion-proof-read' });
  }
  if (verdict.issues.some(issue => issue.code === 'LAUNCH_PRECEDES_FINAL_MUTATION')) {
    const priorLaunch = [...evidence].reverse().find(entry =>
      entry.ok && entry.url && entry.kinds.includes('launch'));
    if (!priorLaunch) return [];
    calls.push({ tool: 'browser_open', args: { url: priorLaunch.url }, id: 'completion-proof-reopen' });
    calls.push({ tool: 'browser_observe', args: {}, id: 'completion-proof-browser' });
  } else if (verdict.issues.some(issue => issue.code === 'MISSING_LAUNCH_POSTCONDITION')) {
    calls.push({ tool: 'browser_observe', args: {}, id: 'completion-proof-browser' });
  }
  return calls;
}

module.exports = {
  CLAIMS,
  PROMPT_ACTIONS,
  kindsForTool,
  evidenceEntry,
  detectClaims,
  expectedFromPrompt,
  informationalIntent,
  speechIntent,
  evaluate,
  correctionMessage,
  heldMessage,
  postconditionCalls,
};
