'use strict';
/**
 * lib/cli/renderer.js
 * Quiet-mode REPL renderer for PURPCLAW.
 * Strips idle-engine noise, think blocks, skill markers, and banner noise
 * from all render output.
 */

// Patterns to strip from ALL render output
// Order matters: JWTs must be stripped BEFORE the generic 32-char run
// (the 32-char regex would otherwise consume the middle segment of a JWT).
const STRIP_PATTERNS = [
  /\[SKILLS\]/i,
  /\[idle-engine[^\]]*\]/i,
  /Session ended/i,
  /◇ injected env/i,
  /PURPCLAW — AI Workstation OS/i,
  /───/g,
  // Bare JWTs (3 base64url segments separated by dots) — strip BEFORE hex/secret passes
  /\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}/g,
  // Hex noise: long strings of hex chars that appear in terminal output
  /[0-9a-f]{16,}/gi,
  // Secret redaction — common API key prefixes (case-insensitive)
  /(\b(?:sk-|sk_|api[_-]?key|password|secret|token|bearer)[\s:=]+)?[A-Za-z0-9_\-]{32,}/gi,
];

/**
 * Strip all noise patterns from a string.
 * @param {string} str
 * @returns {string}
 */
function stripNoise(str) {
  if (!str || typeof str !== 'string') return '';
  let result = str;
  for (const pat of STRIP_PATTERNS) {
    result = result.replace(pat, '');
  }
  return result;
}

/**
 * Render a streaming token chunk — strip think blocks, skill markers,
 * idle-engine noise, and other REPL clutter.
 * @param {string} token
 * @returns {string}
 */
function renderChunk(token) {
  if (!token || typeof token !== 'string') return '';

  // Strip think blocks
  let result = token.replace(/<think>[\s\S]*?<\/think>/gi, '');

  // Strip any remaining SKILLS markers
  result = result.replace(/\[SKILLS\]/gi, '');

  // Strip idle-engine markers
  result = result.replace(/\[idle-engine[^\]]*\]/gi, '');
  result = result.replace(/\[idle-engine.*$/gim, '');

  // Strip Session ended
  result = result.replace(/Session ended/gi, '');

  // Strip ◇ injected env
  result = result.replace(/◇ injected env[^\n]*/gi, '');

  // Apply global noise strip (secrets, hex noise, banners, etc.)
  result = stripNoise(result);

  return result;
}

/**
 * Render a tool result event into a compact one-liner.
 * @param {string} tool - The tool name
 * @param {{content?: string, stdout?: string, ok?: boolean, error?: string}} result
 * @returns {string}
 */
function renderToolResult(tool, result) {
  if (!tool || typeof tool !== 'string') return '';

  let snippet = '';
  if (result?.content) {
    snippet = typeof result.content === 'string'
      ? result.content
      : JSON.stringify(result.content);
  } else if (result?.stdout) {
    snippet = result.stdout;
  } else if (result?.error) {
    snippet = `error: ${result.error}`;
  }

  // Trim and cap at 80 chars
  snippet = snippet.substring(0, 80).replace(/\s+/g, ' ').trim();

  // Escape any newlines in snippet
  snippet = snippet.replace(/\n/g, ' ');

  return `[TOOL] ${tool} → ${snippet}`;
}

/**
 * Render a done event into a compact summary line.
 * @param {number} turns
 * @param {number} tokenCount
 * @param {number} toolCount
 * @returns {string}
 */
function renderDone(turns, tokenCount, toolCount) {
  return ` done in ${turns} turn(s), ${tokenCount} tokens, ${toolCount} tool(s)`;
}

/**
 * Filter a line for noise patterns — returns true if the line should be dropped.
 * @param {string} line
 * @returns {boolean}
 */
function isNoiseLine(line) {
  if (!line || typeof line !== 'string') return true;
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^\[idle-engine/i.test(trimmed)) return true;
  if (/^Session ended/i.test(trimmed)) return true;
  if (/^◇ injected env/i.test(trimmed)) return true;
  if (/^PURPCLAW — AI Workstation OS/i.test(trimmed)) return true;
  if (/^───/i.test(trimmed)) return true;
  return false;
}

/**
 * Render a §50/§36 CLI receipt into a compact operator block.
 * Presentation-only — the receipt object is built by lib/cli/dispatcher.js.
 * @param {{schema: string, who: string, what: {command: string, module: string, args: string[]},
 *          authority: {gate: string}, executor: {module: string, node: string},
 *          result: {ok: boolean, error?: string}, verification: {status: string, basis: string},
 *          session: {id: string, kind: string}, timestamp: string, durationMs: number,
 *          trace: {traceId?: string, unavailable?: string}}} r
 * @returns {string}
 */
function renderReceipt(r) {
  if (!r || typeof r !== 'object') return '';
  const what = [r.what && r.what.command, ...((r.what && r.what.args) || [])].filter(Boolean).join(' ');
  const trace = r.trace && r.trace.traceId
    ? r.trace.traceId
    : 'unavailable: ' + ((r.trace && r.trace.unavailable) || 'unknown');
  return [
    '▸ RECEIPT ' + (r.schema || ''),
    '  who          ' + (r.who || 'unknown'),
    '  what         ' + what,
    '  authority    ' + ((r.authority && r.authority.gate) || 'n/a'),
    '  capability   ' + ((r.capability && r.capability.id) || '?') + ' · ' +
      ((r.capability && r.capability.health && r.capability.health.health) || (r.capability && r.capability.health) || '?') +
      ((r.capability && r.capability.forced) ? ' (FORCED)' : ''),
    '  executor     ' + ((r.executor && r.executor.module) || '?') + ' @ ' + ((r.executor && r.executor.node) || '?'),
    '  result       ' + (r.result && r.result.ok ? 'OK' : 'ERROR: ' + ((r.result && r.result.error) || 'unknown')),
    '  verification ' + ((r.verification && r.verification.status) || '?') + ' (' + ((r.verification && r.verification.basis) || '?') + ')',
    '  session      ' + ((r.session && r.session.id) || '?') + ' (' + ((r.session && r.session.kind) || '?') + ')',
    '  timestamp    ' + (r.timestamp || '?') + ' · ' + (r.durationMs != null ? r.durationMs : '?') + 'ms',
    '  trace        ' + trace,
  ].join('\n');
}

module.exports = { renderChunk, renderToolResult, renderDone, isNoiseLine, stripNoise, renderReceipt };
