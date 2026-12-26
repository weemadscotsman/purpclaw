'use strict';

/**
 * P0 Live Acceptance Test (Node-side harness, no browser).
 *
 * Reproduces the exact operator failure sequence from the spec:
 *
 *   1. "Make a toy"        → succeeds.
 *   2. "Start a podcast"   → NETWORK failure, retryable.
 *   3. "Try again"         → must resolve to the podcast, NOT the toy.
 *   4. "No not the toys"   → the toy turn must be SUPERSEDED.
 *   5. Dispatch gate      → the toy turn must be rejected if it tries to
 *                           run again later.
 *   6. Steer               → produces visible STEERED state, never literal
 *                           "(no output)".
 *
 * Runs the turn-authority spine against a sequence of synthetic events so
 * a future regression in the live cockpit wiring will be caught here.
 */

const test = require('node:test');
const assert = require('node:assert');
const TA = require('../turn-authority');

const { INTENT_CLASSES, FAILURE_CLASS, TURN_STATUS, AUTHORITY, RETRYABLE } = TA;

function newSession() {
  return { turns: {}, cur: 'live-test-' + Math.random().toString(36).slice(2, 8) };
}
function send(turns, sessionId, text, opts = {}) {
  const intentClass = TA.classifyIntent(text);
  const newTurn = TA.newTurn({ sessionId, intentClass, authority: AUTHORITY.CURRENT,
    status: TURN_STATUS.OPEN, rawText: text, visibleText: '', emptyOutput: false, ...opts });
  TA.pushTurn(turns, newTurn);
  // Fresh-correction supersession (excluding RETRY itself).
  if (intentClass !== INTENT_CLASSES.RETRY) {
    const stale = TA.resolveSupersedeTarget(turns, sessionId, newTurn.turnId);
    if (stale) TA.supersedeTurn(turns, sessionId, stale.turnId, newTurn.turnId, 'FRESH_OPERATOR_CORRECTION');
  }
  return newTurn;
}
function dispatchGate(turns, sessionId, turn) {
  return TA.isAuthoritative(turns, sessionId, turn);
}
function finalise(turns, sessionId, turn, finalStatus, failureClass, visibleText) {
  const retryable = failureClass ? TA.classifyRetryability(failureClass, finalStatus) : RETRYABLE.NO;
  return TA.pushTurn(turns, {
    turnId: turn.turnId,
    sessionId,
    parentTurnId: turn.parentTurnId,
    retryOf: turn.retryOf,
    supersedes: turn.supersedes,
    intentClass: turn.intentClass,
    authority: turn.authority,
    status: finalStatus,
    failureClass,
    retryable,
    visibleText,
    emptyOutput: !visibleText.trim(),
    completedAt: Date.now(),
  });
}

test('LIVE: toy COMPLETE → podcast NETWORK_FAIL → try again → podcast retries, toy never runs', () => {
  const s = newSession();
  // 1. toy succeeds.
  const toyTurn = send(s.turns, s.cur, 'Make a toy');
  assert.equal(toyTurn.intentClass, INTENT_CLASSES.EXECUTE);
  // Simulate dispatch + success finalisation.
  assert.ok(dispatchGate(s.turns, s.cur, toyTurn), 'toy must be authoritative at dispatch');
  finalise(s.turns, s.cur, toyTurn, TURN_STATUS.COMPLETE, null, 'toy built');
  // 2. podcast NETWORK_FAIL, retryable.
  const podcastTurn = send(s.turns, s.cur, 'Start a podcast');
  assert.equal(podcastTurn.intentClass, INTENT_CLASSES.EXECUTE);
  // Simulate dispatch + network failure.
  assert.ok(dispatchGate(s.turns, s.cur, podcastTurn), 'podcast must be authoritative at dispatch');
  finalise(s.turns, s.cur, podcastTurn, TURN_STATUS.FAILED, FAILURE_CLASS.NETWORK, '');
  // 3. "try again" → resolves to podcast.
  const retryTurn = send(s.turns, s.cur, 'Try again');
  assert.equal(retryTurn.intentClass, INTENT_CLASSES.RETRY);
  assert.ok(retryTurn.retryOf == null || retryTurn.retryOf === undefined, 'send() must not pre-link retryOf');
  const resolved = TA.resolveRetryTarget(s.turns, s.cur, retryTurn);
  assert.equal(resolved.ok, true, 'retry must resolve unambiguously');
  assert.equal(resolved.turn.turnId, podcastTurn.turnId, 'retry must pick the podcast, not the toy');
  assert.equal(resolved.turn.intentClass, INTENT_CLASSES.EXECUTE);
  // The retry turn itself is NOT a retry target.
  assert.notEqual(resolved.turn.turnId, retryTurn.turnId);
  // After supersede, the toy turn is NOT authoritative. The dispatch gate
  // must reject it if it tried to dispatch now.
  assert.equal(TA.isAuthoritative(s.turns, s.cur, toyTurn), false, 'toy must be superseded by the retry turn sequence');
});

test('LIVE: "no not the toys" supersedes the in-flight toy turn', () => {
  const s = newSession();
  // toy is dispatched and running.
  const toyTurn = send(s.turns, s.cur, 'Make a toy');
  assert.ok(dispatchGate(s.turns, s.cur, toyTurn));
  // Operator correction.
  const correction = send(s.turns, s.cur, 'No not the toys');
  assert.equal(correction.intentClass, INTENT_CLASSES.MODIFY);
  // The toy is now SUPERSEDED.
  assert.equal(toyTurn.status, TURN_STATUS.SUPERSEDED);
  assert.equal(toyTurn.supersededBy, correction.turnId);
  assert.equal(toyTurn.supersededReason, 'FRESH_OPERATOR_CORRECTION');
  // The toy is no longer authoritative.
  assert.equal(dispatchGate(s.turns, s.cur, toyTurn), false, 'dispatch gate must reject toy after correction');
  // The correction IS authoritative.
  assert.ok(dispatchGate(s.turns, s.cur, correction));
});

test('LIVE: retry after CANCELLED never reruns', () => {
  const s = newSession();
  const cancelledTurn = send(s.turns, s.cur, 'Start a podcast');
  finalise(s.turns, s.cur, cancelledTurn, TURN_STATUS.CANCELLED, FAILURE_CLASS.OPERATOR_CANCEL, '');
  // retryable is NO because CANCELLED is not retryable.
  const retryTurn = send(s.turns, s.cur, 'Try again');
  const r = TA.resolveRetryTarget(s.turns, s.cur, retryTurn);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'RETRY_TARGET_UNKNOWN');
});

test('LIVE: retry after SUPERSEDED never reruns', () => {
  const s = newSession();
  const superseded = send(s.turns, s.cur, 'Make a toy');
  superseded.status = TURN_STATUS.SUPERSEDED;
  superseded.supersededReason = 'FRESH_OPERATOR_CORRECTION';
  const retryTurn = send(s.turns, s.cur, 'Try again');
  const r = TA.resolveRetryTarget(s.turns, s.cur, retryTurn);
  assert.equal(r.ok, false);
});

test('LIVE: stale intent reaches dispatch after fresh correction → gate rejects', () => {
  const s = newSession();
  const toy = send(s.turns, s.cur, 'Make a toy');
  // Operator correction: toy is now SUPERSEDED by send() itself (not by us
  // doing it explicitly — that's the live wiring's job).
  const correction = send(s.turns, s.cur, 'No not the toys');
  assert.equal(toy.status, TURN_STATUS.SUPERSEDED);
  // The toy would now reach the dispatch boundary again. The gate rejects.
  assert.equal(dispatchGate(s.turns, s.cur, toy), false, 'gate must reject superseded toy');
});

test('LIVE: empty output after steer → structured failure card, never "(no output)"', () => {
  // A steer was consumed and produced empty output. The classifier must
  // route this to a FAILURE_CARD, never render the literal token.
  const steerTurn = {
    turnId: 'steer-1', sessionId: 's', intentClass: INTENT_CLASSES.STEER,
    authority: AUTHORITY.CURRENT, status: TURN_STATUS.FAILED,
    failureClass: FAILURE_CLASS.NETWORK, visibleText: '', emptyOutput: true,
  };
  const r = TA.classifyEmptyRelease(steerTurn);
  assert.equal(r.kind, 'FAILURE_CARD');
  assert.notEqual(r.reason, '(no output)', 'classification reason must never be the literal "(no output)"');
  assert.equal(r.state, 'FAILED');
});

test('LIVE: full operator sequence → all gates behave correctly', () => {
  const s = newSession();
  // toy COMPLETE
  const toy = send(s.turns, s.cur, 'Make a toy');
  assert.ok(dispatchGate(s.turns, s.cur, toy));
  finalise(s.turns, s.cur, toy, TURN_STATUS.COMPLETE, null, 'toy built');
  // podcast NETWORK_FAIL
  const podcast = send(s.turns, s.cur, 'Start a podcast');
  assert.ok(dispatchGate(s.turns, s.cur, podcast));
  finalise(s.turns, s.cur, podcast, TURN_STATUS.FAILED, FAILURE_CLASS.NETWORK, '');
  // try again — must pick podcast
  const retry = send(s.turns, s.cur, 'Try again');
  const resolved = TA.resolveRetryTarget(s.turns, s.cur, retry);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.turn.turnId, podcast.turnId);
  // Finalise retry as if the second podcast attempt succeeded.
  finalise(s.turns, s.cur, retry, TURN_STATUS.COMPLETE, null, 'podcast started');
  // no not the toys — toy must already be superseded; correction becomes
  // authoritative freshest turn.
  const correction = send(s.turns, s.cur, 'No not the toys');
  assert.equal(toy.status, TURN_STATUS.SUPERSEDED);
  assert.ok(dispatchGate(s.turns, s.cur, correction));
  assert.equal(dispatchGate(s.turns, s.cur, toy), false, 'dispatch gate must continue rejecting superseded toy');
  // If the toy somehow reached dispatch later (e.g. delayed worker wakeup),
  // the gate still rejects it.
  assert.equal(dispatchGate(s.turns, s.cur, toy), false, 'gate must reject superseded toy even after later turns');
});
