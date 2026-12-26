'use strict';
// lib/tts-service.js
//
// PURPCLAW TtsService — single-speaker TTS state machine.
// See docs/PURPCLAW_MESSAGE_ACTION_SPEC.md §"TTS Sub-Service".
//
// Contract:
//   - One TtsService per process. MessageActionService routes READ /
//     STOP_READING / tts_* actions here.
//   - Single-speaker rule: only one bubbleId can be read at a time.
//     Starting a new bubble while another is PLAYING stops the previous
//     one first; the dispatcher enforces this — the TtsService itself
//     also enforces on play(bubbleId) for safety.
//   - States: IDLE | LOADING | PLAYING | PAUSED | STOPPED | ERROR.
//     load() is synchronous in the in-process engine; if a real TTS
//     engine is wired, it goes through LOADING before PLAYING.
//   - Provider-agnostic. This file ships an in-process fallback that
//     yields positionMs ticks at a configurable rate per character
//     (default ~16 chars/sec ≈ reading speed). Real engines plug in
//     by replacing the _engine module.
//   - Observability never breaks playback: every bus call is wrapped
//     in a swallowed try/catch matching lib/llm-provider.js /
//     lib/usage-governor.js / lib/reply-status-service.js.
//
// Edit with care: this is the canonical TTS state machine. No renderer
// or downstream subsystem should manage TTS state outside this file.

'use strict';

const crypto = require('crypto');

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

const STATES = Object.freeze({
  IDLE:    'IDLE',
  LOADING: 'LOADING',
  PLAYING: 'PLAYING',
  PAUSED:  'PAUSED',
  STOPPED: 'STOPPED',
  ERROR:   'ERROR',
});

class TtsService {
  constructor(opts = {}) {
    this._clock = opts.clock || _now;
    this._charsPerSecond = Number.isFinite(opts.charsPerSecond) ? opts.charsPerSecond : 16;
    this._minRate = 0.5;
    this._maxRate = 2.0;
    this._state = STATES.IDLE;
    this._bubbleId = null;
    this._text = '';
    this._positionMs = 0;
    this._durationMs = 0;
    this._rate = 1.0;
    this._lastTickAt = 0;
    this._engine = opts.engine || null;   // optional real engine; not required
    this._error = null;
  }

  state() {
    return {
      state: this._state,
      bubbleId: this._bubbleId,
      positionMs: this._positionMs,
      durationMs: this._durationMs,
      rate: this._rate,
      error: this._error ? String(this._error.message || this._error) : null,
    };
  }

  _setState(next, opts = {}) {
    const prev = this._state;
    if (prev === next) return this.state();
    this._state = next;
    _publish('tts.state.changed', {
      from: prev,
      to: next,
      bubbleId: this._bubbleId,
      positionMs: this._positionMs,
      durationMs: this._durationMs,
      rate: this._rate,
      ...opts,
    });
    return this.state();
  }

  _computeDurationMs(text) {
    // Estimate: chars / (charsPerSecond * rate) → ms.
    const chars = String(text || '').length;
    const cps = Math.max(1, this._charsPerSecond * this._rate);
    return Math.max(0, Math.round((chars / cps) * 1000));
  }

  play(bubbleId, opts = {}) {
    if (!bubbleId || typeof bubbleId !== 'string') {
      this._error = new Error('bubbleId required');
      return this._setState(STATES.ERROR, { reason: 'invalid-bubbleId' });
    }
    // Single-speaker rule: same id while already playing → resume.
    if (this._state === STATES.PLAYING && this._bubbleId === bubbleId) {
      return this.state();
    }
    // Different bubble while playing → stop first (defense in depth).
    if ((this._state === STATES.PLAYING || this._state === STATES.PAUSED) && this._bubbleId !== bubbleId) {
      this.stop();
    }
    this._bubbleId = bubbleId;
    this._text = String(opts.text || '');
    this._positionMs = this._state === STATES.PAUSED && this._bubbleId === bubbleId ? this._positionMs : 0;
    this._durationMs = this._computeDurationMs(this._text);
    this._rate = Number.isFinite(opts.rate) ? this._clampRate(opts.rate) : 1.0;
    this._error = null;
    this._lastTickAt = this._clock();

    this._setState(STATES.LOADING);
    this._setState(STATES.PLAYING);

    if (this._engine && typeof this._engine.speak === 'function') {
      try {
        this._engine.speak({ text: this._text, voice: opts.voice || null, rate: this._rate, bubbleId });
      } catch (e) {
        this._error = e;
        return this._setState(STATES.ERROR, { reason: 'engine-threw' });
      }
    }

    return this.state();
  }

  pause() {
    if (this._state === STATES.PLAYING) {
      return this._setState(STATES.PAUSED);
    }
    return this.state();
  }

  resume() {
    if (this._state === STATES.PAUSED) {
      this._lastTickAt = this._clock();
      return this._setState(STATES.PLAYING);
    }
    return this.state();
  }

  stop() {
    if (this._state === STATES.IDLE) return this.state();
    const wasActive = this._state !== STATES.STOPPED;
    this._positionMs = 0;
    this._lastTickAt = 0;
    if (wasActive) {
      this._setState(STATES.STOPPED);
      // Drop the bubbleId after STOPPED is observed so a subsequent play
      // of a different bubble doesn't see a stale id.
      this._bubbleId = null;
      this._text = '';
      this._durationMs = 0;
      this._setState(STATES.IDLE);
    } else {
      this._setState(STATES.IDLE);
    }
    if (this._engine && typeof this._engine.cancel === 'function') {
      try { this._engine.cancel(); } catch (_) { /* engine down → state already moved */ }
    }
    return this.state();
  }

  seek(positionMs) {
    if (!Number.isFinite(positionMs) || positionMs < 0) {
      this._error = new Error('positionMs must be a non-negative finite number');
      return this._setState(STATES.ERROR, { reason: 'invalid-position' });
    }
    if (this._state !== STATES.PLAYING && this._state !== STATES.PAUSED) {
      return this.state();
    }
    this._positionMs = Math.min(positionMs, this._durationMs);
    this._lastTickAt = this._clock();
    _publish('tts.position', { bubbleId: this._bubbleId, positionMs: this._positionMs, durationMs: this._durationMs });
    return this.state();
  }

  speed(rate) {
    if (!Number.isFinite(rate)) {
      this._error = new Error('rate must be a finite number');
      return this._setState(STATES.ERROR, { reason: 'invalid-rate' });
    }
    const clamped = this._clampRate(rate);
    const prevDuration = this._durationMs;
    this._rate = clamped;
    this._durationMs = this._computeDurationMs(this._text);
    _publish('tts.state.changed', {
      from: this._state, to: this._state,
      bubbleId: this._bubbleId, positionMs: this._positionMs,
      durationMs: this._durationMs, rate: this._rate,
      prevDurationMs: prevDuration,
    });
    if (this._engine && typeof this._engine.setRate === 'function') {
      try { this._engine.setRate(clamped); } catch (_) { /* engine down → state already mutated */ }
    }
    return this.state();
  }

  _clampRate(rate) {
    return Math.min(this._maxRate, Math.max(this._minRate, rate));
  }

  // ── Test / renderer hook: advance playback by elapsed ms. ───────────────
  // Real engines drive position internally; the in-process fallback uses
  // this from a renderer's requestAnimationFrame loop to emit tts.position
  // events. Idempotent: just reads clock.
  tick() {
    if (this._state !== STATES.PLAYING) return this.state();
    const now = this._clock();
    const elapsed = now - this._lastTickAt;
    if (elapsed <= 0) return this.state();
    this._positionMs = Math.min(this._durationMs, this._positionMs + elapsed);
    this._lastTickAt = now;
    _publish('tts.position', { bubbleId: this._bubbleId, positionMs: this._positionMs, durationMs: this._durationMs });
    if (this._durationMs > 0 && this._positionMs >= this._durationMs) {
      this._setState(STATES.STOPPED);
      this._bubbleId = null;
      this._text = '';
      this._durationMs = 0;
      this._setState(STATES.IDLE);
    }
    return this.state();
  }
}

let _instance = null;
function getTtsService(opts) {
  if (!_instance) _instance = new TtsService(opts || {});
  return _instance;
}
function _resetForTests() {
  _instance = null;
}

module.exports = {
  TtsService,
  getTtsService,
  _resetForTests,
  STATES,
};
