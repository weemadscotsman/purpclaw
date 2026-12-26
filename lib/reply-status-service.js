'use strict';
// lib/reply-status-service.js
//
// PURPCLAW ReplyStatusService — single source of truth for turn-level status.
// See docs/PURPCLAW_REPLY_STATUS_SPEC.md (Phase 1: skeleton + in-memory map).
//
// Contract:
//   - One ReplyStatus per requestId, kept in memory for the turn's duration.
//   - Every mutation publishes a `reply.status.*` event on the unified event bus
//     so web/mobile/TUI/CLI renderers all see the same numbers.
//   - Cost is two-stage: estimated during streaming, reconciled after provider
//     returns usage. Receipt is the frozen final state (Phase 3 adds SQLite).
//   - Observability NEVER breaks inference: every bus call is wrapped in a
//     swallowed try/catch matching lib/llm-provider.js's contract.
//
// What this file does NOT do yet (deferred to later phases):
//   - SQLite persistence (Phase 3)
//   - SSE endpoint (Phase 4)
//   - Per-surface rendering (Phases 5–8)
//   - Real cost lookup against lib/usage-pricing.js (Phase 9)
//   - Access resolver integration (Phase 9)
//   - Telemetry spans correlated by requestId (Phase 10)
//
// Edit with care: this service is the canonical calculation path. No renderer
// or downstream subsystem should recompute tokens, context, or cost.

'use strict';

const crypto = require('crypto');

// Bus import follows the established pattern (lib/event-bus.js → ../unified_eventbus).
// We tolerate the bus being absent (boot order, tests) — the service still works
// in-process; only cross-process fan-out is lost.
let _bus = null;
try { _bus = require('./event-bus'); } catch (_) { /* bus optional */ }

function _publish(topic, payload) {
  // Match lib/llm-provider.js:17 contract — "observability never breaks inference".
  try {
    if (_bus && typeof _bus.publish === 'function') {
      _bus.publish(topic, payload);
    }
  } catch (_) { /* swallow — do not turn a status update into a turn failure */ }
}

function _now() { return Date.now(); }

function _uuid() { return crypto.randomUUID(); }

function _emptyPermissions() {
  return { filesystem: false, shell: false, browser: false, device: false, camera: false };
}

function _band(percent) {
  // Spec §"Context Warning Bands": 70/85/95.
  if (percent >= 95) return 'critical';
  if (percent >= 85) return 'high';
  if (percent >= 70) return 'elevated';
  return 'normal';
}

function _initStatus(requestId, conversationId) {
  return {
    requestId,
    conversationId,

    provider: null,
    model: null,

    // Context
    contextUsedTokens: 0,
    contextWindowTokens: 0,
    contextRemainingTokens: 0,
    contextUsedPercent: 0,
    contextState: 'normal',

    // Tokens (provider-truth at completion; streaming deltas in flight)
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,

    // Cost
    estimatedCostUsd: 0,
    actualCostUsd: null,        // null until reconciled
    costConfidence: 'estimated',
    sessionCostUsd: 0,

    // Access
    accessMode: 'chat',
    permissions: null,          // omitted from compact view unless set

    // Runtime state
    activeTools: 0,
    backgroundTasks: { active: 0, queued: 0 },
    agents: { active: 0, totalSpawned: 0 },

    state: 'idle',

    // Timing
    startedAt: _now(),
    endedAt: null,
    elapsedMs: 0,

    // Receipt meta
    turnId: _uuid(),
    warnings: []
  };
}

class ReplyStatusService {
  constructor(opts = {}) {
    this._statuses = new Map();           // requestId → ReplyStatus
    this._sessionCost = new Map();        // conversationId → running USD total
    this._clock = opts.clock || _now;     // injectable for tests
    this._uuid = opts.uuid || _uuid;
    // Optional cost-lookup hook (Phase 9 wires lib/usage-pricing.js here).
    // Signature: ({provider, model, inputTokens, outputTokens, cachedTokens}) → usd
    this._costLookup = opts.costLookup || null;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  start(requestId, conversationId) {
    if (!requestId) throw new Error('ReplyStatusService.start: requestId required');
    if (!conversationId) throw new Error('ReplyStatusService.start: conversationId required');
    if (this._statuses.has(requestId)) {
      // Reuse instead of clobber — agent-loop may re-enter the same turn.
      return this._statuses.get(requestId);
    }
    const s = _initStatus(requestId, conversationId);
    s.startedAt = this._clock();
    s.state = 'thinking';
    this._statuses.set(requestId, s);
    _publish('reply.status.started', { requestId, conversationId, state: s.state, startedAt: s.startedAt });
    return s;
  }

  setProvider(requestId, provider, model) {
    const s = this._require(requestId);
    s.provider = provider || null;
    s.model = model || null;
    _publish('reply.status.model', { requestId, provider: s.provider, model: s.model });
    return s;
  }

  setContext(requestId, usedTokens, windowTokens) {
    const s = this._require(requestId);
    const used = Math.max(0, Number(usedTokens) || 0);
    const win = Math.max(0, Number(windowTokens) || 0);
    s.contextUsedTokens = used;
    s.contextWindowTokens = win;
    s.contextRemainingTokens = Math.max(0, win - used);
    s.contextUsedPercent = win > 0 ? +((used / win) * 100).toFixed(1) : 0;
    const prevState = s.contextState;
    s.contextState = _band(s.contextUsedPercent);
    if (s.contextState !== 'normal' && !s.warnings.includes(`context_${s.contextState}`)) {
      s.warnings.push(`context_${s.contextState}`);
    }
    _publish('reply.status.context', {
      requestId,
      contextUsedTokens: s.contextUsedTokens,
      contextWindowTokens: s.contextWindowTokens,
      contextRemainingTokens: s.contextRemainingTokens,
      contextUsedPercent: s.contextUsedPercent,
      contextState: s.contextState,
      stateChanged: prevState !== s.contextState
    });
    return s;
  }

  setAccess(requestId, accessMode, permissions) {
    const s = this._require(requestId);
    s.accessMode = accessMode || 'chat';
    s.permissions = permissions ? { ..._emptyPermissions(), ...permissions } : null;
    _publish('reply.status.access', { requestId, accessMode: s.accessMode, permissions: s.permissions });
    return s;
  }

  // ── Runtime events (counters) ────────────────────────────────────────────

  onAgentStarted(requestId) {
    const s = this._require(requestId);
    s.agents.active += 1;
    s.agents.totalSpawned += 1;
    s.state = 'agent';
    _publish('reply.status.agent.started', { requestId, agents: { ...s.agents }, state: s.state });
    return s;
  }

  onAgentFinished(requestId) {
    const s = this._require(requestId);
    s.agents.active = Math.max(0, s.agents.active - 1);
    if (s.agents.active === 0 && s.activeTools === 0) s.state = 'streaming';
    else if (s.agents.active === 0 && s.activeTools > 0) s.state = 'tool';   // last agent finished, tools still running
    _publish('reply.status.agent.finished', { requestId, agents: { ...s.agents }, state: s.state });
    return s;
  }

  onToolStarted(requestId) {
    const s = this._require(requestId);
    s.activeTools += 1;
    s.state = 'tool';
    _publish('reply.status.tool.started', { requestId, activeTools: s.activeTools, state: s.state });
    return s;
  }

  onToolFinished(requestId) {
    const s = this._require(requestId);
    s.activeTools = Math.max(0, s.activeTools - 1);
    if (s.agents.active === 0 && s.activeTools === 0) s.state = 'streaming';
    else if (s.activeTools === 0 && s.agents.active > 0) s.state = 'agent';  // last tool finished, agents still running
    _publish('reply.status.tool.finished', { requestId, activeTools: s.activeTools, state: s.state });
    return s;
  }

  onBackgroundTaskStarted(requestId) {
    const s = this._require(requestId);
    s.backgroundTasks.active += 1;
    _publish('reply.status.task.started', { requestId, backgroundTasks: { ...s.backgroundTasks } });
    return s;
  }

  onBackgroundTaskFinished(requestId) {
    const s = this._require(requestId);
    s.backgroundTasks.active = Math.max(0, s.backgroundTasks.active - 1);
    _publish('reply.status.task.finished', { requestId, backgroundTasks: { ...s.backgroundTasks } });
    return s;
  }

  // ── Streaming tokens ────────────────────────────────────────────────────

  /**
   * Live token deltas during streaming. Sums are monotonically non-decreasing
   * per requestId. inputDelta/outputDelta/cachedDelta may be negative only if
   * the provider corrects itself; we clamp at zero.
   */
  onStreamTick(requestId, inputDelta = 0, outputDelta = 0, cachedDelta = 0) {
    const s = this._require(requestId);
    s.inputTokens  = Math.max(0, s.inputTokens  + (Number(inputDelta)  || 0));
    s.outputTokens = Math.max(0, s.outputTokens + (Number(outputDelta) || 0));
    s.cachedTokens = Math.max(0, s.cachedTokens + (Number(cachedDelta) || 0));
    s.totalTokens  = s.inputTokens + s.outputTokens;
    if (s.state === 'thinking') s.state = 'streaming';
    s.elapsedMs = this._clock() - s.startedAt;
    const rate = s.elapsedMs > 0 ? (s.outputTokens / (s.elapsedMs / 1000)) : 0;
    _publish('reply.status.tokens', {
      requestId,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cachedTokens: s.cachedTokens,
      totalTokens: s.totalTokens,
      outputTokensPerSecond: +rate.toFixed(2),
      state: s.state
    });
    return s;
  }

  // ── Cost reconciliation ─────────────────────────────────────────────────

  /**
   * Reconcile against provider-truth. Spec §"Cost Confidence":
   *   - actualCostUsd = provider.observedCostUsd ?? pricing.lookup(...)
   *   - costConfidence = 'reconciled' when observed present, else 'estimated'
   */
  reconcileCost(requestId, providerUsage) {
    const s = this._require(requestId);
    const u = providerUsage || {};
    if (Number.isFinite(u.cachedTokens))     s.cachedTokens = u.cachedTokens;
    if (Number.isFinite(u.reasoningTokens))  s.reasoningTokens = u.reasoningTokens;
    if (Number.isFinite(u.inputTokens))      s.inputTokens = u.inputTokens;
    if (Number.isFinite(u.outputTokens))     s.outputTokens = u.outputTokens;
    if (Number.isFinite(u.totalTokens))      s.totalTokens = u.totalTokens;
    else                                    s.totalTokens = s.inputTokens + s.outputTokens;

    const hasObserved = Number.isFinite(u.observedCostUsd);
    let actual;
    if (hasObserved) {
      actual = u.observedCostUsd;
      s.costConfidence = 'reconciled';
    } else if (this._costLookup) {
      actual = this._costLookup({
        provider: s.provider,
        model: s.model,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        cachedTokens: s.cachedTokens
      });
      s.costConfidence = 'estimated';
    } else {
      actual = Number.isFinite(u.estimatedCostUsd) ? u.estimatedCostUsd : 0;
      s.costConfidence = Number.isFinite(u.estimatedCostUsd) ? 'estimated' : 'estimated';
    }
    s.actualCostUsd = hasObserved ? actual : (Number.isFinite(actual) ? actual : null);
    s.estimatedCostUsd = Number.isFinite(u.estimatedCostUsd) ? u.estimatedCostUsd : s.estimatedCostUsd;

    if (!hasObserved && s.actualCostUsd == null && !s.warnings.includes('provider_no_billing_data')) {
      s.warnings.push('provider_no_billing_data');
    }

    // Rolling session cost
    const costToAdd = Number.isFinite(s.actualCostUsd) ? s.actualCostUsd
                     : Number.isFinite(s.estimatedCostUsd) ? s.estimatedCostUsd
                     : 0;
    const prev = this._sessionCost.get(s.conversationId) || 0;
    const next = +(prev + costToAdd).toFixed(6);
    this._sessionCost.set(s.conversationId, next);
    s.sessionCostUsd = next;

    _publish('reply.status.cost', {
      requestId,
      estimatedCostUsd: s.estimatedCostUsd,
      actualCostUsd: s.actualCostUsd,
      costConfidence: s.costConfidence,
      sessionCostUsd: s.sessionCostUsd,
      warnings: [...s.warnings]
    });
    return s;
  }

  // ── Completion ──────────────────────────────────────────────────────────

  /**
   * Freeze the status. After complete(), the requestId's status is read-only
   * via get() — any further lifecycle call is a no-op (we still publish, so
   * late events are visible to SSE subscribers, but the stored object is frozen
   * in the sense that complete() snaps endedAt).
   */
  complete(requestId, ok = true) {
    const s = this._require(requestId);
    s.endedAt = this._clock();
    s.elapsedMs = s.endedAt - s.startedAt;
    s.state = ok ? 'complete' : 'error';
    const receipt = this._snapshot(s);
    _publish(ok ? 'reply.status.complete' : 'reply.status.error', receipt);
    return receipt;
  }

  // ── Read access (for renderers, snapshot endpoints, tests) ──────────────

  get(requestId) {
    const s = this._statuses.get(requestId);
    return s ? this._snapshot(s) : null;
  }

  list() {
    return Array.from(this._statuses.values()).map(s => this._snapshot(s));
  }

  sessionCost(conversationId) {
    return this._sessionCost.get(conversationId) || 0;
  }

  // ── Internals ───────────────────────────────────────────────────────────

  _require(requestId) {
    const s = this._statuses.get(requestId);
    if (!s) throw new Error(`ReplyStatusService: unknown requestId ${requestId}`);
    return s;
  }

  _snapshot(s) {
    // Defensive deep copy so renderers can't mutate the live record.
    return JSON.parse(JSON.stringify(s));
  }
}

// Singleton — one service per process. Renderers and agent-loop share it.
let _instance = null;
function getReplyStatusService(opts) {
  if (!_instance) _instance = new ReplyStatusService(opts || {});
  return _instance;
}

// Reset hook for tests / hot-reload.
function _resetForTests() {
  _instance = null;
}

module.exports = {
  ReplyStatusService,
  getReplyStatusService,
  _resetForTests,
  // Exported for unit tests:
  _band
};
