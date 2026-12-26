'use strict';
// lib/feedback-runtime.js
//
// Canonical bridge for MessageActionService.FEEDBACK_UP / FEEDBACK_DOWN.
// Stores thumbs-up/down votes on a bubble.turnId.
//
// Per docs/PURPCLAW_MESSAGE_ACTION_SPEC.md §"FEEDBACK_UP/DOWN → feedback.vote(bubble.turnId, ±1)".
//
// Contract:
//   - vote({ turnId, direction, sessionId?, bubbleId?, comment? }) → {ok, recorded, error?}
//     direction ∈ {+1, -1}
//   - Routes to lib/user-feedback.captureFeedback which writes NDJSON training data.
//   - Maps ±1 → 1-5 rating (up→5, down→1) since user-feedback's rating axis is 1..5.
//   - Never throws across the boundary; failures return {ok:false, error:{code,reason}}.
//
// Failures:
//   INVALID_DIRECTION   — direction is not +1 or -1
//   NO_TURN_ID          — turnId missing
//   CAPTURE_FAILED      — user-feedback.captureFeedback threw

let _fb = null;
let _loadErr = null;
try { _fb = require('./user-feedback'); } catch (e) { _loadErr = e; }

function vote(reqOrTurnId, directionOrOpts, opts) {
  // Accept ALL call shapes:
  //   1. vote({turnId, direction, sessionId?, bubbleId?, comment?})  — direct callers
  //   2. vote(turnId, direction, opts?)                                — explicit positional
  //   3. vote({turnId, vote, ...})                                     — dispatcher uses `vote` not `direction`
  let req;
  if (typeof reqOrTurnId === 'string' || typeof directionOrOpts === 'number') {
    req = Object.assign({ turnId: reqOrTurnId, direction: directionOrOpts }, opts || {});
  } else if (reqOrTurnId && typeof reqOrTurnId === 'object') {
    req = reqOrTurnId;
  } else {
    return { ok: false, error: { code: 'INVALID_ARGS', reason: 'first arg must be object or turnId string' } };
  }
  if (!_fb) {
    return { ok: false, error: { code: 'BRIDGE_UNAVAILABLE', reason: `user-feedback not loadable: ${_loadErr && _loadErr.message}` } };
  }
  if (!req || typeof req !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGS', reason: 'request must be an object' } };
  }
  // Direction comes from req.direction OR req.vote (dispatcher convention).
  const rawDir = req.direction != null ? req.direction : req.vote;
  const direction = Number(rawDir);
  if (direction !== 1 && direction !== -1) {
    return { ok: false, error: { code: 'INVALID_DIRECTION', reason: `direction must be +1 or -1 (got ${direction})` } };
  }
  const turnId = String(req.turnId || '').trim();
  if (!turnId) {
    return { ok: false, error: { code: 'NO_TURN_ID', reason: 'turnId required' } };
  }

  const rating = direction > 0 ? 5 : 1;
  const context = {
    turnId,
    sessionId: req.sessionId || null,
    bubbleId: req.bubbleId || null,
    source: 'message-action-service',
    operator: req.operator || null,
  };

  let result;
  try {
    result = _fb.captureFeedback(rating, req.comment || null, context);
  } catch (e) {
    return { ok: false, error: { code: 'CAPTURE_FAILED', reason: `user-feedback.captureFeedback threw: ${e.message}` } };
  }

  // captureFeedback returns boolean (true on success) or throws; defensive check:
  if (result === false) {
    return { ok: false, error: { code: 'CAPTURE_FAILED', reason: 'user-feedback.captureFeedback returned false' } };
  }

  return {
    ok: true,
    recorded: { turnId, direction, rating, ts: Date.now() },
  };
}

module.exports = {
  vote,
  // Test helper
  _state: () => ({ fbOk: !!_fb, loadErr: _loadErr && _loadErr.message }),
};
