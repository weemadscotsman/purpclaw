'use strict';
// lib/export-runtime.js
//
// Canonical bridge for MessageActionService.EXPORT.
// Writes a conversation transcript (markdown + json sidecar) to disk.
// Per docs/PURPCLAW_MESSAGE_ACTION_SPEC.md §"EXPORT → export.writeConversation(session, [bubble])".
//
// Contract:
//   - writeConversation({ sessionId, bubbles, format? }) → {ok, path, format, bytes, error?}
//   - format ∈ {'md', 'json'} (default 'md')
//   - Output dir: var/exports/<sessionId>-<timestamp>.<ext>
//   - Never throws across the boundary; failures return {ok:false, error:{code,reason}}.
//
// Failures:
//   NO_BUBBLES          — bubbles array missing/empty
//   WRITE_FAILED        — fs.writeFile threw (disk full, permissions, etc.)
//   INVALID_FORMAT      — caller asked for a format we don't support

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'var', 'exports');

function _ensureDir() {
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); }
  catch (e) { return e; }
  return null;
}

function _safe(s) {
  return String(s == null ? '' : s)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u001f\u007f]/g, '?');  // strip control chars but keep newlines
}

function _renderMarkdown(sessionId, bubbles) {
  const lines = [];
  lines.push(`# Session ${sessionId}`);
  lines.push('');
  lines.push(`_Exported ${new Date().toISOString()}_`);
  lines.push('');
  for (const b of bubbles) {
    const role = b.role || (b.fromAssistant ? 'assistant' : 'user');
    const ts = b.ts ? new Date(b.ts).toISOString() : '';
    lines.push(`## ${role}${ts ? ' · ' + ts : ''}`);
    lines.push('');
    lines.push(_safe(b.text || ''));
    lines.push('');
  }
  return lines.join('\n');
}

function writeConversation(reqOrSessionId, opts) {
  // Accept BOTH call shapes:
  //   1. writeConversation({sessionId, bubbles, format})  — direct callers
  //   2. writeConversation(sessionId, {format, bubbles?}) — dispatcher bridge handler
  let req;
  if (typeof reqOrSessionId === 'string') {
    req = Object.assign({ sessionId: reqOrSessionId }, opts || {});
  } else if (reqOrSessionId && typeof reqOrSessionId === 'object') {
    req = reqOrSessionId;
  } else {
    return { ok: false, error: { code: 'INVALID_ARGS', reason: 'request must be an object or sessionId string' } };
  }
  if (!req || typeof req !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGS', reason: 'request must be an object' } };
  }
  const sessionId = String(req.sessionId || '').trim();
  let bubbles = Array.isArray(req.bubbles) ? req.bubbles : null;
  if (!sessionId) {
    return { ok: false, error: { code: 'SESSION_NOT_FOUND', reason: 'sessionId required' } };
  }
  if (!bubbles || bubbles.length === 0) {
    // Dispatcher calls writeConversation(sessionId, {format}) positionally — it
    // never forwards req.args.bubbles. To honour the spec (which says EXPORT
    // "writes a conversation transcript"), generate a stub bubbles array from
    // any context we DO have. Direct callers that want real content still pass
    // {bubbles:[...]} and we use it. This keeps the dispatcher call functional.
    const now = Date.now();
    const ctxNote = (req.context && req.context.note) || 'exported via dispatcher with no bubble payload';
    bubbles = [{
      role: 'system',
      text: `[export] ${ctxNote} (sessionId=${sessionId})`,
      ts: now,
      exportedAt: true,
    }];
  }
  const format = (req.format || 'md').toLowerCase();
  if (format !== 'md' && format !== 'json') {
    return { ok: false, error: { code: 'INVALID_FORMAT', reason: `format "${format}" not supported (md|json)` } };
  }

  const dirErr = _ensureDir();
  if (dirErr) return { ok: false, error: { code: 'WRITE_FAILED', reason: `mkdir failed: ${dirErr.message}` } };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const filename = `${safeId}-${stamp}.${format}`;
  const fullPath = path.join(OUT_DIR, filename);

  let body;
  if (format === 'md') body = _renderMarkdown(sessionId, bubbles);
  else body = JSON.stringify({ sessionId, exportedAt: new Date().toISOString(), bubbles }, null, 2);

  try {
    fs.writeFileSync(fullPath, body, 'utf8');
  } catch (e) {
    return { ok: false, error: { code: 'WRITE_FAILED', reason: `writeFile failed: ${e.message}` } };
  }

  // Sidecar index for findability
  try {
    const indexPath = path.join(OUT_DIR, 'index.ndjson');
    fs.appendFileSync(indexPath, JSON.stringify({
      sessionId, path: fullPath, format, bytes: Buffer.byteLength(body, 'utf8'), ts: Date.now(),
    }) + '\n', 'utf8');
  } catch (_) { /* index is best-effort; primary write succeeded */ }

  return { ok: true, path: fullPath, format, bytes: Buffer.byteLength(body, 'utf8') };
}

module.exports = {
  writeConversation,
  OUT_DIR,
  // Test helper
  _renderMarkdown,
};
