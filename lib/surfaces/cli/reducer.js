'use strict';
/**
 * lib/surfaces/cli/reducer.js
 * §F2: Stream state reducer.
 *
 * Maintains the transient activity region state:
 *   - which tool is currently running (for in-place updates)
 *   - accumulated text buffer (for line-by-line TTY output)
 *   - thinking buffer (suppressed from TTY, kept for debug)
 *
 * Accepts canonical events from the decoder and emits:
 *   - TTY-renderable state snapshots
 *   - Debug records (to JSONL)
 */

const MAX_TOOL_ROWS = 6;

// Thinking suppressed from TTY — stored only for debug JSONL
let _thinkingBuffer = '';
let _thinkingCount   = 0;

/**
 * @typedef {object} ToolRow
 * @property {string} tool
 * @property {string} label
 * @property {string} status   'running' | 'done' | 'error'
 * @property {number} seq      monotonic sequence for stable keying
 */

/**
 * @typedef {object} StreamState
 * @property {ToolRow[]}       toolRows     active tool call stack
 * @property {string}          textBuffer   accumulated text since last flush
 * @property {boolean}         isTTY        output is a terminal
 * @property {number}          turnCount
 * @property {number}          tokenCount
 * @property {number}          toolCallCount
 * @property {number}          toolResultCount
 * @property {number}          _seq         monotonic seq for tool rows
 */

/** @returns {StreamState} */
function makeState(isTTY = false) {
  return {
    toolRows:       [],
    textBuffer:     '',
    isTTY,
    turnCount:      0,
    tokenCount:     0,
    toolCallCount:  0,
    toolResultCount:0,
    _seq:           0,
  };
}

/**
 * Consume one canonical event, update state, return render hints.
 *
 * @param {StreamState} state
 * @param {object}     ev     canonical event from decoder
 * @param {boolean}    debug  write debug JSONL records
 * @param {function}   [debugWrite]  (record) => void  — if omitted, debug is no-op
 * @returns {object|null}  render hint or null (no output needed)
 */
function reduce(state, ev, debug = false, debugWrite = null) {
  const { type, data, raw } = ev;

  // ── Debug log (always, for every event) ─────────────────────────────
  if (debug && debugWrite) {
    debugWrite({
      type,
      data,
      thinkingCount: _thinkingCount,
      ts: Date.now(),
    });
  }

  // ── Thinking ───────────────────────────────────────────────────────
  if (type === 'thinking') {
    _thinkingBuffer += data.content;
    _thinkingCount++;
    // Not surfaced to TTY — no render hint
    return null;
  }

  // ── Text token ────────────────────────────────────────────────────
  if (type === 'text') {
    state.textBuffer += data.content;
    state.tokenCount += data.content.length;
    return { kind: 'text', content: data.content };
  }

  // ── Tool call ─────────────────────────────────────────────────────
  if (type === 'tool-call') {
    const seq = ++state._seq;
    const toolRow = {
      tool:   data.tool,
      label:  makeToolLabel(data.tool, data.args),
      status: 'running',
      seq,
    };
    // Compact: keep max MAX_TOOL_ROWS
    if (state.toolRows.length >= MAX_TOOL_ROWS) {
      state.toolRows.shift();
    }
    state.toolRows.push(toolRow);
    state.toolCallCount++;
    return { kind: 'tool-call', toolRow };
  }

  // ── Tool result ────────────────────────────────────────────────────
  if (type === 'tool-result') {
    // Pop the matching running row (match by tool name, prefer last)
    let popped = false;
    for (let i = state.toolRows.length - 1; i >= 0; i--) {
      if (state.toolRows[i].tool === data.tool && state.toolRows[i].status === 'running') {
        state.toolRows[i].status = data.error ? 'error' : 'done';
        popped = true;
        break;
      }
    }
    state.toolResultCount++;
    return {
      kind:      'tool-result',
      tool:      data.tool,
      ok:        data.ok,
      popped:    popped,         // whether we had a matching running row
      snippet:   makeSnippet(data), // compact 80-char summary
    };
  }

  // ── Turn ──────────────────────────────────────────────────────────
  if (type === 'control' && data.kind === 'turn') {
    state.turnCount = data.turn;
    // Clear transient region on new turn
    const rows = state.toolRows.splice(0);
    return { kind: 'turn', turn: data.turn, maxTurns: data.maxTurns, toolRows: rows };
  }

  // ── Done ─────────────────────────────────────────────────────────
  if (type === 'control' && data.kind === 'done') {
    const summary = {
      kind:      'done',
      turns:     data.turns      || state.turnCount,
      tokenCount:data.tokenCount || state.tokenCount,
      toolCount: data.toolCount  || state.toolResultCount,
    };
    // Reset state
    state.toolRows      = [];
    state.textBuffer    = '';
    state.turnCount     = summary.turns;
    state.tokenCount    = summary.tokenCount;
    state.toolResultCount = summary.toolCount;
    return summary;
  }

  // ── Error ─────────────────────────────────────────────────────────
  if (type === 'control' && data.kind === 'error') {
    state.toolRows   = [];
    state.textBuffer = '';
    return { kind: 'error', message: data.message };
  }

  // Provider failover — surface as control hint, not TTY noise
  if (type === 'control' && (data.kind === 'provider-failover' || data.kind === 'provider-served')) {
    return { kind: 'provider-meta', from: data.from, to: data.to, reason: data.reason };
  }

  return null;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeToolLabel(tool, args) {
  if (!args || typeof args !== 'object') return tool;
  // Show the most meaningful arg as a label
  if (args.prompt)        return `${tool} → ${String(args.prompt).slice(0, 40)}`;
  if (args.command)       return `${tool} → ${String(args.command).slice(0, 40)}`;
  if (args.path)          return `${tool} → ${String(args.path).split('\n')[0].slice(0, 40)}`;
  if (args.query)         return `${tool} → ${String(args.query).slice(0, 40)}`;
  if (args.name)          return `${tool} → ${args.name}`;
  return tool;
}

function makeSnippet(data) {
  let s = '';
  if (data.content) s = typeof data.content === 'string' ? data.content : JSON.stringify(data.content);
  else if (data.stdout) s = data.stdout;
  else if (data.error) s = `error: ${data.error}`;
  else return '[ok]';
  return s.replace(/\n+/g, ' ').slice(0, 80).trim() || '[ok]';
}

/**
 * Get accumulated thinking (for debug tools / verbose mode).
 * @returns {{ content: string, count: number }}
 */
function flushThinking() {
  const out = { content: _thinkingBuffer, count: _thinkingCount };
  _thinkingBuffer = '';
  _thinkingCount  = 0;
  return out;
}

module.exports = { makeState, reduce, flushThinking };
