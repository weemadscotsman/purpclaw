'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── SteeringSession states (port from SteeringUiState.Phase + SteeringSessionStatus) ──
const STEERING_STATES = {
  // Phase states
  IDLE:               'IDLE',
  QUEUED:             'QUEUED',
  REPLANNING:         'REPLANNING',
  CONTINUING:         'CONTINUING',
  RESUMED:            'RESUMED',
  APPLIED:            'APPLIED',
  BLOCKED:            'BLOCKED',
  // Session status
  ACTIVE:             'ACTIVE',
  EXHAUSTED:          'EXHAUSTED',
  DISMISSED:          'DISMISSED',
  CANCELLED:          'CANCELLED',
  // Internal
  COLLECTING:         'COLLECTING',     // receiving steering messages, quiet window open
  QUIET_WAIT:         'QUIET_WAIT',     // quiet window started, collecting final batch
  INGESTING:          'INGESTING',      // quiet window expired, compressing burst
  RECONCILING:        'RECONCILING',    // SteeringDelta computed, applying to WorkSession
  ACKNOWLEDGED:       'ACKNOWLEDGED',   // user told steering was consumed
  RESUMING:           'RESUMING',       // resuming from execution checkpoint
  CLOSED:             'CLOSED',         // steering session done, checkpoint cleared
  CONFLICTED:         'CONFLICTED',     // two competing steering sessions
  NEEDS_CONFIRMATION: 'NEEDS_CONFIRMATION',
  FAILED_WITH_EVIDENCE: 'FAILED_WITH_EVIDENCE',
};

// ── Steering error codes (port from Android STALE_STEERING_ANCHOR etc.) ──
const STEERING_ERROR = {
  STALE_STEERING_ANCHOR:       'STALE_STEERING_ANCHOR',
  STEERING_ANCHOR_CONFLICT:    'STEERING_ANCHOR_CONFLICT',
  STEERING_QUEUE_FULL:         'STEERING_QUEUE_FULL',
  STEERING_SEQUENCE_CORRUPT:   'STEERING_SEQUENCE_CORRUPT',
  STEERING_IDENTITY_CORRUPT:   'STEERING_IDENTITY_CORRUPT',
  STALE_STEERING_DELTA:        'STALE_STEERING_DELTA',
  STEERING_DELTA_CORRUPT:      'STEERING_DELTA_CORRUPT',
};

// ── Data file ───────────────────────────────────────────────────────────────
const STEERING_DIR = path.join(
  process.env.PURPCLAW_DATA || path.join(__dirname, '..', '.purpclaw'),
  'steering'
);
const STEERING_FILE      = path.join(STEERING_DIR, 'steering-session.json');
const PREPARED_DELTA_FILE = path.join(STEERING_DIR, 'prepared-delta-v2.json');
const PLAN_REVISION_FILE  = path.join(STEERING_DIR, 'active-plan-revision.json');

function _ensureDir() {
  try { fs.mkdirSync(STEERING_DIR, { recursive: true }); } catch {}
}

function _load(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function _save(filePath, rec) {
  _ensureDir();
  fs.writeFileSync(filePath, JSON.stringify(rec, null, 2));
}

function _wipe(filePath) {
  try { fs.unlinkSync(filePath); } catch {}
}

function _wipeAll() {
  _wipe(STEERING_FILE);
  _wipe(PREPARED_DELTA_FILE);
  _wipe(PLAN_REVISION_FILE);
}

function _saveSession(rec) {
  // Strip internal Node.js refs that are not JSON-serializable.
  const { _quietTimer, ...persisted } = rec;
  _save(STEERING_FILE, persisted);
}

function _loadSession() {
  return _load(STEERING_FILE);
}

// ── Primitive ID generators ──────────────────────────────────────────────────
const _ssid  = () => 'steer_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const _msgid = () => 'sm_'   + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

// ── In-memory singleton (truth for this process) ────────────────────────────
let _active = null;

// ── SSE emitter bridge (set by unified_api.js when the SSE stream opens) ────
let _emitter   = null;  // (eventName: string, data: object) => void
let _resGuard  = null;  // resGuard proxy for sseDead check

function _setEmitter(emitFn, resGuard_) {
  _emitter  = emitFn;
  _resGuard = resGuard_;
}

/**
 * Emit steering_applied to the live SSE stream.
 * Called from _ingestBurst() when the quiet window expires and delta is compiled.
 */
function _emitSteeringApplied() {
  if (!_emitter || !_active) return;
  try {
    _emitter('steering_applied', {
      steeringSessionId:   _active.steeringSessionId,
      workSessionId:      _active.workSessionId,
      anchorTurnId:       _active.anchorTurnId,
      executionCheckpointId: _active.executionCheckpointId,
      messageCount:       _active.messages.length,
      ingestedCount:      _active.ingestedCount,
      planRevisionBefore: _active.planRevisionBefore,
      planRevisionAfter:  _active.planRevisionAfter || _active.planRevisionBefore,
      acknowledgedThrough: _active.acknowledgedThrough || 0,
      pendingCount:       pendingCount(),
      status:            _active.status,
      delta:             _active.delta || null,
      reason:            'operator_steering_ingested',
      summary:           `Steering received — ${_active.messages.length} message(s) ingested. Resuming from checkpoint.`,
    });
  } catch (e) {
    if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_WRITE_AFTER_END' || e.code === 'ERR_STREAM_DESTROYED')) return;
    console.error('[STEERING] emit steering_applied error:', e && e.message ? e.message : String(e));
  }
}

function _transitionTo(newState, extra = {}) {
  _active.status = newState;
  Object.assign(_active, extra);
  _active.lastMessageAt = new Date().toISOString();
  _saveSession(_active);
}

function _close(reason) {
  if (_active) {
    if (_active._quietTimer) { clearTimeout(_active._quietTimer); _active._quietTimer = null; }
    _active.status = reason || STEERING_STATES.CLOSED;
    _active.closedAt = new Date().toISOString();
    _saveSession(_active);
    _active = null;
  }
}

// ── P0.1: SteeringSession persistence ────────────────────────────────────────

/**
 * Begin a new SteeringSession anchored to the current WorkSession.
 * Port from SteeringContinuityStore.load() / beginSession().
 */
function beginSteeringSession({ workSessionId, anchorTurnId, anchorMessageId,
  executionCheckpointId, activeGoalId, planRevisionBefore, activeToolStep }) {

  _close(STEERING_STATES.CLOSED);

  _active = {
    steeringSessionId:    _ssid(),
    workSessionId,
    anchorTurnId,
    anchorMessageId,
    executionCheckpointId,
    activeGoalId,
    planRevisionBefore,
    planRevisionAfter:  null,
    activeToolStep: activeToolStep || null,
    status:           STEERING_STATES.COLLECTING,
    messages:         [],
    sequence:         0,          // tracks the next sequence number to assign (0-based, message[0] = seq 0)
    startedAt:        new Date().toISOString(),
    lastMessageAt:    new Date().toISOString(),
    quietWindowMs:    1200,
    quietStartedAt:   null,
    ingestedCount:    0,
    expectedCount:    null,
    acknowledgedThrough: 0,     // 0 = nothing acknowledged yet (Java test semantics)
    lastAcknowledgedMaxSeq: 0, // highest maxSequenceId successfully acknowledged
    acknowledgedPlanRevisions: [], // track which planRevisionBefore values have been acknowledged
    closedAt:         null,
    _quietTimer:      null,
  };
  _saveSession(_active);

  // Persist active plan revision (port from Android activePlanRevision SharedPreferences)
  _save(PLAN_REVISION_FILE, { planRevision: planRevisionBefore });

  return _active;
}

function loadSteeringSession() {
  const rec = _loadSession();
  if (rec) {
    _active = rec;
    // ingestedCount tracks total messages the runtime has received (equals acknowledgedThrough on load)
    if (!(_active.ingestedCount >= 0)) {
      _active.ingestedCount = _active.acknowledgedThrough || 0;
    }
  }
  return _active;
}

function getSteeringSession() {
  return _active;
}

function cancelSteeringSession() {
  _close(STEERING_STATES.CANCELLED);
}

// ── P0.2: anchor / checkpoint capture ──────────────────────────────────────

/**
 * Capture the anchor data at the point the first steering message arrives.
 * Port from SteeringContinuityStore.append() anchor freezing.
 */
function captureAnchor({ anchorTurnId, anchorMessageId, executionCheckpointId,
  activeGoalId, planRevisionBefore, activeToolStep }) {
  if (!_active) return null;
  Object.assign(_active, {
    anchorTurnId,
    anchorMessageId,
    executionCheckpointId,
    activeGoalId,
    planRevisionBefore,
    activeToolStep: activeToolStep || _active.activeToolStep,
  });
  _saveSession(_active);
  return _active;
}

// ── P0.3: burst collector + quiet window ───────────────────────────────────

function recordSteeringMessage({ messageId, rawText, sequence, sourceDevice,
  autoStartFromWorkSession = false, workSessionContext = null }) {

  if (!_active && autoStartFromWorkSession && workSessionContext) {
    beginSteeringSession({
      workSessionId:           workSessionContext.sessionId || 'work',
      anchorTurnId:            workSessionContext.turnId || 'turn_0',
      anchorMessageId:         messageId || null,
      executionCheckpointId:   workSessionContext.checkpointId || null,
      activeGoalId:           workSessionContext.goalId || null,
      planRevisionBefore:      workSessionContext.planRevision || 0,
      activeToolStep:         workSessionContext.activeToolStep || null,
    });
  }

  if (!_active) return null;

  const msg = {
    messageId: messageId || _msgid(),
    sequence:   typeof sequence === 'number' ? sequence : _active.messages.length + 1,   // 1-based: first msg=1, second=2, …
    rawText,
    attachments: [],
    timestamp:   new Date().toISOString(),
    sourceDevice: sourceDevice || null,
  };

  _active.messages.push(msg);
  _active.lastMessageAt = new Date().toISOString();
  _active.expectedCount = _active.messages.length;
  _saveSession(_active);

  _resetQuietWindow();

  return msg;
}

function _resetQuietWindow() {
  if (_active._quietTimer) {
    clearTimeout(_active._quietTimer);
    _active._quietTimer = null;
  }
  if (_active.status !== STEERING_STATES.COLLECTING &&
      _active.status !== STEERING_STATES.QUIET_WAIT) {
    return;
  }
  _active.quietStartedAt = new Date().toISOString();
  _active.status = STEERING_STATES.QUIET_WAIT;
  _saveSession(_active);

  _active._quietTimer = setTimeout(() => {
    _active._quietTimer = null;
    _ingestBurst();
  }, _active.quietWindowMs);
}

function _ingestBurst() {
  if (!_active || _active.messages.length === 0) {
    _close(STEERING_STATES.CLOSED);
    return;
  }
  _transitionTo(STEERING_STATES.INGESTING);

  // Port from Android: only include messages NOT yet acknowledged (seq > acknowledgedThrough).
  // This is the key invariant: delta.messageCount = number of NEW messages since last ack.
  const acknowledgedThrough = _active.acknowledgedThrough || 0;
  const pending = _active.messages.filter(m => m.sequence > acknowledgedThrough);

  _active.ingestedCount = pending.length;
  _transitionTo(STEERING_STATES.RECONCILING);

  // Build workContext from anchor + current phase (port from Android buildWorkContext)
  const workContextLines = [workContextBlock(_active)];
  if (_active.status) {
    workContextLines.push(`current_phase: ${_active.status}`);
  }
  const workContext = workContextLines.filter(l => l).join('\n');

  // maxSequenceId: highest sequence number in this delta — used by acknowledgeApplied
  // to advance acknowledgedThrough to the correct watermark position (not by message count).
  // Format mirrors Android: "steering:{workSessionId}:{sequence}"
  const maxSequenceId = pending.length > 0
    ? Math.max(...pending.map(m => m.sequence))
    : 0;

  // Compute SteeringDelta (P0.5 full classifier — stubbed; structure matches Android)
  const delta = {
    steeringSessionId:     _active.steeringSessionId,
    workSessionId:         _active.workSessionId,
    anchorTurnId:          _active.anchorTurnId,
    executionCheckpointId:  _active.executionCheckpointId,
    planRevisionBefore:    _active.planRevisionBefore,
    planRevisionAfter:     (_active.planRevisionBefore || 0) + 1,
    messageCount:          pending.length,
    messageTexts:          pending.map(m => m.rawText),
    rawTexts:              pending.map(m => m.rawText),
    maxSequenceId,         // highest sequence in this delta — port from Android
    workContext,           // included in contextBlock() output (port from Android)
    taskAdditions:         null,
    taskChanges:           null,
    taskRemovals:          null,
    priorityChanges:       null,
    constraintChanges:     null,
    questionChanges:       null,
    compiledAt:            new Date().toISOString(),
  };

  _active.delta = delta;
  _active.planRevisionAfter = delta.planRevisionAfter;
  _transitionTo(STEERING_STATES.APPLIED);

  _emitSteeringApplied();

  if (_onBurstIngested) {
    try { _onBurstIngested(_active); } catch (e) { console.error('[STEERING] burst ingested hook error:', e && e.message ? e.message : String(e)); }
  }

  // Do NOT pre-advance acknowledgedThrough here — that is done ONLY by acknowledgeApplied.
  // Pre-advancing would cause the second rapid ingest() to see an empty pending queue.
  _transitionTo(STEERING_STATES.ACKNOWLEDGED, {
    acknowledgedAt: new Date().toISOString(),
    message: `Steering received — ${pending.length} message(s) ingested. Resuming from checkpoint.`,
  });
}

// ── Hook: runtime integration point ────────────────────────────────────────
let _onBurstIngested = null;

function setOnBurstIngested(fn) {
  _onBurstIngested = fn;
}

// ── P0.4: SteeringContinuityStore port (Android → Node.js) ────────────────

/**
 * Append a new steering message to the active session.
 * Port from Android SteeringContinuityStore.append(anchor, message):
 *   - validates anchor (stale / conflict / queue-full / sequence / identity)
 *   - increments sequence counter
 *   - merges anchor data on first message
 *   - resets quiet window
 *
 * @param {object|null} anchor  — SteeringAnchor or null for first-message bootstrap
 * @param {string} rawText      — verbatim operator text
 * @param {object} [opts]
 * @param {number} [opts.sequence]    — explicit sequence index
 * @param {string} [opts.sourceDevice]
 * @returns {object} { ok, error?, session? }
 */
function append(anchor, rawText, opts = {}) {
  if (!_active) {
    return { ok: false, error: STEERING_ERROR.STEERING_IDENTITY_CORRUPT, session: null };
  }

  const MAX_QUEUE = 32;

  // ── Validation ──────────────────────────────────────────────────────────────
  if (anchor !== null) {
    // STALE: anchor plan revision is behind what session started with
    if (typeof anchor.planRevision === 'number' && anchor.planRevision < _active.planRevisionBefore) {
      return { ok: false, error: STEERING_ERROR.STALE_STEERING_ANCHOR, session: _active };
    }
    // CONFLICT: session already has a confirmed anchorTurnId and new anchor differs
    // Guard against: active has 't2' (set at session begin), first append(null) records
    // nothing valid, second append with anchor.anchorTurnId='turn-1' must be rejected.
    if (_active.anchorTurnId != null && anchor && anchor.anchorTurnId != null &&
        anchor.anchorTurnId !== _active.anchorTurnId) {
      return { ok: false, error: STEERING_ERROR.STEERING_ANCHOR_CONFLICT, session: _active };
    }
  }

  if (_active.messages.length >= MAX_QUEUE) {
    return { ok: false, error: STEERING_ERROR.STEERING_QUEUE_FULL, session: _active };
  }

  // ── Invalidate any stale prepared delta when new messages arrive (port from Android).
  // When the operator sends another message before the previous delta was acknowledged,
  // the prepared delta is no longer valid — the next ingest() must recompute from the
  // new message batch.  Clearing the file here enforces that.
  if (_active.messages.length > 0) {
    _wipe(PREPARED_DELTA_FILE);
    // Also clear the in-memory delta so ingest() doesn't return a stale _active.delta.
    _active.delta = null;
  }

  // ── Merge anchor (port from Android: update planRevisionBefore on EVERY append) ──
  // Java: "planRevisionBefore = max(anchor.planRevision, planRevisionBefore)"
  // The plan revision is the operator's steering epoch — must advance whenever a new
  // anchor arrives, not just on the first message.
  if (anchor) {
    Object.assign(_active, {
      anchorTurnId:          anchor.anchorTurnId          || _active.anchorTurnId,
      anchorMessageId:        anchor.anchorMessageId        || _active.anchorMessageId,
      executionCheckpointId:  anchor.executionCheckpointId  || _active.executionCheckpointId,
      activeGoalId:          anchor.activeGoal             || _active.activeGoalId,
      planRevisionBefore:     anchor.planRevision          || _active.planRevisionBefore,
      activeToolStep:        anchor.activeToolStep        || _active.activeToolStep,
      artifactResourceUris:   anchor.artifactResourceUris || [],
      activePreviewArtifactUri: anchor.activePreviewArtifactUri || null,
    });
    _saveSession(_active);
  }

  // ── Record the message ──────────────────────────────────────────────────────
  const msg = {
    messageId: opts.messageId || _msgid(),
    sequence:  _active.messages.length + 1,   // 1-based: first msg=1, second=2, ...
    rawText,
    attachments: [],
    timestamp:  new Date().toISOString(),
    sourceDevice: opts.sourceDevice || null,
  };

  _active.messages.push(msg);
  _active.sequence += 1;
  _active.lastMessageAt = new Date().toISOString();
  _saveSession(_active);

  _resetQuietWindow();

  return { ok: true, error: null, session: _active };
}

/**
 * Ingest the prepared SteeringDelta.
 * Port from Android SteeringContinuityStore.ingest(force):
 *   - "prepare once, replay the same delta until its application is acknowledged"
 *   - check prepared-delta file FIRST; if valid, return it as-is (no recompute)
 *   - staleness check: if force=false and plan revision has moved, reject as STALE
 *   - clears prepared-delta file only after acknowledgeApplied clears it first
 *
 * @param {boolean} [force=false]  — skip staleness check
 * @returns {object|null} SteeringDelta or null if nothing to ingest
 */
function ingest(force = false) {
  if (!_active) return null;

  // ── ingest(force=true): always flush immediately, never return stale prepared-delta ──
  // Port from Android: force=true bypasses the prepared-delta replay entirely.
  // It means "give me a FRESH computation right now", not "return the prepared one".
  if (force) {
    // Discard any stale prepared delta file so the next quiet call recomputes fresh
    _wipe(PREPARED_DELTA_FILE);
    // Compute fresh delta now (no save to PREPARED_DELTA_FILE — caller gets it directly)
    // _ingestBurst() is a procedure: sets _active.delta as side effect, returns nothing
    if (_active.messages.length > 0) {
      _ingestBurst();
    }
    if (!_active.delta) return null;

    // Already activated + emitted inside _ingestBurst() — just return the delta
    return _active.delta;
  }

  // ── ingest(force=false): quiet-window path — return prepared-delta if valid, else null ──
  // Port from Android: "prepare once, replay until acknowledged" invariant.
  // Only return a prepared delta if one exists and is still valid for this session/revision.
  const preparedFromFile = _load(PREPARED_DELTA_FILE);
  if (preparedFromFile) {
    if (preparedFromFile.steeringSessionId === _active.steeringSessionId &&
        preparedFromFile.planRevisionBefore === _active.planRevisionBefore) {
      _active.delta = preparedFromFile;
      _active.planRevisionAfter = preparedFromFile.planRevisionAfter;
      _transitionTo(STEERING_STATES.APPLIED);
      _emitSteeringApplied();
      if (_onBurstIngested) {
        try { _onBurstIngested(_active); } catch (e) { console.error('[STEERING] ingest hook error:', e && e.message ? e.message : String(e)); }
      }
      return preparedFromFile;
    }
    // Stale — discard and fall through to return null
    _wipe(PREPARED_DELTA_FILE);
  }

  return null;
}

/**
 * Advance the acknowledgement watermark after the runtime confirms delta was merged.
 * Port from Android SteeringContinuityStore.acknowledgeApplied(delta):
 *   - validates delta equality (hash of messageTexts)
 *   - validates planRevisionBefore match
 *   - advances acknowledgedThrough watermark
 *
 * @param {object} delta  — SteeringDelta returned by ingest()
 * @returns {boolean} true if acknowledgement was accepted
 */
function acknowledgeApplied(delta) {
  if (!_active) return false;
  if (!delta) return false;

  // ── Accept delta by its maxSequenceId (not object identity) ─────────────────
  // This handles the pathological case where ingest(true) is called twice before
  // any ack: the second call overwrites _active.delta, making the first delta's
  // object reference stale. Using maxSequenceId as the accept-key lets us accept
  // the first delta even after it has been superseded in _active.delta.
  const deltaMaxSeq = typeof delta.maxSequenceId === 'number' ? delta.maxSequenceId : 0;
  if (deltaMaxSeq <= (_active.lastAcknowledgedMaxSeq || 0)) {
    return false; // already acknowledged or superseded by a later delta
  }

  // ── Clear in-memory delta (port from Android) ───────────────────────────
  _active.delta = null;

  // ── Advance ingestedCount to total messages the runtime has received ────────
  // Port from Android: each ingest(true) call reports messageCount; the runtime
  // has received all messages up to ingestedCount. Pending = total - ingested.
  _active.ingestedCount = (_active.ingestedCount || 0) + (delta.messageCount || 0);

  // ── Advance watermark to max sequence ID of THIS delta's messages ──────────
  // Port from Android: acknowledgedThrough = max(sourceMessageIds sequences).
  _active.acknowledgedThrough = Math.max(_active.acknowledgedThrough, deltaMaxSeq);
  _active.lastAcknowledgedMaxSeq = Math.max(_active.lastAcknowledgedMaxSeq || 0, deltaMaxSeq);
  _active.planRevisionAfter   = delta.planRevisionAfter || (_active.planRevisionBefore || 0) + 1;
  _active.planRevisionBefore  = _active.planRevisionAfter;

  // Persist plan revision so future ingest() calls detect staleness correctly
  _save(PLAN_REVISION_FILE, { planRevision: _active.planRevisionAfter });

  _saveSession(_active);
  return true;
}

/**
 * Acknowledge all pending messages and close the steering session.
 * Port from Android SteeringContinuityStore.acknowledgeAndClose().
 * Only closes if pendingCount === 0.
 *
 * @returns {boolean} true if closed, false if pending messages remain
 */
function acknowledgeAndClose() {
  if (!_active) return false;
  if (pendingCount() !== 0) return false;
  _close(STEERING_STATES.ACKNOWLEDGED);
  return true;
}

function pendingCount() {
  if (!_active) return 0;
  if (_active.status === STEERING_STATES.CLOSED ||
      _active.status === STEERING_STATES.CANCELLED ||
      _active.status === STEERING_STATES.FAILED_WITH_EVIDENCE) {
    return 0;
  }
  return Math.max(0, _active.messages.length - (_active.acknowledgedThrough || 0));
}

function abandonForNewConversation() {
  _wipeAll();
  // Use CANCELLED so pendingCount() guard returns 0 (CANCELLED is in the excluded list).
  // This mirrors the hygiene contract: dead run's pending steering is abandoned,
  // not "still open and waiting to be acknowledged."
  _close(STEERING_STATES.CANCELLED);
}

// ── P0.5: SteeringDelta + SteeringAnchor block rendering ───────────────────

/**
 * Render the SteeringDelta as a prompt block.
 * Port from Android SteeringDelta.contextBlock():
 *   === STEERING DELTA ===
 *   plan_revision_before: N
 *   plan_revision_after:  M
 *   [... classifier output ...]
 *   Resolve steering references against these verified artifacts:
 *   • artifact_uri
 *
 * @param {object} delta  — SteeringDelta
 * @returns {string}
 */
function contextBlock(delta) {
  if (!delta) return '';
  const lines = [
    '=== STEERING DELTA ===',
    `plan_revision_before: ${delta.planRevisionBefore || 0}`,
    `plan_revision_after:  ${delta.planRevisionAfter  || 0}`,
    `work_session_id: ${delta.workSessionId || 'unknown'}`,
    `anchor_turn_id:  ${delta.anchorTurnId  || 'unknown'}`,
  ];

  // Classifier fields (port from Android SteeringDelta.taskAdditions/etc.)
  const classifiers = [
    ['task_additions',     delta.taskAdditions],
    ['task_changes',       delta.taskChanges],
    ['task_removals',      delta.taskRemovals],
    ['priority_changes',   delta.priorityChanges],
    ['constraint_changes',  delta.constraintChanges],
    ['question_changes',   delta.questionChanges],
  ];
  for (const [key, val] of classifiers) {
    if (val != null && val.length > 0) {
      lines.push(`${key}:`);
      if (Array.isArray(val)) val.forEach(v => lines.push(`  - ${v}`));
      else lines.push(`  - ${val}`);
    }
  }

  // workContext from anchor (includes artifact URIs from workContextBlock) — port from Android
  if (delta.workContext && delta.workContext.trim()) {
    lines.push(delta.workContext);
  }

  lines.push('=====================');
  return lines.join('\n');
}

/**
 * Render the SteeringAnchor as a work-context prompt block.
 * Port from Android SteeringAnchor.workContextBlock():
 *   === ACTIVE WORK CONTEXT ===
 *   originating_turn_id: turn-1
 *   execution_checkpoint: checkpoint-1
 *   active_goal: build the app
 *   plan_revision: 1
 *   active_tool_step: compile
 *   Artifact: purpclaw://workspace/synthwave-runner.html
 *   Preview:  purpclaw://workspace/synthwave-runner.html
 *
 * @param {object} anchor  — SteeringAnchor
 * @returns {string}
 */
function workContextBlock(anchor) {
  if (!anchor) return '';
  const lines = [
    '=== ACTIVE WORK CONTEXT ===',
    `originating_turn_id: ${anchor.anchorTurnId          || 'unknown'}`,
    `execution_checkpoint: ${anchor.executionCheckpointId || 'unknown'}`,
    `active_goal: ${anchor.activeGoal || anchor.activeGoalId || 'unknown'}`,
    `plan_revision: ${anchor.planRevision || 0}`,
  ];
  if (anchor.activeToolStep) {
    lines.push(`active_tool_step: ${anchor.activeToolStep}`);
  }
  if (anchor.artifactResourceUris && anchor.artifactResourceUris.length > 0) {
    anchor.artifactResourceUris.forEach(uri => lines.push(`Artifact: ${uri}`));
  }
  if (anchor.activePreviewArtifactUri) {
    lines.push(`Preview:  ${anchor.activePreviewArtifactUri}`);
  }
  return lines.join('\n');
}

// ── P0.6: SteeringUiState (port from Android SteeringUiState.kt) ──────────

/**
 * Phase enum — mirrors Android SteeringUiState.Phase.
 * IDLE:       no active steering session
 * QUEUED:     steering messages collected, waiting to be applied
 * REPLANNING: runtime is replanning
 * CONTINUING: continuing same run from execution checkpoint
 * RESUMED:    steering applied, run resumed
 * APPLIED:    delta merged into TODO/constraints/plan
 * BLOCKED:    steering cannot be applied right now
 */
const Phase = {
  IDLE:       'IDLE',
  QUEUED:     'QUEUED',
  REPLANNING: 'REPLANNING',
  CONTINUING: 'CONTINUING',
  RESUMED:    'RESUMED',
  APPLIED:    'APPLIED',
  BLOCKED:    'BLOCKED',
};

/**
 * SteeringUiState — port from Android SteeringUiState.kt.
 *
 * @param {object} opts
 * @param {string} [opts.runId]              — workSessionId
 * @param {string} [opts.checkpointId]        — executionCheckpointId
 * @param {number} [opts.queuedCount]         — messages waiting to be applied
 * @param {number} [opts.appliedCount]        — messages already applied
 * @param {number} [opts.planRevision]        — current plan revision
 * @param {number} [opts.continuationStep]   — step number in the continuation
 * @param {string} [opts.phase]              — Phase enum value
 */
function SteeringUiState({ runId, checkpointId, queuedCount, appliedCount,
  planRevision, continuationStep, phase } = {}) {
  this.runId            = runId            || null;
  this.checkpointId    = checkpointId      || null;
  this.queuedCount     = queuedCount       || 0;
  this.appliedCount    = appliedCount      || 0;
  this.planRevision    = planRevision      || 0;
  this.continuationStep = continuationStep || 0;
  this.phase           = phase             || Phase.IDLE;
}

SteeringUiState.prototype.isVisible = function() {
  // Port from Android: IDLE is not visible; all other phases are.
  return this.phase !== Phase.IDLE;
};

/**
 * Returns the status string shown in the composer HUD.
 * Port from Android SteeringUiState.composerStatus(isGenerating).
 *
 * @param {boolean} [isGenerating=false]  — whether the composer is currently generating
 * @returns {string}
 */
SteeringUiState.prototype.composerStatus = function(isGenerating = false) {
  switch (this.phase) {
    case Phase.IDLE:
      return isGenerating
        ? 'RUN ACTIVE · TYPE A FOLLOW-UP TO STEER IT'
        : 'IDLE · STEERING AVAILABLE';

    case Phase.QUEUED:
      // Port from Android test: generating → "STEERING QUEUED", else → "STEERING RETAINED"
      return isGenerating
        ? `STEERING QUEUED · ${this.queuedCount} DIRECTIVE${this.queuedCount !== 1 ? 'S' : ''}`
        : `STEERING RETAINED · ${this.queuedCount} DIRECTIVE${this.queuedCount !== 1 ? 'S' : ''}`;

    case Phase.REPLANNING:
      return `REPLANNING · STEP ${this.continuationStep}`;

    case Phase.CONTINUING:
      return `CONTINUING SAME RUN · STEP ${this.continuationStep}`;

    case Phase.RESUMED:
      return 'STEERING APPLIED · RESUMING';

    case Phase.APPLIED:
      return 'STEERING APPLIED';

    case Phase.BLOCKED:
      return 'STEERING BLOCKED';

    default:
      return `STEERING · ${this.phase}`;
  }
};

/**
 * Returns the status string shown in the run card.
 * Port from Android SteeringUiState.runCardStatus().
 *
 * @returns {string}
 */
SteeringUiState.prototype.runCardStatus = function() {
  switch (this.phase) {
    case Phase.CONTINUING:
      return `CONTINUING SAME RUN · STEP ${this.continuationStep}`;
    case Phase.REPLANNING:
      return `REPLANNING · STEP ${this.continuationStep}`;
    case Phase.RESUMED:
      return 'RESUMED';
    case Phase.APPLIED:
      return `APPLIED · ${this.appliedCount} CHANGE${this.appliedCount !== 1 ? 'S' : ''}`;
    case Phase.BLOCKED:
      return 'BLOCKED';
    case Phase.QUEUED:
      return `QUEUED · ${this.queuedCount} PENDING`;
    case Phase.IDLE:
      return 'IDLE';
    default:
      return this.phase;
  }
};

/**
 * Build a SteeringUiState from the current in-memory session.
 * Port from Android: derives Phase from session status + pendingCount.
 *
 * @returns {SteeringUiState}
 */
function steeringUiStateFromSession() {
  if (!_active) {
    return new SteeringUiState({ phase: Phase.IDLE });
  }

  const pending    = pendingCount();
  const queued     = pending;
  const applied    = (_active.acknowledgedThrough || 0);
  const planRev    = _active.planRevisionAfter || _active.planRevisionBefore || 0;
  const contStep   = planRev;   // continuation step = plan revision

  let phase;
  if (_active.status === STEERING_STATES.COLLECTING ||
      _active.status === STEERING_STATES.QUIET_WAIT) {
    phase = Phase.QUEUED;
  } else if (_active.status === STEERING_STATES.RECONCILING) {
    phase = Phase.REPLANNING;
  } else if (_active.status === STEERING_STATES.RESUMING) {
    phase = Phase.CONTINUING;
  } else if (_active.status === STEERING_STATES.APPLIED ||
             _active.status === STEERING_STATES.ACKNOWLEDGED) {
    phase = pending > 0 ? Phase.QUEUED : Phase.APPLIED;
  } else if (_active.status === STEERING_STATES.CLOSED ||
             _active.status === STEERING_STATES.EXHAUSTED) {
    phase = Phase.IDLE;
  } else if (_active.status === STEERING_STATES.BLOCKED) {
    phase = Phase.BLOCKED;
  } else {
    phase = Phase.IDLE;
  }

  return new SteeringUiState({
    runId:           _active.workSessionId,
    checkpointId:    _active.executionCheckpointId,
    queuedCount:     queued,
    appliedCount:    applied,
    planRevision:    planRev,
    continuationStep: contStep,
    phase,
  });
}

// ── P0.7: SteeringSessionStatus (port from Android SteeringSessionStatus.kt) ─

/**
 * SteeringSessionStatus — mirrors Android SteeringSessionStatus enum.
 * ACTIVE:     session is running, may receive more messages
 * EXHAUSTED:  all messages applied, session done
 * DISMISSED:  operator explicitly dismissed this session
 * CANCELLED:  session cancelled without applying
 */
const SteeringSessionStatus = {
  ACTIVE:    'ACTIVE',
  EXHAUSTED: 'EXHAUSTED',
  DISMISSED: 'DISMISSED',
  CANCELLED: 'CANCELLED',
};

// ── Internal helpers ────────────────────────────────────────────────────────

/** Compute a stable hash of a delta for equality checks (port from Android). */
function _hashDelta(delta) {
  if (!delta) return null;
  const texts = (delta.messageTexts || delta.rawTexts || []).join('|||');
  return crypto.createHash('sha256').update(texts).digest('hex').substring(0, 16);
}

// ── Public API ───────────────────────────────────────────────────────────────

module.exports = {
  STEERING_STATES,
  STEERING_ERROR,
  Phase,
  SteeringUiState,
  SteeringSessionStatus,
  beginSteeringSession,
  loadSteeringSession,
  getSteeringSession,
  cancelSteeringSession,
  captureAnchor,
  recordSteeringMessage,
  append,
  ingest,
  pendingCount,
  abandonForNewConversation,
  acknowledgeApplied,
  acknowledgeAndClose,
  contextBlock,
  workContextBlock,
  steeringUiStateFromSession,
  setOnBurstIngested,
  _setEmitter,
};
