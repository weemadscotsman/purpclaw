'use strict';

/**
 * lib/turn-authority.js — P0 chat/turn authority for the lightweight cockpit.
 *
 * Three-lane routing (Eddie spec, 2026-08-23):
 *
 *   COMMAND  — known PurpClaw shortcut resolved by semantic registry
 *   EXECUTE  — execution need: action verb, capability mention, or live state query
 *   CHAT     — everything else: conversational, opinion, question, typo, blank
 *
 * Classification precedence (first match wins):
 *
 *   1. COMMAND  — semantic.resolve() found a known shortcut
 *   2. CHAT     — conversational pattern (greeting, reaction, confirmation, typo)
 *   3. QUESTION — explicit question: contains ? OR starts with what/who/why/when/where/how
 *   4. EXECUTE  — action verb OR capability mention OR live state query
 *   5. CHAT     — DEFAULT when no execution need is evident
 *
 * A message is a conversation unless PurpClaw has POSITIVE EVIDENCE that
 * answering it requires observing or changing external state.
 */
const INTENT_CLASSES = Object.freeze({
  CHAT: 'CHAT',           // default — no execution evidence, reply directly, no tools
  QUESTION: 'QUESTION',   // explicit interrogative — ? OR what/who/why/when/where/how
  EXECUTE: 'EXECUTE',     // execution need — action verb, capability, live state query
  COMMAND: 'COMMAND',     // known PurpClaw shortcut resolved by semantic registry
  STATUS_QUERY: 'STATUS_QUERY',
  PROVENANCE_QUERY: 'PROVENANCE_QUERY',
  STEER: 'STEER',
  CONTINUE: 'CONTINUE',
  MODIFY: 'MODIFY',
  AGENT_CONTROL: 'AGENT_CONTROL',
  RETRY: 'RETRY',
});

const FAILURE_CLASS = Object.freeze({
  NETWORK: 'NETWORK',
  TIMEOUT: 'TIMEOUT',
  PROVIDER: 'PROVIDER',
  AUTH: 'AUTH',
  CONTEXT: 'CONTEXT',
  OPERATOR_CANCEL: 'OPERATOR_CANCEL',
  SUPERSEDED: 'SUPERSEDED',
  UNKNOWN: 'UNKNOWN',
  // Empty-output cases (P0.3):
  EMPTY_OUTPUT: 'EMPTY_OUTPUT',
  EMPTY_OUTPUT_NETWORK: 'EMPTY_OUTPUT_NETWORK',
  EMPTY_OUTPUT_PROVIDER: 'EMPTY_OUTPUT_PROVIDER',
  EMPTY_OUTPUT_AUTH: 'EMPTY_OUTPUT_AUTH',
  EMPTY_OUTPUT_UNKNOWN: 'EMPTY_OUTPUT_UNKNOWN',
});

const TURN_STATUS = Object.freeze({
  OPEN: 'OPEN',
  RUNNING: 'RUNNING',
  COMPLETE: 'COMPLETE',
  PARTIAL: 'PARTIAL',
  RETRYING: 'RETRYING',
  CANCELLED: 'CANCELLED',
  SUPERSEDED: 'SUPERSEDED',
  FAILED: 'FAILED',
});

const AUTHORITY = Object.freeze({
  CURRENT: 'CURRENT',
  SUPERSEDED: 'SUPERSEDED',
  NONE: 'NONE',
});

const RETRYABLE = Object.freeze({
  YES: true,
  MAYBE: 'maybe',
  NO: false,
});

const EMPTY_OUTPUT_FAILURE = Object.freeze({
  EMPTY_OUTPUT_FAILURE: 'EMPTY_OUTPUT_FAILURE',
  RENDERED_FAILURE_CARD: 'RENDERED_FAILURE_CARD',
});

/** Generate a stable turn id. */
function makeTurnId() {
  return 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

/** Create a turn record. The caller is responsible for pushing into the session list. */
function newTurn(opts) {
  if (!opts || !opts.sessionId) throw new Error('turn-authority: newTurn requires sessionId');
  const now = opts.now || Date.now();
  const t = {
    turnId: opts.turnId || makeTurnId(),
    sessionId: opts.sessionId,
    parentTurnId: opts.parentTurnId || null,
    retryOf: opts.retryOf || null,
    supersedes: opts.supersedes || null,
    intentClass: opts.intentClass || null,
    authority: opts.authority || AUTHORITY.CURRENT,
    status: opts.status || TURN_STATUS.OPEN,
    failureClass: opts.failureClass || null,
    retryable: opts.retryable === undefined ? null : opts.retryable,
    rawText: opts.rawText || '',
    visibleText: opts.visibleText || '',
    emptyOutput: opts.emptyOutput === true,
    supersededBy: opts.supersededBy || null,
    supersededReason: opts.supersededReason || null,
    createdAt: now,
    completedAt: opts.completedAt || null,
  };
  return t;
}

/** Append a turn to the session's turn log. */
function pushTurn(turns, turn) {
  if (!turns[turn.sessionId]) turns[turn.sessionId] = [];
  turns[turn.sessionId].push(turn);
  return turn;
}

/** List turns for a session, oldest first. */
function listTurns(turns, sessionId) {
  return (turns[sessionId] || []).slice();
}

/** List turns for a session, newest first. */
function listTurnsReversed(turns, sessionId) {
  return (turns[sessionId] || []).slice().reverse();
}

// ─────────────────────────────────────────────────────────────────────────────
// P0.1 — Message-scoped retry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Given an operator "try again" / "retry" command, resolve which turn it
 * should retry. Returns the LATEST retryable failed operator turn for the
 * session. Never infers from history-of-executable-intent.
 *
 * Returns:
 *   { ok: true,  turn: <turn> }              when an unambiguous retryable failure exists
 *   { ok: false, reason: 'RETRY_TARGET_UNKNOWN' } when no retryable failure exists
 *   { ok: false, reason: 'NOT_A_RETRY' }      when this turn isn't a retry
 */
function resolveRetryTarget(turns, sessionId, retryTurn) {
  if (!retryTurn || retryTurn.intentClass !== INTENT_CLASSES.RETRY) {
    return { ok: false, reason: 'NOT_A_RETRY' };
  }
  const candidates = listTurnsReversed(turns, sessionId);
  // Skip the retry turn itself, and skip any turns that come after it
  // (impossible in normal flow but defensive).
  let latestRetryable = null;
  for (const t of candidates) {
    if (t.turnId === retryTurn.turnId) continue;
    if (t.intentClass === INTENT_CLASSES.RETRY) continue; // don't retry a retry
    if (t.status === TURN_STATUS.CANCELLED) continue;
    if (t.status === TURN_STATUS.SUPERSEDED) continue;
    if (t.retryable === RETRYABLE.YES) {
      latestRetryable = t;
      break;
    }
  }
  if (!latestRetryable) return { ok: false, reason: 'RETRY_TARGET_UNKNOWN' };
  return { ok: true, turn: latestRetryable };
}

// ─────────────────────────────────────────────────────────────────────────────
// P0.2 — Stale-intent cancellation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mark a turn as SUPERSEDED. Any execution that references it after this
 * must be rejected at the dispatch boundary. Returns the updated turn.
 */
function supersedeTurn(turns, sessionId, supersededTurnId, replacementTurnId, reason) {
  const arr = turns[sessionId] || [];
  const t = arr.find((x) => x.turnId === supersededTurnId);
  if (!t) return null;
  t.status = TURN_STATUS.SUPERSEDED;
  t.authority = AUTHORITY.SUPERSEDED;
  t.supersededBy = replacementTurnId || null;
  t.supersededReason = reason || 'FRESH_OPERATOR_CORRECTION';
  return t;
}

/**
 * Dispatch-boundary gate. Returns true iff the turn is still authoritative
 * AND not in a terminal state. If false, the dispatcher MUST reject with
 * EXECUTION_REJECTED_STALE_INTENT.
 */
function isAuthoritative(turns, sessionId, turn) {
  if (!turn) return false;
  if (turn.status === TURN_STATUS.SUPERSEDED) return false;
  if (turn.status === TURN_STATUS.CANCELLED) return false;
  if (turn.authority === AUTHORITY.SUPERSEDED) return false;
  const arr = turns[sessionId] || [];
  const i = arr.findIndex((x) => x.turnId === turn.turnId);
  if (i === -1) return false;
  for (let j = i + 1; j < arr.length; j++) {
    const later = arr[j];
    // A RETRY-intent turn is a meta-turn about retrying. It supersedes prior
    // work only in the sense that it triggers a retry — it does not itself
    // represent new executable work. Therefore a RETRY-intent turn does NOT
    // make older turns stale. Only MODIFY/STATUS_QUERY/EXECUTE/STEER/etc do.
    if (later.intentClass === INTENT_CLASSES.RETRY) continue;
    if (later.authority === AUTHORITY.CURRENT) return false;
  }
  return true;
}

/**
 * Resolve which turn an operator correction should supersede.
 * Returns the most recent non-retry operator turn that ISN'T itself the
 * freshest authoritative turn (a turn cannot supersede itself).
 *
 * Per spec: "Active/stale intent: MAKE_TOY → operator: 'no not the toys'
 * → MAKE_TOY → SUPERSEDED". The toy turn has authority CURRENT but a
 * newer correction exists, so the toy IS stale.
 */
function resolveSupersedeTarget(turns, sessionId, latestTurnId) {
  const arr = listTurnsReversed(turns, sessionId);
  // The freshest turn is the correction itself — it can't supersede itself.
  // We want the most-recent stale turn.
  for (let k = 0; k < arr.length; k++) {
    const t = arr[k];
    if (latestTurnId && t.turnId === latestTurnId) continue;
    if (t.intentClass === INTENT_CLASSES.RETRY) continue;
    if (t.status === TURN_STATUS.SUPERSEDED) continue;
    if (t.status === TURN_STATUS.CANCELLED) continue;
    if (t.authority === AUTHORITY.SUPERSEDED) continue;
    // A finished turn (COMPLETE / PARTIAL) is no longer "in flight" —
    // the operator can't un-finish it. Supersession only applies to
    // currently executable work, not history.
    if (t.status === TURN_STATUS.COMPLETE) continue;
    if (t.status === TURN_STATUS.PARTIAL) continue;
    // A turn is "stale" iff there is a newer turn with authority CURRENT
    // sitting after it in the session's turn list.
    const iInOriginal = (turns[sessionId] || []).findIndex((x) => x.turnId === t.turnId);
    const newerHasAuthority = (turns[sessionId] || [])
      .slice(iInOriginal + 1)
      .some((later) => later.authority === AUTHORITY.CURRENT);
    if (newerHasAuthority) return t;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// P0.3 — Empty-output release contract
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Classify an assistant turn finalisation. NEVER returns `(no output)` as
 * a successful reply. Returns one of:
 *
 *   { kind: 'CONTENT',       text: <visible text> }    — non-empty reply
 *   { kind: 'FAILURE_CARD',  state: 'FAILED', reason, turn }  — known failure
 *   { kind: 'FAILURE_CARD',  state: 'FAILED', reason: 'EMPTY_OUTPUT', turn, cause: 'UNKNOWN' } — unknown empty
 *
 * The cockpit must NEVER render `(no output)` as if it were a successful
 * assistant reply. This classifier is the gate.
 */
function classifyEmptyRelease(turn, opts = {}) {
  if (!turn) throw new Error('classifyEmptyRelease requires turn');
  const visible = (opts.visibleText != null ? opts.visibleText : turn.visibleText) || '';
  const trimmed = visible.trim();
  if (trimmed.length > 0) {
    return { kind: 'CONTENT', text: trimmed };
  }
  const knownFailure = turn.failureClass && turn.failureClass !== FAILURE_CLASS.UNKNOWN;
  if (knownFailure) {
    return {
      kind: 'FAILURE_CARD',
      state: 'FAILED',
      reason: turn.failureClass,
      turn: turn.turnId,
    };
  }
  // Unknown cause — explicit EMPTY_OUTPUT_FAILURE per spec.
  return {
    kind: 'FAILURE_CARD',
    state: 'FAILED',
    reason: EMPTY_OUTPUT_FAILURE.EMPTY_OUTPUT_FAILURE,
    cause: FAILURE_CLASS.UNKNOWN,
    turn: turn.turnId,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// P0.7 — Failure-class → retryable
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Determine whether a turn with a given failure class is retryable.
 * Per spec:
 *   FAILED_NETWORK     → YES
 *   FAILED_TIMEOUT     → MAYBE
 *   FAILED_PROVIDER    → MAYBE (conditional)
 *   FAILED_AUTH        → NO (normal)
 *   FAILED_CONTEXT     → NO
 *   CANCELLED          → NO
 *   SUPERSEDED         → NO
 *   PARTIAL            → NO (deliberate recovery decision)
 *   UNKNOWN            → NO (operator decision)
 */
function classifyRetryability(failureClass, status) {
  if (status === TURN_STATUS.CANCELLED) return RETRYABLE.NO;
  if (status === TURN_STATUS.SUPERSEDED) return RETRYABLE.NO;
  if (status === TURN_STATUS.PARTIAL) return RETRYABLE.NO;
  switch (failureClass) {
    case FAILURE_CLASS.NETWORK: return RETRYABLE.YES;
    case FAILURE_CLASS.EMPTY_OUTPUT_NETWORK: return RETRYABLE.YES;
    case FAILURE_CLASS.TIMEOUT: return RETRYABLE.MAYBE;
    case FAILURE_CLASS.PROVIDER: return RETRYABLE.MAYBE;
    case FAILURE_CLASS.EMPTY_OUTPUT_PROVIDER: return RETRYABLE.MAYBE;
    case FAILURE_CLASS.AUTH: return RETRYABLE.NO;
    case FAILURE_CLASS.EMPTY_OUTPUT_AUTH: return RETRYABLE.NO;
    case FAILURE_CLASS.CONTEXT: return RETRYABLE.NO;
    case FAILURE_CLASS.OPERATOR_CANCEL: return RETRYABLE.NO;
    case FAILURE_CLASS.SUPERSEDED: return RETRYABLE.NO;
    case FAILURE_CLASS.UNKNOWN: return RETRYABLE.NO;
    case FAILURE_CLASS.EMPTY_OUTPUT_UNKNOWN: return RETRYABLE.NO;
    default: return RETRYABLE.NO;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Convenience helpers for the cockpit surface
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Determine the intent class from raw operator text. Used by the cockpit
 * so the four P0 mechanics can be tested without DOM.
 *
 * Rules (checked in order, first match wins):
 *   1. strict retry commands at start → RETRY
 *      Only "retry", "try again", "redo" as standalone utterances or followed
 *      only by whitespace / punctuation. Conversational phrases like
 *      "try again famalama" or "retry that please" are NOT matched — they must
 *      reach the model as QUESTION/chat, not be swallowed by the retry path.
 *   2. cancel verbs at start  → MODIFY (cancellation / stop)
 *   3. status questions       → STATUS_QUERY
 *   4. imperative verbs       → EXECUTE (start/make/go/build/...)
 *   5. mission/ship verbs     → EXECUTE
 *   6. swarm/parallel verbs   → EXECUTE
 *   7. build/fix verbs        → EXECUTE
 *   8. research verbs (non-self) → STATUS_QUERY
 *   9. greetings / ≤4 short  → QUESTION
 *  10. fallback               → QUESTION
 *
 * The (?![a-zA-Z]) boundary is critical: it prevents "try again famalama",
 * "retry that please", and other conversational uses from being misrouted
 * into the RETRY control path. Control commands must be explicit.
 */
// ── Three-lane intent patterns ──────────────────────────────────────────────────
//
// Lane 1 — CHAT (conversational, no execution evidence)
// Lane 2 — QUESTION (explicit interrogative)
// Lane 3 — EXECUTE (action verb, capability, or live state query)
// Lane 4 — COMMAND / STEER / MODIFY / RETRY (control plane)
//
// Pattern order matters: first match wins. Keep CHAT patterns first
// so conversational inputs are caught before execution patterns.

const RE_CONVERSATIONAL = /^(?:good\s*m?o?r?ni?n?g+|mornin|afternoon|evening|night|yo+|yoo+|hi+|hey+|hello+|sup|wassup+|bro+|bruh+|dude+|mate+|lol+|lmao+|lmfao+|haha+|hehe+|ok+|okay+|cool+|nice+|bet+|yeah+|yep+|nah+|nope+|course+|oi+|alright+|aight+|cheers+|thanks?|ta|lol|wut|wha+|huh|hm+m|er+m|deadass+|for real|fr+|no cap|on god|say less|word|facts|period+|sighs?|ugh+|meh+|hmm+)$/i;

// Explicit conversational typos — clearly meant as greeting, not a broken command.
const RE_CONVERSATIONAL_TYPO = /^(morining|mornign|moring|afternon|evning|morining|heyy|heyyy|helloo|yooo|ya+|ja+|oi+|sup+$)/i;

// Common conversational phrases that would incorrectly trigger QUESTION without explicit ?.
// Uses ^ (start anchor) but NOT $ (end anchor) — conversational phrases are matched
// as prefixes so "how are you doing" matches "how are you" and routes to CHAT.
// State queries ("how are you alive") are caught by RE_LIVE_STATE_QUERY in the EXECUTE
// lane before RE_CONVERSATIONAL_PHRASE gets a chance to match.
const RE_CONVERSATIONAL_PHRASE = /^(how are (you(?! (alive|running|feeling|ok|good|there)\b)|u|r you)|how('s| is) it (going|goin)|what('s| is| are) up|whats up|wassup|how('s| is) (your|ur) day|what do you think(?! about (?:kill|run|start|stop|delete|build|fix|open|create|launch|deploy)(?=\s|$))|what are your thoughts|how('ve| have) you been|how(ve|ve) you been|are you (there|alive|ok|good)|you (there|alive|ok)|did you (see|hear|get)|did you catch|did you see that|did you hear|i (agree|disagree)|i think|i feel|i reckon|that('s| is) (funny|crazy|wild|insane|cool|nice)|this is (interesting|wild|crazy)|i ('m| am) (still |just )?here|i('m| am) back|glad you('re| are) (back|here)|welcome back|sorry about|my bad|my fault|(just )?kidding|joking|jokes|joke|lmao|rmfao|lmfao|rotflol)/i;

// Conversational questions — phrases that START with an interrogative or "tell me"
// but are asking for explanations/definitions, not external state. Caught BEFORE
// RE_ACTION_VERB fires on "check", "tell", "explain" etc.
// Also caught BEFORE LANE 2's CAPABILITY_MENTION check so that "what is an agent"
// and "tell me what the tool does" don't get swallowed by the capability matcher.
//
// (?!\s+(?:currently|running|alive|up|doing|used|using|online|available|...) ) excludes
// state queries: "what is agent doing now" fails because "doing" appears after "is".
// (?!\s+\b(?:agent|tool|skill|division|cpu|ram|memory|...)\b ) excludes multi-word
// state queries where the second word is a known capability: "what is the agent doing".
//
// "what does Reacharound mean?" → CHAT (asking for definition)
// "what does cpu mean?"        → CHAT (asking for term definition)
// "can you check what X means" → CHAT (asking for explanation, not live state)
// "tell me what the agent does" → CHAT (asking for description)
// "what is an agent"           → CHAT (asking for definition)
// "what is agent doing now"    → EXECUTE ("doing now" excluded)
// "what is the agent doing"    → EXECUTE ("doing" in excluded list)
// QUESTION-LANE FIX (2026-08-26): the trailing "what (is|are) <word>" alternative
// previously allowed an optional '?', which swallowed single-word explicit
// questions like "what is recursion?" into CHAT before LANE 2 could classify
// them QUESTION. Now the alternative only captures the statement form (no '?');
// "?"-terminated asks fall through to LANE 2.
const RE_CONVERSATIONAL_QUESTION = /^(what does [\w']+ mean|tell me what (?!.*\b(?:cpu|ram|memory|disk|uptime|port|process)\b)[\w'\s]+ (mean|does|is|are)|could you tell me what(?!.*\b(?:cpu|ram|memory|disk|uptime|port|process)\b)[\w'\s]+|can you tell me what(?!.*\b(?:cpu|ram|memory|disk|uptime|port|process)\b)[\w'\s]+|what (is|are) (?:an?\s+|the\s+)?(?!.*\b(?:currently|running|alive|up|doing|used|using|online|available)\b)[\w']+$)/i;

// Explicit question indicators — needs ? OR a direct interrogative.
// (?=.*\w) lookahead excludes pure punctuation strings ("???", "!!!") — those are
// reactions, not questions.
const RE_EXPLICIT_QUESTION = /^(?=.*\w)\?+(?:\s*$|\s+)|(?=.*\w).*\?\s*$/;
const RE_QUESTION_STUB = /^(what|which|who|why|when|where|how)\b/i; // starts with interrogative

// Action verbs — any of these implies execution intent.
const RE_ACTION_VERB = /\b(run|test|check|list|kill|stop|start|create|delete|open|build|fix|patch|add|remove|audit|scan|inspect|deploy|execute|spawn|install|uninstall|uninstall|write|edit|delete|remove|terminate|send|upload|download|install|uninstall|restart|reboot|reboot|reboot|launch|spin|fire|kick\s*off|call\s*upon|make|create|build|build\s+it|get\s+it\s+done|implement|apply|configure|set\s*up|tear\s*down|find|search|look\s*up|look\s*for|grep|rg)\b/i;

// Capability mentions — explicitly named tool/capability in the message.
const RE_CAPABILITY_MENTION = /\b(uptime|cpu|ram|memory|disk|drive|process|tasklist|svc_list|agent|tower|skill|tool|division|spawn|orchestrate|swarm|filesystem|shell|bash|powershell|terminal|ping|curl|wget|netstat|nslookup|traceroute|uptime|kubectl|docker|pm2|git|npm|pip|python)\b/i;

// Live state query — asks for current/actual/live state.
const RE_LIVE_STATE_QUERY = /\b(current|currently|right\s*now|now|live|actual|real|latest|currently\s*running|what('s| is) (running|active|alive|online|up|deployed)|who('s| is) (alive|online|up|available)|how many|what processes|what (agents|running processes|active sessions)|show me|list (all |the )?(running|active|alive|online))\b/i;

// Extended version: returns { route, reason } for callers that need the reason.
// Use classifyIntent() for the plain string route (backward compatible).
// ctx can provide: { commandRegistry: { resolve: (text) => command|null } }
function classifyIntentEx(text, ctx) {
  const t = String(text || '').trim();
  const tl = t.toLowerCase();

  // Blank → CHAT
  if (!t) return { route: INTENT_CLASSES.CHAT, reason: 'BLANK_INPUT' };

  // ── LANE 0: COMMAND — registered command/shortcut always wins ───────────────
  // Must be checked BEFORE any other lane so shortcuts like "G" don't get
  // swallowed by the conversational or execution patterns.
  if (ctx?.commandRegistry?.resolve) {
    const resolved = ctx.commandRegistry.resolve(t);
    if (resolved) {
      return { route: INTENT_CLASSES.COMMAND, reason: 'REGISTERED_COMMAND', command: resolved };
    }
  }

  // Control-plane intents — these always take priority.
  if (/^\s*(try again|retry|redo)(?:\s*[!?.,:;]|\s*$)/i.test(t))
    return { route: INTENT_CLASSES.RETRY, reason: 'RETRY_REQUEST' };

  if (/^\s*(no\b|stop\b|wait\b|hold\b|cancel\b|nope\b|nvm\b|never\s*mind\b|hold on\b)/i.test(t))
    return { route: INTENT_CLASSES.MODIFY, reason: 'CANCEL_OR_PAUSE' };

  // ── LANE 1: CHAT — conversational without execution evidence ─────────────────
  if (RE_CONVERSATIONAL.test(tl) || RE_CONVERSATIONAL_TYPO.test(tl) || RE_CONVERSATIONAL_PHRASE.test(t))
    return { route: INTENT_CLASSES.CHAT, reason: 'CONVERSATIONAL' };

  // ── LANE 1b: CONVERSATIONAL QUESTION — explanation/definition requests ────────
  // These START with interrogative words but are asking for descriptions or
  // definitions, NOT current/external state. Caught BEFORE RE_ACTION_VERB so
  // that "what does X mean" and "can you check what X means" don't incorrectly
  // route to EXECUTE just because they contain "check" or "explain".
  if (RE_CONVERSATIONAL_QUESTION.test(t))
    return { route: INTENT_CLASSES.CHAT, reason: 'CONVERSATIONAL_QUESTION' };

  // ── LANE 2: QUESTION — explicit interrogative ─────────────────────────────
  // Requires EITHER a ? OR a question stub (what/who/why/when/where/how) PLUS
  // a meaningful interrogative tail (not just "how are you doing today").
  // Excludes conversational phrases that happen to start with what/how/who.
  if (
    (RE_EXPLICIT_QUESTION.test(t) || RE_QUESTION_STUB.test(t)) &&
    !RE_CONVERSATIONAL_PHRASE.test(t)
  ) {
    // Live state question → EXECUTE (needs tools to answer).
    // CLASSIFIER MISFIRE FIX (2026-08-25): "right now"/"now" inside a
    // time-of-day question ("what time is it in tokyo right now") is a plain
    // QUESTION — the model answers from knowledge, no tool needed. Exclude
    // time-of-day asks from the live-state lane.
    const _isTimeAsk = /\b(what('s| is)? the )?time\b/i.test(t) && /\b(it|in|at)\b/i.test(t);
    if (!_isTimeAsk && (RE_LIVE_STATE_QUERY.test(tl) || RE_CAPABILITY_MENTION.test(tl)))
      return { route: INTENT_CLASSES.EXECUTE, reason: 'LIVE_STATE_QUESTION' };

    // Explicit question without execution need → QUESTION
    return { route: INTENT_CLASSES.QUESTION, reason: 'EXPLICIT_QUESTION' };
  }

  // ── LANE 3: EXECUTE — positive execution evidence ──────────────────────────
  // Action verb anywhere in message → operator wants something done.
  // "test tools", "run uptime", "kill chrome", "build the thing"
  // Note: "what does X mean", "can you check what X means" already caught above.
  if (RE_ACTION_VERB.test(tl))
    return { route: INTENT_CLASSES.EXECUTE, reason: 'ACTION_VERB' };

  // Named capability or tool mentioned → EXECUTE
  if (RE_CAPABILITY_MENTION.test(tl))
    return { route: INTENT_CLASSES.EXECUTE, reason: 'CAPABILITY_MENTION' };

  // Live state query → EXECUTE
  if (RE_LIVE_STATE_QUERY.test(tl))
    return { route: INTENT_CLASSES.EXECUTE, reason: 'LIVE_STATE_QUERY' };

  // ── DEFAULT: CHAT ──────────────────────────────────────────────────────────
  // No execution evidence found. Reply directly, no tools.
  // This is the important default — "I don't know what you mean, but
  // I'm not spawning 196 tools to find out."
  return { route: INTENT_CLASSES.CHAT, reason: 'NO_EXECUTION_REQUIRED' };
}

// Backward-compatible: returns just the route string.
// For callers that need the reason, use classifyIntentEx().
// ctx is optional but required when COMMAND-lane shortcuts need resolution.
function classifyIntent(text, ctx) {
  return classifyIntentEx(text, ctx).route;
}

// BABYSITTER CAPABILITY GATE: per-intent-class tool-name allowlist. Returns
// null = no restriction (full granted set applies). Read-only tool families
// for query intents; nothing for pure conversation.
const READONLY_TOOL_RE = /^(get|read|list|search|query|status|health|whoami|scan|show|view|inspect)/i;
function capabilityAllowlist(route) {
  const C = INTENT_CLASSES;
  switch (route) {
    case C.CHAT:
    case C.QUESTION:
      return new Set(); // conversation never executes
    case C.STATUS_QUERY:
    case C.PROVENANCE_QUERY:
      return null; // narrowed at the tool level by READONLY_TOOL_RE below
    default:
      return null; // EXECUTE / COMMAND / STEER / CONTINUE / MODIFY etc. — full set
  }
}

function isReadonlyToolName(name) {
  return READONLY_TOOL_RE.test(String(name || ''));
}



module.exports = {
  INTENT_CLASSES,
  FAILURE_CLASS,
  TURN_STATUS,
  AUTHORITY,
  RETRYABLE,
  EMPTY_OUTPUT_FAILURE,
  makeTurnId,
  newTurn,
  pushTurn,
  listTurns,
  listTurnsReversed,
  resolveRetryTarget,
  supersedeTurn,
  isAuthoritative,
  capabilityAllowlist,
  isReadonlyToolName,
  resolveSupersedeTarget,
  classifyEmptyRelease,
  classifyRetryability,
  classifyIntent,
  classifyIntentEx,
};
