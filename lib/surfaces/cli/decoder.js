'use strict';
/**
 * lib/surfaces/cli/decoder.js
 * §F2: Transport decoder.
 *
 * Normalises the raw events from runAgent() into one canonical
 * stream-event shape before they reach the reducer.
 *
 * Canonical shape: { type, data, raw }
 *   - type:  'text' | 'tool-call' | 'tool-result' | 'thinking' | 'control'
 *   - data:  type-specific payload
 *   - raw:   original event object (for debug logging)
 */

const REASONING_TYPES = new Set(['reasoning', 'thinking']);

/**
 * Decode one raw runAgent event into canonical form.
 * @param {object} ev  — raw event from runAgent / AsyncGenerator
 * @returns {object[]}  — one or more canonical events
 */
function decodeEvent(ev) {
  if (!ev || typeof ev !== 'object') return [];

  const type = ev.type;
  const raw = ev;

  // reasoning / thinking — always suppressed from TTY output, stored for debug
  if (REASONING_TYPES.has(type)) {
    return [{
      type: 'thinking',
      data: { content: ev.content || ev.reasoning || '', provider: ev.provider || null },
      raw,
    }];
  }

  // token / text
  if (type === 'token' || type === 'text') {
    return [{
      type: 'text',
      data: { content: ev.content || '', provider: ev.provider || null },
      raw,
    }];
  }

  // tool-call
  if (type === 'tool-call') {
    return [{
      type: 'tool-call',
      data: {
        id:       ev.id       || null,
        tool:     ev.tool     || 'unknown',
        args:     ev.args     || {},
        provider: ev.provider || null,
      },
      raw,
    }];
  }

  // tool-result
  if (type === 'tool-result') {
    return [{
      type: 'tool-result',
      data: {
        tool:     ev.tool     || 'unknown',
        id:       ev.id       || null,
        content:  ev.content  || null,
        stdout:   ev.stdout   || null,
        error:    ev.error    || null,
        ok:       ev.ok !== false,
        provider: ev.provider || null,
      },
      raw,
    }];
  }

  // turn marker
  if (type === 'turn') {
    return [{
      type: 'control',
      data: { kind: 'turn', turn: ev.turn || 1, maxTurns: ev.maxTurns || null },
      raw,
    }];
  }

  // done
  if (type === 'done') {
    return [{
      type: 'control',
      data: {
        kind:       'done',
        turns:      ev.turns      || ev.turn || 0,
        tokenCount: ev.tokenCount || ev.tokens || 0,
        toolCount:  ev.toolCount  || 0,
        maxTurnsHit: ev.maxTurnsHit === true,
        completionBlocked: ev.completionBlocked === true,
        ok: ev.ok !== false,
        status: ev.status || null,
        reason: ev.reason || null,
      },
      raw,
    }];
  }

  // error
  if (type === 'error') {
    return [{
      type: 'control',
      data: { kind: 'error', message: ev.error || String(ev) },
      raw,
    }];
  }

  // provider failover / retry-reset — forward as control (for telemetry / debug)
  if (type === 'provider-failover' || type === 'provider-retry-reset' || type === 'provider-served') {
    return [{
      type: 'control',
      data: { kind: type, from: ev.from || null, to: ev.to || null, reason: ev.reason || null },
      raw,
    }];
  }

  // unknown — forward as control with raw payload
  if (type !== undefined) {
    return [{
      type: 'control',
      data: { kind: 'unknown', raw: ev },
      raw,
    }];
  }

  return [];
}

module.exports = { decodeEvent };
