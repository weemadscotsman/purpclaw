'use strict';
// lib/action-rail.js
//
// Canonical per-surface action rail renderers. Translates surface gestures
// (long-press, right-click, :act picker, /slash) into MessageActionService
// dispatchAction() calls. Renderers MUST NOT call bridge modules directly.
//
// One union (lib/message-action-service.js MessageAction), four surfaces
// (mobile/web/tui/cli). Per-surface permission matrix is the dispatcher's
// SURFACE_PERMISSIONS map — renderers read it, never duplicate.
//
// Contract:
//   - list(surface) → ordered action descriptors {action, label, group, gateReason?}
//   - isAllowed(surface, action) → boolean
//   - dispatch(surface, {action, bubbleId, sessionId, bubble?, args?, operator?})
//     → dispatches via singleton and returns dispatcher's result envelope
//   - hotkey(surface, key) → action enum (or null)
//   - menuText(surface, {ttsState?, bubbleRole?}) → newline-joined picker text
//
// Per docs/PURPCLAW_ACTION_RAIL_RENDERERS_SPEC.md.

const path = require('path');
const {
  MessageAction,
  getMessageActionService,
  SURFACE_PERMISSIONS,
} = require('./message-action-service');

// ── Display order ──────────────────────────────────────────────────────────
// Keep this canonical across surfaces so users learn one mental order.
// TTS sub-actions (play/pause/resume/stop/seek/speed) are intentionally
// excluded from default menus — they are reached via the READ /
// STOP_READING affordances, which the dispatcher routes to the same
// tts_* internals. TUI renderers can opt-in via list(surface, {ttsAdvanced:true}).
const DISPLAY_ORDER = [
  MessageAction.COPY,
  MessageAction.COPY_MARKDOWN,
  MessageAction.PIN,
  MessageAction.READ,
  MessageAction.STOP_READING,
  MessageAction.REGENERATE,
  MessageAction.REPLY,
  MessageAction.BRANCH,
  MessageAction.EDIT,
  MessageAction.RESEND,
  MessageAction.SAVE_MEMORY,
  MessageAction.SEND_AGENT,
  MessageAction.SHARE,
  MessageAction.EXPORT,
  MessageAction.VIEW_RECEIPT,
  MessageAction.FEEDBACK_UP,
  MessageAction.FEEDBACK_DOWN,
  MessageAction.DELETE,
];

const TTS_ADVANCED_ORDER = [
  MessageAction.TTS_PLAY,
  MessageAction.TTS_PAUSE,
  MessageAction.TTS_RESUME,
  MessageAction.TTS_STOP,
  MessageAction.TTS_SEEK,
  MessageAction.TTS_SPEED,
];

// ── Display labels (one place; reused by all 4 surfaces) ───────────────────
const LABELS = Object.freeze({
  [MessageAction.COPY]:          'Copy',
  [MessageAction.COPY_MARKDOWN]: 'Copy as Markdown',
  [MessageAction.PIN]:           'Pin',
  [MessageAction.DELETE]:        'Delete',
  [MessageAction.READ]:          'Read aloud',
  [MessageAction.STOP_READING]:  'Stop reading',
  [MessageAction.EDIT]:          'Edit',
  [MessageAction.RESEND]:        'Resend',
  [MessageAction.REGENERATE]:    'Regenerate',
  [MessageAction.REPLY]:         'Reply',
  [MessageAction.BRANCH]:        'Branch',
  [MessageAction.SAVE_MEMORY]:   'Save to memory',
  [MessageAction.SEND_AGENT]:    'Send to agent',
  [MessageAction.SHARE]:         'Share',
  [MessageAction.EXPORT]:        'Export',
  [MessageAction.VIEW_RECEIPT]:  'View receipt',
  [MessageAction.FEEDBACK_UP]:   'Thumbs up',
  [MessageAction.FEEDBACK_DOWN]: 'Thumbs down',
  [MessageAction.TTS_PLAY]:      'Play',
  [MessageAction.TTS_PAUSE]:     'Pause',
  [MessageAction.TTS_RESUME]:    'Resume',
  [MessageAction.TTS_STOP]:      'Stop',
  [MessageAction.TTS_SEEK]:      'Seek',
  [MessageAction.TTS_SPEED]:     'Speed',
});

// ── Section grouping for context menus ────────────────────────────────────
const GROUPS = Object.freeze({
  [MessageAction.COPY]:          'edit',
  [MessageAction.COPY_MARKDOWN]: 'edit',
  [MessageAction.PIN]:           'edit',
  [MessageAction.EDIT]:          'edit',
  [MessageAction.RESEND]:        'edit',
  [MessageAction.REGENERATE]:    'edit',
  [MessageAction.REPLY]:         'edit',
  [MessageAction.BRANCH]:        'edit',
  [MessageAction.READ]:          'tts',
  [MessageAction.STOP_READING]:  'tts',
  [MessageAction.TTS_PLAY]:      'tts',
  [MessageAction.TTS_PAUSE]:     'tts',
  [MessageAction.TTS_RESUME]:    'tts',
  [MessageAction.TTS_STOP]:      'tts',
  [MessageAction.TTS_SEEK]:      'tts',
  [MessageAction.TTS_SPEED]:     'tts',
  [MessageAction.SAVE_MEMORY]:   'memory',
  [MessageAction.VIEW_RECEIPT]:  'memory',
  [MessageAction.SEND_AGENT]:    'share',
  [MessageAction.SHARE]:         'share',
  [MessageAction.EXPORT]:        'share',
  [MessageAction.FEEDBACK_UP]:   'feedback',
  [MessageAction.FEEDBACK_DOWN]: 'feedback',
  [MessageAction.DELETE]:        'destructive',
});

const GROUP_ORDER = ['edit', 'tts', 'memory', 'share', 'feedback', 'destructive'];
const GROUP_LABELS = {
  edit: 'Edit & Reply',
  tts: 'Read Aloud',
  memory: 'Memory',
  share: 'Share',
  feedback: 'Feedback',
  destructive: 'Destructive',
};

// ── Hotkeys (no-picker shortcuts) ──────────────────────────────────────────
const HOTKEYS = Object.freeze({
  web: {
    // Web: keyboard chord is owned by cockpit.html today; keep this map minimal.
  },
  tui: {
    'y':  MessageAction.COPY,
    'Y':  MessageAction.COPY_MARKDOWN,
    'p':  MessageAction.PIN,
    'r':  MessageAction.REGENERATE,
    'R':  MessageAction.READ,         // toggles with TTS state in TUI
    'd':  MessageAction.DELETE,
    'b':  MessageAction.BRANCH,
    's':  MessageAction.SAVE_MEMORY,
    'e':  MessageAction.EXPORT,
    'v':  MessageAction.VIEW_RECEIPT,
    '!':  MessageAction.FEEDBACK_UP,
    '?':  MessageAction.FEEDBACK_DOWN,
  },
  cli: {
    // CLI uses slash commands; hotkeys would conflict with /path. Empty.
  },
  mobile: {
    // Mobile uses gestures; no key map.
  },
});

// ── Surface permissions lookup ─────────────────────────────────────────────

function isAllowed(surface, action) {
  if (!surface || !SURFACE_PERMISSIONS[surface]) return false;
  return SURFACE_PERMISSIONS[surface].has(action);
}

/**
 * List allowed actions for a surface, in canonical display order.
 * @param {string} surface 'mobile' | 'web' | 'tui' | 'cli'
 * @param {object} [opts]
 * @param {string} [opts.bubbleRole] 'user' | 'assistant' | 'system' — gates role-bound actions
 * @param {string} [opts.ttsState] 'IDLE'|'PLAYING'|'PAUSED'|'STOPPED'|'ERROR'|'LOADING' — gates tts actions
 * @returns {Array<{action:string, label:string, group:string, gated:boolean, gateReason?:string}>}
 */
function list(surface, opts) {
  opts = opts || {};
  const allowed = SURFACE_PERMISSIONS[surface];
  if (!allowed) return [];
  const ttsActive = opts.ttsState === 'PLAYING' || opts.ttsState === 'PAUSED';
  const bubbleRole = opts.bubbleRole || 'assistant';

  return DISPLAY_ORDER
    .filter(a => allowed.has(a))
    .map(action => {
        const base = { action, label: LABELS[action] || action, group: GROUPS[action] || 'edit', gated: false };
        // Per-action honesty rules — keep the affordance truthful.
        if (action === MessageAction.REGENERATE && bubbleRole !== 'assistant') {
          return Object.assign({}, base, { gated: true, gateReason: 'regenerate only on assistant bubbles' });
        }
        if (action === MessageAction.STOP_READING && !ttsActive) {
          return Object.assign({}, base, { gated: true, gateReason: 'not currently reading' });
        }
        if (action === MessageAction.READ && ttsActive) {
          return Object.assign({}, base, { gated: true, gateReason: 'already reading — use Stop Reading' });
        }
        if (action === MessageAction.SEND_AGENT && opts.sendAgentEnabled === false) {
          return Object.assign({}, base, { gated: true, gateReason: 'agent delegation unavailable' });
        }
        if (action === MessageAction.SHARE && surface === 'tui') {
          return Object.assign({}, base, { gated: true, gateReason: 'no native share sheet on TUI' });
        }
        return base;
      });
}

/**
 * Hotkey lookup for a surface.
 * @param {string} surface
 * @param {string} key single key char (case-sensitive)
 * @returns {string|null} MessageAction value or null if no binding
 */
function hotkey(surface, key) {
  const map = HOTKEYS[surface];
  if (!map) return null;
  return map[key] || null;
}

/**
 * Dispatch a renderer gesture through the canonical dispatcher.
 * Wraps dispatchAction with renderer-friendly defaults (bubble resolver
 * is provided by the dispatcher if the caller omits `bubble`).
 *
 * @param {string} surface
 * @param {{action:string, bubbleId:string, sessionId:string,
 *          bubble?:object, args?:object, operator?:string}} req
 * @returns {Promise<object>} dispatcher result envelope
 */
async function dispatch(surface, req) {
  if (!req || !req.action || !req.bubbleId || !req.sessionId) {
    return { ok: false, error: { code: 'INVALID_ARGS', reason: 'action, bubbleId, sessionId required' } };
  }
  if (!isAllowed(surface, req.action)) {
    return { ok: false, error: { code: 'SURFACE_DISABLED', reason: `action "${req.action}" not available on surface "${surface}"` } };
  }
  const svc = getMessageActionService();
  return svc.dispatchAction(Object.assign({ surface }, req));
}

/**
 * Build the numbered :act picker text for TUI / CLI.
 * Reads `bubbleRole` + `ttsState` for truthful gating labels.
 *
 * Each group label is emitted at most once. When two non-adjacent rows
 * share a group (e.g. save_memory then view_receipt with share actions
 * in between), only the FIRST occurrence shows the header — subsequent
 * rows in the same group appear with a leading gap instead.
 *
 * @param {string} surface
 * @param {object} [opts]
 * @returns {string}
 */
function menuText(surface, opts) {
  const rows = list(surface, opts);
  if (rows.length === 0) return '(no actions available)';
  const lines = [];
  const renderedGroups = new Set();
  let lastGroup = null;
  rows.forEach((row, idx) => {
    const groupChanged = row.group !== lastGroup;
    if (groupChanged && lastGroup !== null) lines.push('');
    if (groupChanged && !renderedGroups.has(row.group)) {
      lines.push(GROUP_LABELS[row.group] || row.group);
      renderedGroups.add(row.group);
    } else if (groupChanged) {
      // Same group, non-adjacent: leave a blank line so the row doesn't
      // visually fuse with the previous section, but don't re-print header.
      lines.push('·');
    }
    const num = String(idx + 1).padStart(2, ' ');
    const tag = row.gated ? ` [gated: ${row.gateReason}]` : '';
    lines.push(`  ${num}. ${row.label}${tag}`);
    lastGroup = row.group;
  });
  return lines.join('\n');
}

module.exports = {
  // Constants (exposed for renderer styling / i18n)
  MessageAction,
  LABELS,
  GROUPS,
  GROUP_LABELS,
  GROUP_ORDER,
  DISPLAY_ORDER,
  HOTKEYS,
  SURFACE_PERMISSIONS,

  // Renderer API
  isAllowed,
  list,
  hotkey,
  dispatch,
  menuText,
};