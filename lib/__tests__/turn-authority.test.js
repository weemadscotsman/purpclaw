'use strict';

/**
 * P0 chat / turn-authority acceptance suite.
 *
 * Ten tests covering the four sub-tickets:
 *   P0.1 message-scoped retry
 *   P0.2 stale-intent cancellation
 *   P0.3 empty-output release contract
 *   P0.4 steer → visible result
 *
 * Tests run against `lib/turn-authority.js` pure functions — the cockpit
 * chat surface in `public/cockpit.html` will be wired to call these once
 * the tests prove the contract.
 */

const test = require('node:test');
const assert = require('node:assert');
const TA = require('../turn-authority');

const { INTENT_CLASSES, FAILURE_CLASS, TURN_STATUS, AUTHORITY, RETRYABLE } = TA;

function freshSession() {
  return { turns: {}, cur: 'm-test-' + Math.random().toString(36).slice(2, 8) };
}

function addTurn(s, opts) {
  const t = TA.newTurn({ sessionId: s.cur, ...opts });
  TA.pushTurn(s.turns, t);
  return t;
}

// ─── TEST 1 ──────────────────────────────────────────────────────────────────
// Toy COMPLETE → podcast NETWORK_FAIL → "try again" → podcast retries,
// toy never executes.
//
// Note: turn identity is what protects this. Without retryOf linkage,
// the retry would re-execute whatever is freshest-executable (toy).
test('TEST 1: retry re-runs the latest retryable failure, not historical executable state', () => {
  const s = freshSession();
  // TURN A — toy operator request (succeeds)
  const toyTurn = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE,
    rawText: 'go make a toy',
    status: TURN_STATUS.COMPLETE,
    visibleText: 'toy built',
  });
  // TURN B — podcast operator request (fails network, retryable)
  const podcastTurn = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE,
    rawText: 'start a podcast',
    status: TURN_STATUS.FAILED,
    failureClass: FAILURE_CLASS.NETWORK,
    retryable: RETRYABLE.YES,
    visibleText: '',
    emptyOutput: true,
  });
  // TURN C — operator says "try again"
  const retryTurn = addTurn(s, {
    intentClass: INTENT_CLASSES.RETRY,
    rawText: 'try again',
    status: TURN_STATUS.OPEN,
  });

  const r = TA.resolveRetryTarget(s.turns, s.cur, retryTurn);
  assert.equal(r.ok, true, 'retry must resolve a target');
  assert.equal(r.turn.turnId, podcastTurn.turnId, 'retry must pick the latest retryable failed turn (podcast), not the completed toy');
  assert.equal(r.turn.intentClass, INTENT_CLASSES.EXECUTE);
  assert.equal(r.turn.rawText, 'start a podcast');
});

// ─── TEST 2 ──────────────────────────────────────────────────────────────────
// Toy action pending → "no not the toys" → toy SUPERSEDED, dispatch rejected.
test('TEST 2: fresh operator correction supersedes stale executable intent', () => {
  const s = freshSession();
  // TURN A — toy in flight
  const toyTurn = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE,
    rawText: 'go make a toy',
    status: TURN_STATUS.RUNNING,
    authority: AUTHORITY.CURRENT,
  });
  // TURN B — operator says "no not the toys"
  const correction = addTurn(s, {
    intentClass: INTENT_CLASSES.MODIFY,
    rawText: 'no not the toys',
    status: TURN_STATUS.OPEN,
    authority: AUTHORITY.CURRENT,
  });

  const target = TA.resolveSupersedeTarget(s.turns, s.cur, correction.turnId);
  assert.ok(target, 'must find a stale target to supersede');
  assert.equal(target.turnId, toyTurn.turnId, 'must pick the toy turn');
  TA.supersedeTurn(s.turns, s.cur, toyTurn.turnId, correction.turnId, 'FRESH_OPERATOR_CORRECTION');

  assert.equal(toyTurn.status, TURN_STATUS.SUPERSEDED);
  assert.equal(toyTurn.supersededBy, correction.turnId);
  assert.equal(toyTurn.supersededReason, 'FRESH_OPERATOR_CORRECTION');
  assert.equal(TA.isAuthoritative(s.turns, s.cur, toyTurn), false, 'superseded turn must not be authoritative');
  assert.equal(TA.isAuthoritative(s.turns, s.cur, correction), true, 'the correction must be authoritative');
});

// ─── TEST 3 ──────────────────────────────────────────────────────────────────
// Steer consumed, underlying action continues → visible CONTINUING/result.
test('TEST 3: consumed steer produces visible terminal state', () => {
  const s = freshSession();
  const steerTurn = addTurn(s, {
    intentClass: INTENT_CLASSES.STEER,
    rawText: 'pause and report progress',
    status: TURN_STATUS.COMPLETE,
    visibleText: 'STEERED · directive consumed',
  });
  // Steer must produce a non-empty visible terminal state, NOT (no output)
  const r = TA.classifyEmptyRelease(steerTurn);
  assert.equal(r.kind, 'CONTENT', 'consumed steer must have visible content');
  assert.ok(r.text.includes('STEERED'), 'visible content must reflect steer state');
  assert.notEqual(r.text, '(no output)', 'must NEVER be (no output)');
});

// ─── TEST 4 ──────────────────────────────────────────────────────────────────
// Steer consumed, action fails → visible FAILED emitted.
test('TEST 4: steer action failure produces visible FAILED state', () => {
  const s = freshSession();
  const failedSteer = addTurn(s, {
    intentClass: INTENT_CLASSES.STEER,
    rawText: 'pause and report',
    status: TURN_STATUS.FAILED,
    failureClass: FAILURE_CLASS.NETWORK,
    visibleText: '',
    emptyOutput: true,
  });
  const r = TA.classifyEmptyRelease(failedSteer);
  assert.equal(r.kind, 'FAILURE_CARD', 'steer that produced nothing must surface a failure card');
  assert.equal(r.state, 'FAILED');
  assert.equal(r.reason, FAILURE_CLASS.NETWORK);
  assert.equal(r.turn, failedSteer.turnId);
});

// ─── TEST 5 ──────────────────────────────────────────────────────────────────
// Assistant produces zero text, known failure → structured failure card.
test('TEST 5: empty assistant output with known cause renders structured failure card', () => {
  const s = freshSession();
  const t = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE,
    rawText: 'run thing',
    status: TURN_STATUS.FAILED,
    failureClass: FAILURE_CLASS.AUTH,
    visibleText: '',
    emptyOutput: true,
  });
  const r = TA.classifyEmptyRelease(t);
  assert.equal(r.kind, 'FAILURE_CARD');
  assert.equal(r.state, 'FAILED');
  assert.equal(r.reason, FAILURE_CLASS.AUTH);
});

// ─── TEST 6 ──────────────────────────────────────────────────────────────────
// Assistant produces zero text, unknown cause → EMPTY_OUTPUT_FAILURE / UNKNOWN.
test('TEST 6: empty assistant output with unknown cause surfaces EMPTY_OUTPUT_FAILURE', () => {
  const s = freshSession();
  const t = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE,
    rawText: 'do thing',
    status: TURN_STATUS.FAILED,
    failureClass: FAILURE_CLASS.UNKNOWN,
    visibleText: '',
    emptyOutput: true,
  });
  const r = TA.classifyEmptyRelease(t);
  assert.equal(r.kind, 'FAILURE_CARD');
  assert.equal(r.state, 'FAILED');
  assert.equal(r.reason, 'EMPTY_OUTPUT_FAILURE');
  assert.equal(r.cause, FAILURE_CLASS.UNKNOWN);
});

// ─── TEST 7 ──────────────────────────────────────────────────────────────────
// Retry after CANCELLED → no implicit rerun.
test('TEST 7: retry after CANCELLED never reruns', () => {
  const s = freshSession();
  addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE, rawText: 'do thing',
    status: TURN_STATUS.CANCELLED, failureClass: FAILURE_CLASS.OPERATOR_CANCEL,
    retryable: RETRYABLE.NO,
  });
  const retry = addTurn(s, {
    intentClass: INTENT_CLASSES.RETRY, rawText: 'try again',
    status: TURN_STATUS.OPEN,
  });
  const r = TA.resolveRetryTarget(s.turns, s.cur, retry);
  assert.equal(r.ok, false, 'must not find a retry target');
  assert.equal(r.reason, 'RETRY_TARGET_UNKNOWN');
});

// ─── TEST 8 ──────────────────────────────────────────────────────────────────
// Retry after SUPERSEDED → no implicit rerun.
test('TEST 8: retry after SUPERSEDED never reruns', () => {
  const s = freshSession();
  const superseded = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE, rawText: 'do thing',
    status: TURN_STATUS.SUPERSEDED, failureClass: FAILURE_CLASS.SUPERSEDED,
    retryable: RETRYABLE.NO,
  });
  const retry = addTurn(s, {
    intentClass: INTENT_CLASSES.RETRY, rawText: 'try again',
    status: TURN_STATUS.OPEN,
  });
  const r = TA.resolveRetryTarget(s.turns, s.cur, retry);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'RETRY_TARGET_UNKNOWN');
  // Sanity: the superseded turn itself is not authoritative
  assert.equal(TA.isAuthoritative(s.turns, s.cur, superseded), false);
});

// ─── TEST 9 ──────────────────────────────────────────────────────────────────
// Two failed turns exist; retry attached to explicit message → exact turn.
test('TEST 9: with two failed turns, retry picks the latest', () => {
  const s = freshSession();
  const olderFail = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE, rawText: 'older',
    status: TURN_STATUS.FAILED, failureClass: FAILURE_CLASS.NETWORK,
    retryable: RETRYABLE.YES, visibleText: '', emptyOutput: true,
  });
  const newerFail = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE, rawText: 'newer',
    status: TURN_STATUS.FAILED, failureClass: FAILURE_CLASS.NETWORK,
    retryable: RETRYABLE.YES, visibleText: '', emptyOutput: true,
  });
  const retry = addTurn(s, {
    intentClass: INTENT_CLASSES.RETRY, rawText: 'try again',
    status: TURN_STATUS.OPEN,
  });
  const r = TA.resolveRetryTarget(s.turns, s.cur, retry);
  assert.equal(r.ok, true);
  assert.equal(r.turn.turnId, newerFail.turnId, 'must pick the newer of two failures');
});

// ─── TEST 10 ──────────────────────────────────────────────────────────────────
// Stale intent reaches dispatch after fresh correction → gate rejects.
test('TEST 10: dispatch gate rejects superseded intent', () => {
  const s = freshSession();
  const toy = addTurn(s, {
    intentClass: INTENT_CLASSES.EXECUTE, rawText: 'toy',
    status: TURN_STATUS.RUNNING, authority: AUTHORITY.CURRENT,
  });
  // Operator correction arrives. From this moment forward, the toy is stale:
  // a later turn with authority CURRENT sitting after it means it is no
  // longer the freshest authoritative turn.
  const correction = addTurn(s, {
    intentClass: INTENT_CLASSES.MODIFY, rawText: 'no toys',
    status: TURN_STATUS.OPEN, authority: AUTHORITY.CURRENT,
  });
  assert.equal(TA.isAuthoritative(s.turns, s.cur, toy), false, 'toy is stale the moment a correction exists in the session');
  assert.equal(TA.isAuthoritative(s.turns, s.cur, correction), true, 'the correction is the freshest authoritative turn');
  // Operator correction lands. Toy gets formally superseded (status flip).
  TA.supersedeTurn(s.turns, s.cur, toy.turnId, correction.turnId, 'FRESH_OPERATOR_CORRECTION');
  // Toy would now reach the dispatch boundary again with stale context.
  // The gate MUST reject it.
  assert.equal(TA.isAuthoritative(s.turns, s.cur, toy), false, 'gate must reject superseded toy');
  assert.equal(toy.status, TURN_STATUS.SUPERSEDED);
  assert.equal(toy.supersededBy, correction.turnId);
  assert.equal(toy.supersededReason, 'FRESH_OPERATOR_CORRECTION');
  // The correction remains authoritative.
  assert.equal(TA.isAuthoritative(s.turns, s.cur, correction), true);
});

// ─── classifyIntentEx three-lane routing (Eddie spec, 2026-08-23) ────────────
//
// classifyIntentEx returns { route, reason }. Route is one of:
//   CHAT | QUESTION | EXECUTE | COMMAND | RETRY | MODIFY | ...
// Fast-pathable: CHAT, QUESTION (no tools, direct MiniMax call)
//
// classifyIntent (plain string) is for backward compatibility with internal
// intent-class comparisons; these tests use classifyIntentEx for the full object.
//

test('classifyIntentEx: RETRY — control-plane "try again"', () => {
  const r1 = TA.classifyIntentEx('try again');
  assert.equal(r1.route, INTENT_CLASSES.RETRY);
  const r2 = TA.classifyIntentEx('retry');
  assert.equal(r2.route, INTENT_CLASSES.RETRY);
  const r3 = TA.classifyIntentEx('  redo  ');
  assert.equal(r3.route, INTENT_CLASSES.RETRY);
});

test('classifyIntentEx: MODIFY — cancel/pause signals', () => {
  const r1 = TA.classifyIntentEx('no not the toys');
  assert.equal(r1.route, INTENT_CLASSES.MODIFY);
  const r2 = TA.classifyIntentEx('stop');
  assert.equal(r2.route, INTENT_CLASSES.MODIFY);
  const r3 = TA.classifyIntentEx('nope');
  assert.equal(r3.route, INTENT_CLASSES.MODIFY);
});

test('classifyIntentEx: CHAT — greetings and casual conversation', () => {
  // Simple greetings → CHAT
  assert.equal(TA.classifyIntentEx('hi').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('yo').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('morning').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('MORINING').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('bro').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('lol').route, INTENT_CLASSES.CHAT);
  // Emoji → CHAT
  assert.equal(TA.classifyIntentEx('💀').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('🟣').route, INTENT_CLASSES.CHAT);
  // Casual confirmations → CHAT
  assert.equal(TA.classifyIntentEx('cool').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('nice one').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('bet').route, INTENT_CLASSES.CHAT);
  // Conversational typo → CHAT
  assert.equal(TA.classifyIntentEx('morining').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('mornign').route, INTENT_CLASSES.CHAT);
});

test('classifyIntentEx: CHAT — conversational phrases (no execution evidence)', () => {
  assert.equal(TA.classifyIntentEx('how are you').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('how are you doing').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx("what's up").route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('wassup').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('how is it going').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('you there').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('are you alive').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('i agree').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('my bad').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('just kidding').route, INTENT_CLASSES.CHAT);
});

test('classifyIntentEx: CHAT — DEFAULT when no execution evidence', () => {
  // No verb, no capability, no action → CHAT
  assert.equal(TA.classifyIntentEx('tell me a story').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('give me a joke').route, INTENT_CLASSES.CHAT);
  assert.equal(TA.classifyIntentEx('explain reacharound to me').route, INTENT_CLASSES.CHAT);
  // "what do you think of this architecture" — conversational prefix match (no $ anchor).
  // Negative lookahead excludes "about kill/run/..." but "of this" passes, so it routes CHAT.
  assert.equal(TA.classifyIntentEx('what do you think of this architecture').route, INTENT_CLASSES.CHAT);
});

test('classifyIntentEx: EXECUTE — action verb anywhere in message', () => {
  assert.equal(TA.classifyIntentEx('start a podcast').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('make a toy').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('run uptime').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('test tools').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('kill chrome').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('restart api').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('open the folder').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('list files').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('check the status').route, INTENT_CLASSES.EXECUTE);
});

test('classifyIntentEx: EXECUTE — capability/tool mentions', () => {
  assert.equal(TA.classifyIntentEx('show me the cpu').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('what is my uptime').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('check the tower').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('run the agent').route, INTENT_CLASSES.EXECUTE);
});

test('classifyIntentEx: QUESTION — explicit interrogative with ?', () => {
  assert.equal(TA.classifyIntentEx('what is recursion?').route, INTENT_CLASSES.QUESTION);
  assert.equal(TA.classifyIntentEx('how does it work?').route, INTENT_CLASSES.QUESTION);
  assert.equal(TA.classifyIntentEx('why did that happen?').route, INTENT_CLASSES.QUESTION);
  assert.equal(TA.classifyIntentEx('who built this?').route, INTENT_CLASSES.QUESTION);
  assert.equal(TA.classifyIntentEx('where is the config?').route, INTENT_CLASSES.QUESTION);
});

test('classifyIntentEx: EXECUTE — live state query with ?', () => {
  // Explicit live state questions → EXECUTE (needs tools to answer)
  assert.equal(TA.classifyIntentEx('what is my cpu usage right now?').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('what is the current uptime?').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('how many agents are alive?').route, INTENT_CLASSES.EXECUTE);
  assert.equal(TA.classifyIntentEx('what processes are running?').route, INTENT_CLASSES.EXECUTE);
});

// ─── BONUS: classifyRetryability taxonomy ────────────────────────────────────

test('classifyRetryability: NETWORK → YES, AUTH/CANCEL/CONTEXT/SUPERSEDED → NO', () => {
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.NETWORK, TURN_STATUS.FAILED), RETRYABLE.YES);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.TIMEOUT, TURN_STATUS.FAILED), RETRYABLE.MAYBE);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.PROVIDER, TURN_STATUS.FAILED), RETRYABLE.MAYBE);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.AUTH, TURN_STATUS.FAILED), RETRYABLE.NO);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.CONTEXT, TURN_STATUS.FAILED), RETRYABLE.NO);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.OPERATOR_CANCEL, TURN_STATUS.CANCELLED), RETRYABLE.NO);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.SUPERSEDED, TURN_STATUS.SUPERSEDED), RETRYABLE.NO);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.UNKNOWN, TURN_STATUS.FAILED), RETRYABLE.NO);
  assert.equal(TA.classifyRetryability(FAILURE_CLASS.UNKNOWN, TURN_STATUS.PARTIAL), RETRYABLE.NO);
});
