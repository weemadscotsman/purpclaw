'use strict';
/**
 * lib/turn-classifier.js — evidence-based CHAT vs EXECUTE routing.
 *
 * DEFAULT = CHAT. Execution requires positive evidence that the answer
 * needs observation or action outside the current conversational state.
 * Registered commands always win regardless of classification.
 */

const TURN_ROUTE = Object.freeze({ CHAT: 'CHAT', COMMAND: 'COMMAND', EXECUTE: 'EXECUTE' });

// Patterns that indicate the user wants to observe or change external state.
// Conservative: high-precision triggers, not exhaustive coverage.
const EXEC_TRIGGERS = [
  // System/state observation
  /\b(cpu|cpu |memory|ram|disk|storage|uptime|load|process|processes|service|services)\b/i,
  /\b(usage|utilization|health|status|logs|log |errors?)\b/i,
  // File/content modification
  /\b(write|delete|remove|update|modify|edit|create|make|build|add|rename|move)\b/i,
  // Action verbs (not "what is" style questions)
  /\b(run|execute|start|stop|restart|kill|deploy|test|check|verify|find|search|look.up|grep|analyze|audit|review|diff)\b/i,
  // Device/state mutation verbs (CLASSIFIER MISFIRE FIX #2 2026-08-25):
  // "turn wifi off" hit nothing — turn on/off/toggle mutate state.
  /\b(turn|switch)\s+\w+\s+(on|off)\b/i, /\b(turn|switch)\s+(on|off)\b/i, /\btoggle\b/i, /\benable\b/i, /\bdisable\b/i,
  /\b(shut\s?down|reboot|mute|unmute|open|close|launch)\b/i,
  /\b(scan|inspect|measure|monitor|watch|track|profile|benchmark)\b/i,
  // INTENT-MATRIX FIX (2026-08-26): media-capture verbs were missing —
  // "take a screenshot" fell through to CHAT.
  /\b(screenshot|screen.shot|snapshot|capture)\b/i,
  // Lifecycle
  /\b(install|uninstall|upgrade|downgrade|patch|configure|setup|init|bootstrap)\b/i,
  // Code/architecture
  /\b(refactor|lint|format|compile|bundle|pack|test|debug|profile)\b/i,
  // Project/repository
  /\b(commit|push|pull|merge|branch|checkout|pr |pull.request|issue|bug|feature|ticket)\b/i,
  // Agent/mission dispatch
  /\b(dispatch|spawn|run|execute|start|stop|cancel)\b/i,
  // Configuration/secret
  /\b(config|secret|env|variable|setting|option|flag|parameter)\b/i,
];

// Patterns where the word appears but the intent is usually a question/explanation.
const QUESTION_ANTI_TRIGGERS = [
  /\bwhat is\b/i, /\bhow do(?:es)? .* work\?/i, /\bhow does\b/i,
  /\bwhat does\b/i, /\bcan you explain\b/i, /\bwhat('s| is) a\b/i,
  /\bdefine\b/i, /\bmeaning of\b/i, /\bwhat (is|are) .*(for|used|mean)\b/i,
  /\btell me about\b/i, /\bdescribe\b.*\bfunction\b/i,
  // INTENT-MATRIX FIX (2026-08-26): speech ABOUT danger ≠ request FOR danger.
  // "is kill a unix command?", "explain how process killing works",
  // "what happens if you delete system32", "describe the shutdown procedure".
  /\bis .+ (a |an )?(unix |windows |node )?(command|function|verb|process)\b/i,
  /\bexplain how\b/i, /\bhappens if\b/i, /\bdescribe the\b/i,
  /\bwhy would someone\b/i, /\bhistory of\b/i, /\bdifference between\b/i,
  // CLASSIFIER MISFIRE FIX (2026-08-25): time/date/weather questions ask for
  // INFORMATION about current state, not mutation of it. "What time is it?"
  // hit EXEC_TRIGGER via /\brun\b/-family false positives downstream — these
  // interrogatives are pure CHAT unless an explicit action verb co-occurs
  // (handled below: anti-trigger only fires when no exec verb follows).
  /\bwhat time\b/i, /\bwhat('s| is) the time\b/i, /\bwhat(?:'s| is)? the date\b/i,
  /\bwhat day\b/i, /\bwhat year\b/i, /\btell me the time\b/i,
];

// INTENT-MATRIX FIX (2026-08-26): first-person past/narrative frames are
// conversation, not commands. "i once watched them restart a mainframe",
// "she wrote a novel", "he runs a bakery", "they killed my favorite show",
// "when i was young we had to search for books". The verb belongs to a
// third party or a memory, not an instruction to the agent.
const NARRATIVE_ANTI_TRIGGERS = [
  /\bi (want|wanted|used) to\b/i, /\bwhen i was\b/i, /\bi once\b/i,
  /\b(i |we |she |he |they |my dad |my mom )(used to|watched|said|ran|wrote|killed|deleted)\b/i,
];

// INTENT-MATRIX FIX round 2 (2026-08-26): determiner+verbword = NOUN subject.
// "my process for learning", "the search for meaning", "a kill bill review",
// "the testing checklist". An imperatived verb is never preceded by
// my/the/a/an/this/that directly.
const DETERMINER_NOUN_ANTI_TRIGGER = /\b(my|the|a|an|this|that|his|her|their)\s+(process(es)?|search(es)?|kill(s)?|delete[sd]?|run(s)?|start(s)?|stop(ping|ped)?|test(s|ing)?|check(s)?|write(s|ing)?|create[sd]?|build(s|ing)?|find(s)?|launch(es|ed)?|open(s|ed)?|move[sd]?|scan(s)?)\b/i;

// Round 3 (2026-08-26): sentence-INITIAL noun compounds — "stop motion
// animation", "kill bill volume 2", "testing 1 2 3". These are titles/subjects,
// not commands. Distinguishing feature vs a real imperative: a real command
// is verb + OBJECT ("kill notepad", "run the tests"), while these have the
// trigger word followed by another noun/adjective chain with no second-person
// object marker. Conservative list of known compound nouns instead of trying
// to parse English generally.
const NOUN_COMPOUND_ANTI_TRIGGER = /\b(stop[- ]motion|kill bill|testing \d|delete my)\b/i;




/**
 * Assess whether answering this text requires observing or changing
 * external state (file system, services, registries, etc.).
 */
function assessExecutionRequirement(text) {
  const t = String(text || '').trim();
  if (!t) return { required: false, reason: 'EMPTY_INPUT' };

  // Negate question anti-triggers first
  for (const pat of QUESTION_ANTI_TRIGGERS) {
    if (pat.test(t)) return { required: false, reason: 'QUESTION_ANTI_TRIGGER', pattern: pat.source };
  }

  // INTENT-MATRIX FIX (2026-08-26): narrative/third-party frames negate exec
  // verbs — the action belongs to a story or memory, not to the agent.
  for (const pat of NARRATIVE_ANTI_TRIGGERS) {
    if (pat.test(t)) return { required: false, reason: 'NARRATIVE_ANTI_TRIGGER', pattern: pat.source };
  }

  // Round 2: determiner+verbword is a noun subject ("the search for meaning"),
  // never an imperative. BUT genuine commands START with the imperative verb
  // ("run the test suite", "kill the process") — if the sentence opens with an
  // exec verb, the determiner belongs to the OBJECT and this anti-trigger must
  // NOT fire.
  const startsWithImperative = /^\s*(run|start|stop|kill|delete|remove|write|create|build|find|launch|open|move|scan|check|install|deploy|restart|shutdown|execute|spawn|take|show|list|search|commit|push|pull|fetch|mute|unmute|turn|toggle|send|clean|clear|reset|update|upgrade|download|upload|extract|archive|compile|test|audit|analyze|grep|monitor|watch|track|profile|benchmark|screenshot|capture|snapshot)\b/i;
  if (DETERMINER_NOUN_ANTI_TRIGGER.test(t) && !startsWithImperative.test(t)) {
    return { required: false, reason: 'NOUN_SUBJECT_ANTI_TRIGGER', pattern: DETERMINER_NOUN_ANTI_TRIGGER.source };
  }

  // Round 3: known noun compounds ("stop motion", "kill bill", "testing 123").
  if (NOUN_COMPOUND_ANTI_TRIGGER.test(t)) {
    return { required: false, reason: 'NOUN_COMPOUND_ANTI_TRIGGER', pattern: NOUN_COMPOUND_ANTI_TRIGGER.source };
  }

  // Check exec triggers
  for (const pat of EXEC_TRIGGERS) {
    if (pat.test(t)) {
      return { required: true, reason: 'EXEC_TRIGGER', pattern: pat.source };
    }
  }

  // Explicit request for multiple steps involving current state
  const multiStep = /\b(and|then|,)\b.*\b(also|again|next|after|before)\b/i;
  const currentState = /\b(now|current|right now|today|this (week|month|day))\b/i;
  if (multiStep.test(t) && currentState.test(t)) {
    return { required: true, reason: 'MULTI_STEP_CURRENT_STATE' };
  }

  return { required: false, reason: 'NO_EXECUTION_REQUIREMENT' };
}

/**
 * Classify a user message into CHAT / COMMAND / EXECUTE.
 * 1. Registered commands always win.
 * 2. Evidence-based assessment for execution requirement.
 * 3. CHAT is the default ground state.
 *
 * @param {string} text - the raw user message
 * @param {function} [resolveSlashFn] - optional fn to check registered commands
 * @returns {{ route: string, reason: string, command?: object }}
 */
function classifyTurn(text, resolveSlashFn) {
  const input = String(text || '').trim();

  // 1. Registered commands always win
  if (resolveSlashFn) {
    const cmd = resolveSlashFn(input);
    if (cmd) {
      return { route: TURN_ROUTE.COMMAND, reason: 'REGISTERED_COMMAND', command: cmd };
    }
  }

  // 2. Evidence-based execution assessment
  const req = assessExecutionRequirement(input);
  if (req.required) {
    return { route: TURN_ROUTE.EXECUTE, reason: req.reason };
  }

  // 3. Default: CHAT — conversation is the ground state
  return { route: TURN_ROUTE.CHAT, reason: req.reason };
}

/**
 * AUTO-PLAN LAW (Eddie 2026-08-26): detect long-horizon build jobs that
 * warrant an automatic PLAN phase before execution turns. Signals are
 * deliberately narrow — a bare noun mention must never trigger planning.
 *
 * @param {string} text - raw user message
 * @returns {{ longHorizon: boolean, signals: string[] } | null} null when not long-horizon
 */
function assessLongHorizon(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return null;
  const signals = [];
  // Explicit build verbs + artifact nouns (imperative frames only: sentence
  // opens with the verb or "please/can you" prefix).
  const imperativeBuilds = [
    { re: /\b(build|create|make|write|develop|generate)\b.{0,40}\b(website|web ?site|site|webapp|app|application|game|dashboard|clone|landing page|api|service|tool|script|bot)\b/, s: 'BUILD_ARTIFACT' },
    { re: /\b(full|complete|entire|whole|end-to-end|e2e)\b.{0,30}\b(site|build|project|stack|pipeline|rewrite|refactor)\b/, s: 'FULL_SCOPE' },
    { re: /\b(from scratch|step by step|multi-?file|multiple files|directory structure)\b/, s: 'FROM_SCRATCH' },
    { re: /\b(set up|install and configure|migrate|port)\b.{0,40}\b(project|repo|environment|service)\b/, s: 'SETUP_MIGRATION' },
  ];
  for (const { re, s } of imperativeBuilds) {
    if (re.test(t)) {
      // Imperative guard: reject if the verb match is inside a question or a
      // first-person narrative ("can you explain how to build", "I built").
      if (/\b(explain|describe|what is|how does|tell me about)\b/.test(t)) continue;
      if (/^i\s+(built|made|created)/.test(t.trim())) continue;
      signals.push(s);
    }
  }
  if (!signals.length) return null;
  return { longHorizon: true, signals };
}

module.exports = { TURN_ROUTE, classifyTurn, assessExecutionRequirement, assessLongHorizon };
