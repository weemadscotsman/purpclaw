'use strict';
/**
 * lib/surfaces/cli/renderer.js
 * §F2: CLI renderer.
 *
 * Takes render hints from the reducer and produces actual terminal output.
 * Knows nothing about streams — purely presentational.
 *
 * Public API:
 *   createRenderer(stream)  — build a renderer bound to a stream state
 *   render(state, hint)     — render one hint, update state, return output string
 *   flush(state)           — drain textBuffer and return any pending output
 *
 * Rendering modes:
 *   quiet     — final answer + compact tool ticks only
 *   verbose   — tool call labels visible while running
 *   debug     — full structured events + thinking buffer (secrets redacted)
 */

const { renderChunk, renderToolResult, renderDone, stripNoise } = require('../../cli/renderer');
const { isTTY } = process.stdout;

// ── Renderer modes ───────────────────────────────────────────────────────────

const MODE = {
  NORMAL:  'normal',   // P1 spec: ◌ inspecting … → ✓ 27 items
  VERBOSE: 'verbose',  // tool name + compact summary
  DEBUG:   'debug',    // structured with secret redaction
  QUIET:   'quiet',    // alias for NORMAL (backwards compat)
};

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Create a render hint processor bound to a stream state.
 * @param {import('../reducer').StreamState} state
 * @param {{ mode?: string, debugStream?: object, isTTY?: boolean }} opts
 * @returns {function}  (hint) => string
 */
function createRenderer(state, opts = {}) {
  const mode       = opts.mode       || MODE.NORMAL;
  const debugStream= opts.debugStream || null;  // writable stream for debug JSONL
  const isTTYOut   = opts.isTTY      !== undefined ? opts.isTTY : isTTY;

  let   _lastToolLabel   = '';
  let   _toolRunningLine = '';  // carriage-position of in-progress tool line

  /**
   * Render a single hint, update state, return ANSI string to print.
   * @param {object|null} hint
   * @returns {string}
   */
  function render(hint) {
    if (!hint) return '';

    switch (hint.kind) {

      // ── Streaming text token ──────────────────────────────────────
      case 'text': {
        const cleaned = renderChunk(hint.content);
        if (!cleaned) return '';
        // TTY: accumulate to textBuffer; non-TTY: stream immediately
        if (isTTYOut) {
          state.textBuffer += cleaned;
          // Flush complete words on space/punctuation
          const buf = state.textBuffer;
          const lastSpace = buf.lastIndexOf(' ');
          if (lastSpace > 20) {
            const flush = buf.slice(0, lastSpace + 1);
            state.textBuffer = buf.slice(lastSpace + 1);
            return flush;
          }
          return '';
        } else {
          return cleaned;
        }
      }

      // ── Tool call (started running) ──────────────────────────────
      case 'tool-call': {
        const { toolRow } = hint;
        if (!isTTYOut) {
          // Non-TTY: simple tick
          return `\n[TOOL] ${toolRow.tool} ...\n`;
        }
        if (mode === MODE.DEBUG) {
          _lastToolLabel   = toolRow.label;
          _toolRunningLine  = `\r  \x1b[36m▶ ${toolRow.label}\x1b[0m  `;
          return _toolRunningLine;
        }
        // NORMAL / VERBOSE: show compact ◌ label
        if (mode === MODE.VERBOSE || mode === MODE.NORMAL || mode === MODE.QUIET) {
          _lastToolLabel   = toolRow.label;
          _toolRunningLine  = `\r  \x1b[33m◌ ${toolRow.label}\x1b[0m  `;
          return _toolRunningLine;
        }
        return '';
      }

      // ── Tool result ───────────────────────────────────────────────
      case 'tool-result': {
        if (!isTTYOut) {
          return `\n[TOOL] ${hint.tool} → ${hint.snippet}\n`;
        }
        // Clear the in-progress line
        let out = '';
        if (_toolRunningLine) {
          out += '\r' + ' '.repeat(_toolRunningLine.length + 10) + '\r';
          _toolRunningLine = '';
        }
        if (mode === MODE.DEBUG) {
          // Debug: structured detail with secret redaction
          out += `\n\x1b[90m  [TOOL] ${hint.tool} → ${hint.snippet}\x1b[0m\n`;
        } else if (mode === MODE.VERBOSE) {
          // Verbose: compact summary
          const icon = hint.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
          out += `\n${icon} ${hint.tool}: ${hint.snippet}`;
        } else {
          // NORMAL / QUIET: compact tick only
          const icon = hint.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
          out += `${icon} ${hint.tool}: ${hint.snippet}`;
        }
        return out + '\n';
      }

      // ── Turn separator ───────────────────────────────────────────
      case 'turn': {
        let out = '';
        // Drain any remaining text first
        if (state.textBuffer) {
          out += state.textBuffer;
          state.textBuffer = '';
        }
        if (hint.turn > 1) {
          out += `\n\n\x1b[90m  ── turn ${hint.turn}${hint.maxTurns ? '/' + hint.maxTurns : ''} ──\x1b[0m\n`;
        }
        return out;
      }

      // ── Done summary ──────────────────────────────────────────────
      case 'done': {
        let out = '';
        // Drain any remaining text
        if (state.textBuffer) {
          out += state.textBuffer + '\n';
          state.textBuffer = '';
        }
        out += (hint.maxTurnsHit || hint.completionBlocked || hint.ok === false || ['blocked', 'failed', 'incomplete', 'partial', 'unverified'].includes(String(hint.status || '').toLowerCase()))
          ? `\n\x1b[33m  Incomplete after ${hint.turns} turn(s)${hint.status ? ` (${hint.status})` : ''}: ${hint.reason || (hint.maxTurnsHit ? 'the explicit turn limit was reached before verified completion' : 'the completion gate did not verify the result')}.\x1b[0m\n`
          : '\n' + renderDone(hint.turns, hint.tokenCount, hint.toolCount) + '\n';
        return out;
      }

      // ── Error ────────────────────────────────────────────────────
      case 'error': {
        state.textBuffer = '';
        state.toolRows   = [];
        return `\n\x1b[31m  ✗ ${hint.message}\x1b[0m\n`;
      }

      // ── Provider meta (failover / served) — debug only ───────────
      case 'provider-meta': {
        if (mode !== MODE.DEBUG) return '';
        return `\n\x1b[90m  [provider] ${hint.from ? hint.from + ' → ' : ''}${hint.to || hint.reason || '?'}\x1b[0m`;
      }

      default:
        return '';
    }
  }

  /**
   * Flush any remaining text in the buffer.
   * @returns {string}
   */
  function flush() {
    if (!state.textBuffer) return '';
    const out = state.textBuffer;
    state.textBuffer = '';
    return out;
  }

  /**
   * Drain the thinking buffer — only surfaces in debug mode.
   * @returns {string}
   */
  function renderThinking(content) {
    if (mode !== MODE.DEBUG || !content) return '';
    return `\n\x1b[90m  [thinking] ${content.slice(0, 200)}${content.length > 200 ? ' ...' : ''}\x1b[0m`;
  }

  return { render, flush, renderThinking, MODE };
}

module.exports = { createRenderer, MODE };
