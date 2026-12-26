'use strict';
/**
 * lib/telemetry/privacy-filter.js — Defensive scrubber (spec §6).
 * Defense in depth: validateEvent runs FIRST (allow-list reject). This scrubs SECOND.
 * Spec §6.1 — drops any field key matching NEVER_INCLUDE_KEYS (case-insensitive).
 * Spec §6.2 — drops any string VALUE matching these substrings: `Bearer `, `sk-`, `eyJ`,
 *              `-----BEGIN`, or the email regex. Conservative: a false-positive drop
 *              is better than a leaked secret.
 */
const { ALLOWED_FIELDS, MAX_STRING_LEN, ALLOWED_EVENTS } = require('./event-schema');

// Spec §6.1 — full list of never-include field names (case-insensitive)
const NEVER_INCLUDE_KEYS = new Set([
  // chat content
  'text', 'content', 'message', 'messages', 'prompt', 'response', 'reply',
  'completion', 'delta', 'chunk', 'thought', 'thinking', 'reasoning',
  // memory
  'memory', 'atom', 'atoms', 'symbol', 'glyph', 'affect', 'episodic', 'semantic',
  // files
  'filename', 'filepath', 'path', 'uri', 'url', 'href', 'src',
  'attachment', 'file_content', 'file_base64',
  // secrets
  'api_key', 'apikey', 'token', 'secret', 'password', 'passphrase',
  'oauth', 'bearer', 'authorization',
  // identity (real)
  'email', 'phone', 'real_name', 'name', 'display_name', 'handle', 'username',
  // location
  'lat', 'lng', 'latitude', 'longitude', 'geo', 'ip',
  // forensic correlation — never let telemetry link to the trace spine
  'traceid', 'trace_id', 'spanid', 'span_id', 'capsuleid', 'capsule_id',
  'conversation_id', 'turn_id', 'request_id', 'session_uuid',
  // provider internals
  'model_internal_state', 'tool_internal_state', 'internal_prompt',
]);

// Spec §6.2 — substring drop rules for STRING VALUES (not keys)
const SUBSTRING_DROPS = ['Bearer ', 'sk-', 'eyJ', '-----BEGIN'];
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;

function scrubString(value) {
  if (typeof value !== 'string') return value;
  let s = value;
  for (const needle of SUBSTRING_DROPS) {
    if (s.indexOf(needle) !== -1) return null; // drop the whole value
  }
  if (EMAIL_RE.test(s)) return null;
  if (s.length <= MAX_STRING_LEN) return s;
  return s.slice(0, MAX_STRING_LEN) + '...';
}

function scrubValue(value, depth = 0) {
  if (depth > 8) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  if (typeof value === 'object') return scrubObject(value, depth + 1);
  return null;
}

function scrubObject(input, depth = 0) {
  const out = {};
  for (const key of Object.keys(input || {})) {
    if (NEVER_INCLUDE_KEYS.has(key.toLowerCase())) continue;
    out[key] = scrubValue(input[key], depth);
  }
  return out;
}

function scrub(event) {
  if (!event || typeof event !== 'object') return null;
  if (!ALLOWED_EVENTS.has(event.event_name)) return null;
  const cloned = scrubObject(event);
  const keys = Object.keys(cloned);
  const allowed = keys.filter((k) => ALLOWED_FIELDS.has(k));
  const result = {};
  for (const k of allowed) result[k] = cloned[k];
  return result;
}

module.exports = {
  scrub,
  scrubObject,
  scrubString,
  NEVER_INCLUDE_KEYS,
  SUBSTRING_DROPS,
  EMAIL_RE,
};
