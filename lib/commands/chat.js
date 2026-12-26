'use strict';
/**
 * lib/commands/chat.js — `purp chat` verb.
 *
 * Mobile CLI parity adapter (Eddie 2026-08-28). Thin shim over the existing
 * ask.js interactive engine. Does NOT duplicate logic — delegates to ask.run
 * after stripping the trailing positional prompt so the engine receives a
 * normal ask argv.
 *
 *   purp chat "explain the auth flow"
 *   purp chat --tui
 *   echo "hi" | purp chat
 *
 * Canonical: lib/commands/ask.js (Phase 1 of mobile-CLI recovery, AGENT_NOTES_TASK_MOBILE_CLI.md).
 */
const ASK = require('./ask');

function stripFlagMirror(args) {
  // chat takes the same args as ask — no re-mapping. Pass through.
  return args;
}

async function run(args = [], ctx = {}) {
  // Ask's run() expects positional prompt + its own flags. Mirror pass-through.
  const passthrough = stripFlagMirror(args);
  return ASK.run(passthrough, ctx);
}

module.exports = { run };