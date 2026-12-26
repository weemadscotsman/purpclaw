'use strict';
// lib/message-action-service.js
//
// PURPCLAW MessageActionService — canonical per-bubble action dispatcher.
// See docs/PURPCLAW_MESSAGE_ACTION_SPEC.md.
//
// Contract:
//   - One dispatcher per process. Renderers (mobile, web, TUI, CLI) call
//     dispatchAction({surface, action, bubbleId, sessionId, args}) and get a
//     uniform MessageActionResult back. No renderer talks to bridge
//     subsystems directly.
//   - Pure actions resolve synchronously and emit message.action.fired.
//   - Stateful actions emit message.action.started / .completed.
//   - Bridge actions (save_memory, send_agent, share, export, view_receipt,
//     feedback_up/down) route to canonical bridge modules via lazy require;
//     a missing bridge returns BRIDGE_UNAVAILABLE — never a throw.
//   - TTS actions (play/pause/resume/stop/seek/speed) are routed to the
//     sibling TtsService instance from lib/tts-service.js. Single-speaker
//     rule: only one bubble can be read at a time; starting another bubble
//     stops the current one first.
//   - Idempotency window: identical {surface, action, bubbleId, tsBucket}
//     within 250ms collapses to one execution.
//   - Audit: every action emits a message.action.* event on the unified bus;
//     observability never breaks the action (swallowed try/catch matching
//     the lib/llm-provider.js / lib/usage-governor.js pattern).
//
// What this file does NOT do yet (deferred per spec):
//   - Voice-mode overlay (PURPCLAW_VOICE_MODE_SPEC).
//   - Reaction emoji / sticker picker.
//   - Inline diff for edit.
//   - Multi-speaker TTS.
//   - Per-bubble mute / archive-list management.
//
// Edit with care: this dispatcher is the canonical action surface. No
// renderer or downstream subsystem should call bridge modules directly.

'use strict';

const crypto = require('crypto');

// Bus import follows the established pattern.
let _bus = null;
try { _bus = require('./event-bus'); } catch (_) { /* bus optional */ }

function _publish(topic, payload) {
  try {
    if (_bus && typeof _bus.publish === 'function') {
      _bus.publish(topic, payload);
    }
  } catch (_) { /* observability never breaks the action */ }
}

function _now() { return Date.now(); }

function _uuid() { return crypto.randomUUID(); }

// ── Action union ────────────────────────────────────────────────────────────

const MessageAction = Object.freeze({
  COPY:              'copy',
  COPY_MARKDOWN:     'copy_markdown',
  PIN:               'pin',
  DELETE:            'delete',

  READ:              'read',
  STOP_READING:      'stop_reading',
  EDIT:              'edit',
  RESEND:            'resend',
  REGENERATE:        'regenerate',
  REPLY:             'reply',
  BRANCH:            'branch',

  SAVE_MEMORY:       'save_memory',
  SEND_AGENT:        'send_agent',
  SHARE:             'share',
  EXPORT:            'export',
  VIEW_RECEIPT:      'view_receipt',
  FEEDBACK_UP:       'feedback_up',
  FEEDBACK_DOWN:     'feedback_down',

  TTS_PLAY:          'tts_play',
  TTS_PAUSE:         'tts_pause',
  TTS_RESUME:        'tts_resume',
  TTS_STOP:          'tts_stop',
  TTS_SEEK:          'tts_seek',
  TTS_SPEED:         'tts_speed',
});

// ── Surface permission matrix ───────────────────────────────────────────────

const SURFACE_PERMISSIONS = Object.freeze({
  mobile: new Set([
    MessageAction.COPY, MessageAction.COPY_MARKDOWN, MessageAction.PIN, MessageAction.DELETE,
    MessageAction.READ, MessageAction.STOP_READING, MessageAction.EDIT, MessageAction.RESEND,
    MessageAction.REGENERATE, MessageAction.REPLY, MessageAction.BRANCH,
    MessageAction.SAVE_MEMORY, MessageAction.SEND_AGENT, MessageAction.SHARE,
    MessageAction.EXPORT, MessageAction.VIEW_RECEIPT,
    MessageAction.FEEDBACK_UP, MessageAction.FEEDBACK_DOWN,
    MessageAction.TTS_PLAY, MessageAction.TTS_PAUSE, MessageAction.TTS_RESUME,
    MessageAction.TTS_STOP, MessageAction.TTS_SEEK, MessageAction.TTS_SPEED,
  ]),
  web: new Set([
    MessageAction.COPY, MessageAction.COPY_MARKDOWN, MessageAction.PIN, MessageAction.DELETE,
    MessageAction.READ, MessageAction.STOP_READING, MessageAction.EDIT, MessageAction.RESEND,
    MessageAction.REGENERATE, MessageAction.REPLY, MessageAction.BRANCH,
    MessageAction.SAVE_MEMORY, MessageAction.SEND_AGENT, MessageAction.SHARE,
    MessageAction.EXPORT, MessageAction.VIEW_RECEIPT,
    MessageAction.FEEDBACK_UP, MessageAction.FEEDBACK_DOWN,
    MessageAction.TTS_PLAY, MessageAction.TTS_PAUSE, MessageAction.TTS_RESUME,
    MessageAction.TTS_STOP, MessageAction.TTS_SEEK, MessageAction.TTS_SPEED,
  ]),
  tui: new Set([
    MessageAction.COPY, MessageAction.COPY_MARKDOWN, MessageAction.PIN, MessageAction.DELETE,
    MessageAction.REGENERATE, MessageAction.BRANCH,
    MessageAction.SAVE_MEMORY, MessageAction.EXPORT, MessageAction.VIEW_RECEIPT,
  ]),
  cli: new Set([
    // CLI exposes ALL actions via slash commands — renderers gate, CLI is universal.
    ...Object.values(MessageAction),
  ]),
});

// ── Error codes ─────────────────────────────────────────────────────────────

const ErrorCode = Object.freeze({
  UNKNOWN_ACTION:     'UNKNOWN_ACTION',
  SURFACE_DISABLED:   'SURFACE_DISABLED',
  BUBBLE_NOT_FOUND:   'BUBBLE_NOT_FOUND',
  SESSION_NOT_FOUND:  'SESSION_NOT_FOUND',
  ACCESS_DENIED:      'ACCESS_DENIED',
  BRIDGE_FAILED:      'BRIDGE_FAILED',
  BRIDGE_UNAVAILABLE: 'BRIDGE_UNAVAILABLE',
  TTS_ENGINE_FAIL:    'TTS_ENGINE_FAIL',
  TTS_NOT_SUPPORTED:  'TTS_NOT_SUPPORTED',
  IDEMPOTENT_REPLAY:  'IDEMPOTENT_REPLAY',
  INVALID_ARGS:       'INVALID_ARGS',
});

// ── Bridge registry (lazy require) ──────────────────────────────────────────
//
// Each bridge handler is async ({bubble, session, args, operator}) →
// {ok: boolean, result?: unknown, error?: {code, message}}. Dispatcher
// wraps the result in MessageActionResult. Bridges are try-required lazily
// so the dispatcher loads even when a subsystem isn't booted.

const BRIDGE_HANDLERS = {
  save_memory: async (req) => {
    let memory;
    try { memory = require('./memory-client'); } catch (_) { return { ok: false, error: { code: ErrorCode.BRIDGE_UNAVAILABLE, message: 'memory-client not loadable' } }; }
    if (!memory || typeof memory.ingest !== 'function') {
      return { ok: false, error: { code: ErrorCode.BRIDGE_UNAVAILABLE, message: 'memory-client.ingest missing' } };
    }
    try {
      const id = await memory.ingest({
        kind: 'bubble',
        content: String(req.bubble.text || ''),
        source: 'message-action-service',
        session: req.sessionId,
        operator: req.operator || 'operator',
      });
      return { ok: true, result: { memoryId: id } };
    } catch (e) {
      return { ok: false, error: { code: ErrorCode.BRIDGE_FAILED, message: String(e && e.message || e) } };
    }
  },

  send_agent: async (req) => {
    // agents.delegate lives behind a CLI-only path in this codebase
    // (lib/commands/agents.js). Surface the same shape without importing
    // the CLI dispatcher — defer to spawn-agent runtime if present.
    let agents;
    try { agents = require('./agents-runtime'); } catch (_) { agents = null; }
    if (!agents || typeof agents.delegate !== 'function') {
      return { ok: false, error: { code: ErrorCode.BRIDGE_UNAVAILABLE, message: 'agents-runtime.delegate missing (CLI path: lib/commands/agents.js)' } };
    }
    try {
      const result = await agents.delegate(req.bubble.context || req.bubble.text || '', {
        sessionId: req.sessionId, operator: req.operator, source: 'message-action-service',
      });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: { code: ErrorCode.BRIDGE_FAILED, message: String(e && e.message || e) } };
    }
  },

  share: async (req) => {
    // Share is a no-op bridge on the server side — the surface (mobile
    // native sheet, web Web Share API) handles the actual user-facing
    // dialog. Return a structured payload the renderer hands to its
    // platform share API.
    return {
      ok: true,
      result: {
        platform: req.surface === 'mobile' ? 'native' : 'web',
        url: req.bubble.url || null,
        text: String(req.bubble.text || '').slice(0, 4096),
        title: req.bubble.title || 'PURPCLAW share',
      },
    };
  },

  export: async (req) => {
    let exporter;
    try { exporter = require('./export-runtime'); } catch (_) { exporter = null; }
    if (!exporter || typeof exporter.writeConversation !== 'function') {
      return { ok: false, error: { code: ErrorCode.BRIDGE_UNAVAILABLE, message: 'export-runtime.writeConversation missing' } };
    }
    try {
      const path = await exporter.writeConversation(req.sessionId, { format: req.args && req.args.format || 'json' });
      return { ok: true, result: { path } };
    } catch (e) {
      return { ok: false, error: { code: ErrorCode.BRIDGE_FAILED, message: String(e && e.message || e) } };
    }
  },

  view_receipt: async (req) => {
    let svc;
    try { svc = require('./reply-status-service'); } catch (_) { svc = null; }
    if (!svc || typeof svc.getReplyStatusService !== 'function') {
      return { ok: false, error: { code: ErrorCode.BRIDGE_UNAVAILABLE, message: 'reply-status-service missing' } };
    }
    try {
      const status = svc.getReplyStatusService().get(req.bubble.requestId);
      if (!status) return { ok: false, error: { code: ErrorCode.BRIDGE_FAILED, message: 'no receipt for bubble.requestId' } };
      return { ok: true, result: { receipt: status } };
    } catch (e) {
      return { ok: false, error: { code: ErrorCode.BRIDGE_FAILED, message: String(e && e.message || e) } };
    }
  },

  feedback_up: async (req) => {
    return _feedback(req, +1);
  },

  feedback_down: async (req) => {
    return _feedback(req, -1);
  },
};

async function _feedback(req, vote) {
  let fb;
  try { fb = require('./feedback-runtime'); } catch (_) { fb = null; }
  if (!fb || typeof fb.vote !== 'function') {
    return { ok: false, error: { code: ErrorCode.BRIDGE_UNAVAILABLE, message: 'feedback-runtime.vote missing' } };
  }
  try {
    const result = await fb.vote({ turnId: req.bubble.turnId, vote, sessionId: req.sessionId, operator: req.operator });
    return { ok: true, result };
  } catch (e) {
    return { ok: false, error: { code: ErrorCode.BRIDGE_FAILED, message: String(e && e.message || e) } };
  }
}

// ── Dispatcher ──────────────────────────────────────────────────────────────

class MessageActionService {
  constructor(opts = {}) {
    this._idempotency = new Map();   // key → expiresAt
    this._idempotencyWindowMs = opts.idempotencyWindowMs || 250;
    this._clock = opts.clock || _now;
    this._bubbleResolver = opts.bubbleResolver || null;  // (bubbleId, sessionId) → bubble | null
    this._accessResolver = opts.accessResolver || null;  // (surface, action, bubbleId) → {allow:bool}
    this._pinStore = opts.pinStore || new Map();        // sessionId+bubbleId → bool
    this._deleteStore = opts.deleteStore || new Map();  // sessionId+bubbleId → bool (soft delete)
    this._tts = null;                                   // lazy
  }

  _ttsService() {
    if (!this._tts) {
      try { this._tts = require('./tts-service').getTtsService(); }
      catch (_) { this._tts = null; }
    }
    return this._tts;
  }

  _idempotencyKey(req) {
    const tsBucket = Math.floor(this._clock() / this._idempotencyWindowMs);
    return `${req.surface}|${req.action}|${req.bubbleId}|${tsBucket}`;
  }

  _checkIdempotency(req) {
    const key = this._idempotencyKey(req);
    const expires = this._idempotency.get(key);
    const now = this._clock();
    if (expires && expires > now) {
      return { replay: true, key };
    }
    this._idempotency.set(key, now + this._idempotencyWindowMs);
    // Sweep expired (cheap; window is small).
    if (this._idempotency.size > 1024) {
      for (const [k, exp] of this._idempotency) {
        if (exp <= now) this._idempotency.delete(k);
      }
    }
    return { replay: false, key };
  }

  async dispatchAction(req) {
    const startedAt = this._clock();
    const traceId = _uuid();

    // ── 1. Validate ────────────────────────────────────────────────────────
    if (!req || typeof req !== 'object') {
      return _err(req, MessageAction.UNKNOWN_ACTION, ErrorCode.INVALID_ARGS, 'request must be an object', traceId, startedAt);
    }
    const { surface, action, bubbleId, sessionId } = req;
    if (!surface || !SURFACE_PERMISSIONS[surface]) {
      return _err(req, action, ErrorCode.SURFACE_DISABLED, `surface "${surface}" not registered`, traceId, startedAt);
    }
    if (!Object.values(MessageAction).includes(action)) {
      return _err(req, action, ErrorCode.UNKNOWN_ACTION, `action "${action}" not in union`, traceId, startedAt);
    }
    if (!bubbleId || typeof bubbleId !== 'string') {
      return _err(req, action, ErrorCode.BUBBLE_NOT_FOUND, 'bubbleId required', traceId, startedAt);
    }
    if (!sessionId || typeof sessionId !== 'string') {
      return _err(req, action, ErrorCode.SESSION_NOT_FOUND, 'sessionId required', traceId, startedAt);
    }
    if (!SURFACE_PERMISSIONS[surface].has(action)) {
      return _err(req, action, ErrorCode.SURFACE_DISABLED, `action "${action}" not available on surface "${surface}"`, traceId, startedAt);
    }

    _publish('message.action.requested', { traceId, surface, action, bubbleId, sessionId, operator: req.operator || null, ts: startedAt });

    // ── 2. Idempotency ────────────────────────────────────────────────────
    const { replay, key } = this._checkIdempotency(req);
    if (replay) {
      const result = _err(req, action, ErrorCode.IDEMPOTENT_REPLAY, `idempotent replay within ${this._idempotencyWindowMs}ms`, traceId, startedAt);
      _publish('message.action.fired', { ...result, idempotencyKey: key });
      return result;
    }

    // ── 3. Access gate ────────────────────────────────────────────────────
    if (this._accessResolver) {
      try {
        const verdict = await this._accessResolver({ surface, action, bubbleId, sessionId });
        if (verdict && verdict.allow === false) {
          const result = _err(req, action, ErrorCode.ACCESS_DENIED, verdict.reason || 'access denied', traceId, startedAt);
          _publish('message.action.fired', { ...result, idempotencyKey: key });
          return result;
        }
      } catch (_) { /* resolver down → fail open; observability, not authz */ }
    }

    // ── 4. Bubble resolution ──────────────────────────────────────────────
    let bubble = null;
    if (this._bubbleResolver) {
      try { bubble = await this._bubbleResolver(bubbleId, sessionId); } catch (_) { bubble = null; }
    }
    // Default bubble shape for actions that don't strictly need a resolved
    // bubble (copy/pin/delete/tts_*). The renderer can supply the full
    // bubble via args.bubble if needed.
    if (!bubble) bubble = { id: bubbleId, text: (req.args && req.args.text) || '', turnId: (req.args && req.args.turnId) || null, requestId: (req.args && req.args.requestId) || null };

    // Soft-deleted bubbles reject all actions.
    if (this._deleteStore.get(`${sessionId}::${bubbleId}`)) {
      const result = _err(req, action, ErrorCode.BUBBLE_NOT_FOUND, 'bubble is soft-deleted', traceId, startedAt);
      _publish('message.action.fired', { ...result, idempotencyKey: key });
      return result;
    }

    // ── 5. Stateful preamble ──────────────────────────────────────────────
    if (_isStateful(action)) {
      _publish('message.action.started', { traceId, surface, action, bubbleId, sessionId, ts: startedAt });
    }

    // ── 6. Execute ────────────────────────────────────────────────────────
    let result;
    try {
      result = await this._execute(action, { ...req, bubble }, traceId, startedAt);
    } catch (e) {
      result = _err(req, action, ErrorCode.BRIDGE_FAILED, String(e && e.message || e), traceId, startedAt);
    }

    // ── 7. Stateful epilogue + terminal event ────────────────────────────
    if (_isStateful(action)) {
      _publish('message.action.completed', { traceId, surface, action, bubbleId, sessionId, ok: result.ok, ts: this._clock() });
    }
    _publish('message.action.fired', { ...result, idempotencyKey: key });

    return result;
  }

  async _execute(action, req, traceId, startedAt) {
    switch (action) {
      // ── Pure ────────────────────────────────────────────────────────────
      case MessageAction.COPY:
        // Pure metadata — actual clipboard write happens on the surface.
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { text: String(req.bubble.text || '') }, traceId, startedAt, endedAt: this._clock() };

      case MessageAction.COPY_MARKDOWN:
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { markdown: '```md\n' + String(req.bubble.text || '') + '\n```' }, traceId, startedAt, endedAt: this._clock() };

      case MessageAction.PIN: {
        const k = `${req.sessionId}::${req.bubbleId}`;
        const next = !this._pinStore.get(k);
        this._pinStore.set(k, next);
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { pinned: next }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.DELETE: {
        const k = `${req.sessionId}::${req.bubbleId}`;
        this._deleteStore.set(k, true);
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { softDeleted: true }, traceId, startedAt, endedAt: this._clock() };
      }

      // ── Stateful ────────────────────────────────────────────────────────
      case MessageAction.EDIT:
        // Edit is a renderer-side interaction (bubble → composer). The
        // dispatcher echoes a hint payload the renderer uses to open the
        // composer pre-filled with the bubble text.
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'open-composer', text: String(req.bubble.text || '') }, traceId, startedAt, endedAt: this._clock() };

      case MessageAction.RESEND:
        // Resend is also renderer-driven; the renderer fires a fresh
        // turn with retryOf linkage (see cockpit.html retry button).
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'fire-resend', text: String(req.bubble.text || '') }, traceId, startedAt, endedAt: this._clock() };

      case MessageAction.REGENERATE: {
        // Regenerate mints a new bubbleId the renderer appends as a
        // sibling of the original. The actual re-fire happens on the
        // surface — the dispatcher's job is the bookkeeping.
        const newBubbleId = `${req.bubbleId}--regen-${_uuid().slice(0, 8)}`;
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'fire-regenerate', newBubbleId }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.REPLY: {
        const newBubbleId = `${req.bubbleId}--reply-${_uuid().slice(0, 8)}`;
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'open-thread', newBubbleId }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.BRANCH: {
        const newSessionId = `${req.sessionId}--branch-${_uuid().slice(0, 8)}`;
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'open-session', newSessionId, title: (req.args && req.args.title) || null }, traceId, startedAt, endedAt: this._clock() };
      }

      // ── Read aloud — TTS sub-service routing ────────────────────────────
      case MessageAction.READ:
      case MessageAction.TTS_PLAY: {
        const tts = this._ttsService();
        if (!tts) return _err(req, action, ErrorCode.TTS_NOT_SUPPORTED, 'tts-service not loadable', traceId, startedAt);
        const prev = tts.state();
        if (prev.bubbleId && prev.bubbleId !== req.bubbleId && prev.state === 'PLAYING') {
          tts.stop();  // single-speaker rule: kill the previous bubble
        }
        try {
          const next = tts.play(req.bubbleId, { text: String(req.bubble.text || ''), voice: (req.args && req.args.voice) || null, rate: (req.args && req.args.rate) || 1.0 });
          return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'tts-playing', tts: next }, stateChanged: { from: prev.state, to: next.state }, traceId, startedAt, endedAt: this._clock() };
        } catch (e) {
          return _err(req, action, ErrorCode.TTS_ENGINE_FAIL, String(e && e.message || e), traceId, startedAt);
        }
      }

      case MessageAction.STOP_READING:
      case MessageAction.TTS_STOP: {
        const tts = this._ttsService();
        if (!tts) return _err(req, action, ErrorCode.TTS_NOT_SUPPORTED, 'tts-service not loadable', traceId, startedAt);
        const prev = tts.state();
        const next = tts.stop();
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'tts-stopped', tts: next }, stateChanged: { from: prev.state, to: next.state }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.TTS_PAUSE: {
        const tts = this._ttsService();
        if (!tts) return _err(req, action, ErrorCode.TTS_NOT_SUPPORTED, 'tts-service not loadable', traceId, startedAt);
        const prev = tts.state();
        const next = tts.pause();
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'tts-paused', tts: next }, stateChanged: { from: prev.state, to: next.state }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.TTS_RESUME: {
        const tts = this._ttsService();
        if (!tts) return _err(req, action, ErrorCode.TTS_NOT_SUPPORTED, 'tts-service not loadable', traceId, startedAt);
        const prev = tts.state();
        const next = tts.resume();
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'tts-resumed', tts: next }, stateChanged: { from: prev.state, to: next.state }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.TTS_SEEK: {
        const tts = this._ttsService();
        if (!tts) return _err(req, action, ErrorCode.TTS_NOT_SUPPORTED, 'tts-service not loadable', traceId, startedAt);
        const positionMs = req.args && Number(req.args.positionMs);
        if (!Number.isFinite(positionMs) || positionMs < 0) return _err(req, action, ErrorCode.INVALID_ARGS, 'positionMs must be a non-negative finite number', traceId, startedAt);
        const prev = tts.state();
        const next = tts.seek(positionMs);
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'tts-seeked', tts: next }, stateChanged: { from: prev.state, to: next.state, positionMs }, traceId, startedAt, endedAt: this._clock() };
      }

      case MessageAction.TTS_SPEED: {
        const tts = this._ttsService();
        if (!tts) return _err(req, action, ErrorCode.TTS_NOT_SUPPORTED, 'tts-service not loadable', traceId, startedAt);
        const rate = req.args && Number(req.args.rate);
        if (!Number.isFinite(rate) || rate < 0.5 || rate > 2.0) return _err(req, action, ErrorCode.INVALID_ARGS, 'rate must be in [0.5, 2.0]', traceId, startedAt);
        const prev = tts.state();
        const next = tts.speed(rate);
        return { ok: true, action, bubbleId: req.bubbleId, sessionId: req.sessionId, result: { hint: 'tts-speed', tts: next }, stateChanged: { from: prev.state, to: next.state, rate }, traceId, startedAt, endedAt: this._clock() };
      }

      // ── Bridges ─────────────────────────────────────────────────────────
      case MessageAction.SAVE_MEMORY:    return await BRIDGE_HANDLERS.save_memory(req);
      case MessageAction.SEND_AGENT:     return await BRIDGE_HANDLERS.send_agent(req);
      case MessageAction.SHARE:          return await BRIDGE_HANDLERS.share(req);
      case MessageAction.EXPORT:         return await BRIDGE_HANDLERS.export(req);
      case MessageAction.VIEW_RECEIPT:   return await BRIDGE_HANDLERS.view_receipt(req);
      case MessageAction.FEEDBACK_UP:    return await BRIDGE_HANDLERS.feedback_up(req);
      case MessageAction.FEEDBACK_DOWN:  return await BRIDGE_HANDLERS.feedback_down(req);

      default:
        return _err(req, action, ErrorCode.UNKNOWN_ACTION, `no handler for "${action}"`, traceId, startedAt);
    }
  }

  // ── Read access (for tests + renderers) ──────────────────────────────────
  isPinned(sessionId, bubbleId)    { return !!this._pinStore.get(`${sessionId}::${bubbleId}`); }
  isDeleted(sessionId, bubbleId)   { return !!this._deleteStore.get(`${sessionId}::${bubbleId}`); }
  listPinned(sessionId) {
    const out = [];
    for (const [k, v] of this._pinStore) if (v && k.startsWith(sessionId + '::')) out.push(k.slice(sessionId.length + 2));
    return out;
  }
  listDeleted(sessionId) {
    const out = [];
    for (const [k, v] of this._deleteStore) if (v && k.startsWith(sessionId + '::')) out.push(k.slice(sessionId.length + 2));
    return out;
  }
}

function _err(req, action, code, message, traceId, startedAt) {
  return {
    ok: false,
    action,
    bubbleId: req && req.bubbleId,
    sessionId: req && req.sessionId,
    error: { code, message },
    traceId,
    startedAt,
    endedAt: Date.now(),
  };
}

const STATEFUL = new Set([
  MessageAction.EDIT, MessageAction.RESEND, MessageAction.REGENERATE,
  MessageAction.REPLY, MessageAction.BRANCH,
  MessageAction.SAVE_MEMORY, MessageAction.SEND_AGENT,
  MessageAction.SHARE, MessageAction.EXPORT, MessageAction.VIEW_RECEIPT,
  MessageAction.FEEDBACK_UP, MessageAction.FEEDBACK_DOWN,
]);
function _isStateful(action) { return STATEFUL.has(action); }

// ── Singleton ───────────────────────────────────────────────────────────────

let _instance = null;
function getMessageActionService(opts) {
  if (!_instance) _instance = new MessageActionService(opts || {});
  return _instance;
}
function _resetForTests() {
  _instance = null;
}

module.exports = {
  MessageActionService,
  getMessageActionService,
  _resetForTests,
  MessageAction,
  ErrorCode,
  SURFACE_PERMISSIONS,
};
