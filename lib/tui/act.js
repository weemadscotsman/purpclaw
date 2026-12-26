'use strict';
/**
 * lib/tui/act.js — TUI side of the per-bubble action rail.
 *
 * Picker model: `:act <bubbleId>` accumulates into the command buffer; on
 * Enter, the buffer is parsed. If it starts with `:act`, the picker (or
 * selected action) is dispatched through `lib/action-rail.js` and the
 * result is pushed into the activity stream.
 *
 * The TUI's `handleKey(enter)` branch historically just echoes the buffer
 * without dispatch — this module plugs in cleanly without touching the
 * rest of the input model.
 *
 * Per docs/PURPCLAW_ACTION_RAIL_RENDERERS_SPEC.md §"TUI — lib/tui/".
 */

const AR = require('../action-rail');

// Last-shown picker cache so we know what `[n]` refers to after Enter.
let _lastPicker = null;   // { sessionId, bubbleId, rows }

// Re-export so a renderer can format the picker without re-importing AR.
function menuText(opts) { return AR.menuText('tui', opts || {}); }

function _formatHint(result) {
  if (!result || typeof result !== 'object') return 'done';
  if (result.path && typeof result.path === 'object' && typeof result.path.path === 'string') {
    const p = result.path;
    return `exported to ${p.path} (${p.bytes || '?'} bytes, ${p.format || 'md'})`;
  }
  if (typeof result.path === 'string') return `exported to ${result.path}`;
  if (result.hint === 'fire-regenerate') {
    return `regenerating ${result.bubbleId || ''} → ${result.newBubbleId || ''}`;
  }
  if (result.hint === 'tts-playing')  return `reading aloud (${result.bubbleId || ''})`;
  if (result.hint === 'tts-stopped')  return `stopped`;
  if (result.hint === 'pin-toggle')   return `pin: ${result.pinned ? 'on' : 'off'}`;
  if (result.hint === 'branched')     return `branched to ${result.newSessionId || ''}`;
  return JSON.stringify(result).slice(0, 200);
}

function _formatError(err) {
  if (!err || typeof err !== 'object') return 'unknown error';
  return `denied: ${err.reason || err.code || 'unknown'}`;
}

/**
 * Parse a TUI command-line string and dispatch if it's an :act command.
 * Returns null when the buffer is NOT an :act command (caller falls through
 * to whatever the existing Enter-branch does — usually echo + clear).
 *
 * @param {string} buffer raw command-line text
 * @param {object} ctx { sessionId, bubbleRole?, ttsState? }
 * @returns {Promise<object>|null} {kind:'picker'|'fired'|'unknown', text}
 */
async function tryDispatch(buffer, ctx) {
  const text = String(buffer || '').trim();
  if (!text) return null;
  // The TUI spec says `:act <bubbleId>`. Allow slash too (chat REPL parity).
  if (!text.startsWith(':act') && !text.startsWith('/act')) return null;
  const parts = text.split(/\s+/);
  const bubbleId = parts[1];
  const sessionId = (ctx && ctx.sessionId) || 'tui-default';
  const bubbleRole = (ctx && ctx.bubbleRole) || 'assistant';
  const ttsState = (ctx && ctx.ttsState) || 'IDLE';
  if (!bubbleId) {
    return { kind: 'unknown', text: 'usage: :act <bubbleId> [<n>|<action>]' };
  }
  // PICKER (only bubbleId)
  if (parts.length === 2) {
    _lastPicker = { sessionId, bubbleId, rows: AR.list('tui', { bubbleRole, ttsState }) };
    return { kind: 'picker', text: `:${bubbleId} — actions:\n${AR.menuText('tui', { bubbleRole, ttsState })}\n> ` };
  }
  // RESOLVE token (index or name)
  const token = parts[2];
  const rows = (_lastPicker && _lastPicker.bubbleId === bubbleId) ? _lastPicker.rows : AR.list('tui', { bubbleRole, ttsState });
  let action = null;
  const n = parseInt(token, 10);
  if (Number.isInteger(n) && n >= 1 && n <= rows.length) {
    action = rows[n - 1].action;
  } else {
    const lc = token.toLowerCase();
    const found = rows.find(r => r.action === lc);
    if (found) action = found.action;
  }
  if (!action) {
    return { kind: 'unknown', text: `unknown action "${token}"\n${AR.menuText('tui', { bubbleRole, ttsState })}` };
  }
  const row = rows.find(r => r.action === action);
  if (row && row.gated) {
    return { kind: 'fired', text: `gated: ${action} — ${row.gateReason}` };
  }
  if (!AR.isAllowed('tui', action)) {
    return { kind: 'fired', text: `"${action}" not available on TUI` };
  }
  // DISPATCH through canonical renderer
  try {
    const result = await AR.dispatch('tui', {
      action,
      bubbleId,
      sessionId,
      bubble: { id: bubbleId, role: bubbleRole },
    });
    if (result && result.ok) {
      return { kind: 'fired', text: `${action} → ${_formatHint(result.result)}` };
    }
    return { kind: 'fired', text: `${action} failed — ${_formatError(result && result.error)}` };
  } catch (e) {
    return { kind: 'fired', text: `${action} threw — ${e && e.message ? e.message : String(e)}` };
  }
}

module.exports = {
  menuText,
  tryDispatch,
  // exposed for tests
  _formatHint,
  _lastPicker: () => _lastPicker,
};
