'use strict';
/**
 * lib/commands/act.js — `/act` slash command for per-bubble action rail.
 *
 * Mounted into the SLASH_COMMANDS table in lib/commands/ask.js so it works
 * across CLI + TUI + the /api/chat HTTP path (which all share ask.js).
 *
 * Usage (CLI / chat REPL):
 *   /act <bubbleId>             → show numbered action picker for bubble
 *   /act <bubbleId> <n>         → fire the Nth action (1-based)
 *   /act <bubbleId> <action>    → fire action by name (e.g. /act b1 copy)
 *
 * Contract (per docs/PURPCLAW_ACTION_RAIL_RENDERERS_SPEC.md):
 *   - Reads AR.list('cli') for the picker (CLIs surface permission set).
 *   - Routes through AR.dispatch('cli', {...}) — never bridge modules directly.
 *   - Honours result.hint (fire-regenerate, tts-playing, open-thread).
 *   - Honours result.path (export.md → "exported to <path>").
 *   - Honours error.code (ACCESS_DENIED, BUBBLE_NOT_FOUND, SURFACE_DISABLED).
 */

const AR = require('../action-rail');
const { getMessageActionService } = require('../message-action-service');

// Per-hint pretty-printers (single source of truth across CLI + TUI).
function _formatHint(result) {
  if (!result || typeof result !== 'object') return '';
  // EXPORT nests its bridge return inside result.path as an object
  // {ok,path,format,bytes} — dispatcher wraps bridge calls this way.
  if (result.path && typeof result.path === 'object' && typeof result.path.path === 'string') {
    const p = result.path;
    return `exported to ${p.path} (${p.bytes || '?'} bytes, ${p.format || 'md'})`;
  }
  // Direct string path (other actions may return this shape).
  if (typeof result.path === 'string') return `exported to ${result.path}`;
  const hint = result.hint;
  if (hint === 'fire-regenerate') {
    return `regenerating bubble ${result.bubbleId || ''} → ${result.newBubbleId || ''}`;
  }
  if (hint === 'tts-playing') {
    return `reading aloud (${result.bubbleId || ''})`;
  }
  if (hint === 'tts-paused')   return `paused (${result.bubbleId || ''})`;
  if (hint === 'tts-resumed')  return `resumed (${result.bubbleId || ''})`;
  if (hint === 'tts-stopped')  return `stopped (${result.bubbleId || ''})`;
  if (hint === 'open-thread')  return `opened thread ${result.threadId || ''}`;
  if (hint === 'pin-toggle')   return `pin: ${result.pinned ? 'on' : 'off'} (${result.bubbleId || ''})`;
  if (hint === 'branched')     return `branched to ${result.newSessionId || ''}`;
  return JSON.stringify(result);
}

function _formatError(err) {
  if (!err || typeof err !== 'object') return 'unknown error';
  return `denied: ${err.reason || err.code || 'unknown'} [${err.code || 'ERR'}]`;
}

/**
 * /act handler — async because dispatchAction is a Promise.
 * @param {string} args "<bubbleId> [<n>|<action>]"
 * @param {object} ctx  { sessionId, renderMode, ... }
 * @returns {Promise<string>}
 */
async function run(args, ctx) {
  const trimmed = String(args || '').trim();
  if (!trimmed) {
    return '\x1b[33musage: /act <bubbleId> [<n>|<action>]\x1b[0m\n'
      + '  examples:\n'
      + '    /act b1            → show picker\n'
      + '    /act b1 3          → fire the 3rd action (Copy as Markdown)\n'
      + '    /act b1 copy       → fire action by name\n'
      + '    /act b1 regenerate → fire action by name';
  }
  const parts = trimmed.split(/\s+/);
  const bubbleId = parts[0];
  const sessionId = (ctx && ctx.sessionId) || 'cli-default';
  const bubbleRole = (ctx && ctx.bubbleRole) || 'assistant';
  const ttsState = (ctx && ctx.ttsState) || 'IDLE';
  if (!bubbleId) return '\x1b[33m/act: bubbleId required\x1b[0m';

  // PICKER (no third token)
  if (parts.length === 1) {
    const picker = AR.menuText('cli', { bubbleRole, ttsState });
    return `:${bubbleId} — actions:\n${picker}\n> `;
  }

  // RESOLVE — could be numeric index (1..N) OR action name.
  const token = parts[1];
  const rows = AR.list('cli', { bubbleRole, ttsState });
  let action = null;
  const n = parseInt(token, 10);
  if (Number.isInteger(n) && n >= 1 && n <= rows.length) {
    action = rows[n - 1].action;
  } else {
    // Try as literal action key (case-insensitive).
    const lc = token.toLowerCase();
    const found = rows.find(r => r.action === lc);
    if (found) action = found.action;
  }
  if (!action) {
    return `\x1b[31m/act: unknown action "${token}"\x1b[0m\n`
      + `\n${AR.menuText('cli', { bubbleRole, ttsState })}\n> `;
  }
  const row = rows.find(r => r.action === action);
  if (row && row.gated) {
    return `\x1b[33m/act: "${action}" gated — ${row.gateReason}\x1b[0m`;
  }
  if (!AR.isAllowed('cli', action)) {
    return `\x1b[31m/act: action "${action}" not available on surface "cli"\x1b[0m`;
  }

  // DISPATCH through canonical renderer (which goes through dispatcher).
  try {
    const result = await AR.dispatch('cli', {
      action,
      bubbleId,
      sessionId,
      bubble: ctx && ctx.bubble ? ctx.bubble : { id: bubbleId, role: bubbleRole },
      operator: ctx && ctx.operator,
      args: parts.slice(2).join(' ') || undefined,
    });
    if (result && result.ok) {
      return `\x1b[32m/act: ${action} → ${_formatHint(result.result)}\x1b[0m`;
    }
    return `\x1b[31m/act: ${action} failed — ${_formatError(result && result.error)}\x1b[0m`;
  } catch (e) {
    return `\x1b[31m/act: ${action} threw — ${e && e.message ? e.message : String(e)}\x1b[0m`;
  }
}

module.exports = {
  description: 'per-bubble action rail. usage: /act <bubbleId> [<n>|<action>]',
  run,
  // exposed for unit tests
  _formatHint,
  _formatError,
};
