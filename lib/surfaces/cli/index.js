'use strict';
/**
 * lib/surfaces/cli/index.js
 * §F2: CLI surface — barrel export.
 *
 * Three-layer architecture:
 *   1. decoder   — normalises runAgent events into canonical stream shape
 *   2. reducer   — manages transient activity region state
 *   3. renderer  — produces ANSI terminal output from render hints
 *
 * Usage:
 *   const { createStream } = require('./surfaces/cli');
 *
 *   const stream = createStream({ mode: 'verbose', isTTY: true, debugPath: '/tmp/debug.jsonl' });
 *   for await (const ev of runAgent({ ... })) {
 *     const output = stream.step(ev);   // returns ANSI string to print
 *     if (output) process.stdout.write(output);
 *   }
 *   const tail = stream.finish();       // drain remaining buffer
 *   if (tail) process.stdout.write(tail);
 */

const { decodeEvent }    = require('./decoder');
const { makeState, reduce, flushThinking } = require('./reducer');
const { createRenderer, MODE } = require('./renderer');
const fs   = require('fs');
const path = require('path');

// ── Debug JSONL writer ───────────────────────────────────────────────────────

function openDebugLog(debugPath) {
  if (!debugPath) return null;
  try {
    const dir = path.dirname(debugPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return fs.createWriteStream(debugPath, { flags: 'a', encoding: 'utf-8' });
  } catch {
    return null;
  }
}

// ── Main stream factory ──────────────────────────────────────────────────────

/**
 * Create a CLI stream processor.
 *
 * @param {{ mode?: string, isTTY?: boolean, debugPath?: string }} opts
 *   mode      — 'quiet' | 'verbose' | 'debug'  (default: 'quiet')
 *   isTTY     — override auto-detect of stdout TTY
 *   debugPath — write debug JSONL to this path
 * @returns {{ step: function, finish: function, state: object }}
 */
function createStream(opts = {}) {
  const mode      = opts.mode      || MODE.NORMAL;
  const isTTYOut  = opts.isTTY     !== undefined ? opts.isTTY : process.stdout.isTTY;
  const debugPath = opts.debugPath || null;

  const debugStream = debugPath ? openDebugLog(debugPath) : null;
  const state       = makeState(isTTYOut);
  const renderer    = createRenderer(state, { mode, isTTY: isTTYOut });

  let   done = false;

  /** @param {object} rawEvent @returns {string} output to print */
  function step(rawEvent) {
    if (done) return '';

    // Decode raw event → canonical events (one event may decode to several)
    const canonicals = decodeEvent(rawEvent);
    let output = '';

    for (const ev of canonicals) {
      // Reduce → render hint
      const hint = reduce(state, ev, !!debugPath, debugStream
        ? (rec) => { debugStream.write(JSON.stringify(rec) + '\n'); }
        : null
      );

      // Render hint → ANSI string
      output += renderer.render(hint);
    }

    return output;
  }

  /** Drain remaining state and return final output string. */
  function finish() {
    done = true;
    let out = renderer.flush();

    // In debug mode, also dump the last thinking buffer
    if (mode === MODE.DEBUG) {
      const think = flushThinking();
      if (think.content) {
        out += renderer.renderThinking(think.content);
      }
    }

    if (debugStream) {
      try { debugStream.end(); } catch {}
    }

    return out;
  }

  return { step, finish, state };
}

module.exports = { createStream, MODE };
