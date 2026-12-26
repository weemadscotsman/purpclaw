'use strict';

/**
 * Secret redactor — mask API keys and tokens in any string before printing/logging.
 *
 * Two surfaces:
 *   redact(str)           → string with secrets replaced by ****…last4
 *   redactValue(value)    → recursively scrub structured data for model context
 *   sanitizeToolResult()  → scrub a tool result and attach a safe disclosure
 *   sanitizeApiKey(raw)   → cleaned key + diagnostics (whitespace, wrap chars, halving)
 *   maskForDisplay(key)   → "sk-ab****wxyz"  for confirmation prompts
 *   wrapStream(stream)    → wraps stdout/stderr to auto-redact every write
 *
 * Patterns recognised (intentionally conservative — only high-confidence matches):
 *   - sk-... / sk_live_... (OpenAI / Stripe style)
 *   - nvapi-... and other high-confidence provider key prefixes
 *   - Anthropic sk-ant-...
 *   - MiniMax / generic JWT-style (eyJ... base64 with dots)
 *   - Long opaque hex/base64 blobs >= 32 chars on a token-looking line
 *   - Bearer <token>
 *   - X-Worker-Token: <hex>
 *   - Any value in an env line LLM_API_KEY=... / *_API_KEY=... / *_TOKEN=... / *_SECRET=...
 */

const crypto = require('crypto');

const RE = [
  // env-var lines — `KEY=value`  (also catches *_URL when the value contains a `token=…` query param)
  { kind: 'credential', re: /\b([A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD))=([^\s"']+)/g,
    secret: (m, k, v) => v,
    map: (m, k, v) => `${k}=${maskForDisplay(v)}`,
    full: (m, k) => `${k}=[REDACTED:credential]` },

  // URL query-param tokens: ?token=… / &token=… / ?access_token=… / ?key=…
  { kind: 'url-credential', re: /\b(token|access_token|api_key|apikey|key|auth)=([A-Za-z0-9+/=._\-]{12,})/gi,
    secret: (m, p, t) => t,
    map: (m, p, t) => `${p}=${maskForDisplay(t)}`,
    full: (m, p) => `${p}=[REDACTED:url-credential]` },

  // Bearer tokens
  { kind: 'bearer-token', re: /\b(Bearer\s+)([A-Za-z0-9._\-]{16,})/gi,
    secret: (m, p, t) => t,
    map: (m, p, t) => `${p}${maskForDisplay(t)}`,
    full: (m, p) => `${p}[REDACTED:bearer-token]` },

  // JWT (eyJ…)
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b/g,
    map: (m) => maskForDisplay(m) },

  // sk-... / sk_live_... / sk-ant-... — OpenAI/Stripe/Anthropic
  { kind: 'api-key', re: /\bsk[-_](?:ant[-_])?(?:live[-_]|test[-_])?[A-Za-z0-9_\-]{20,}\b/g,
    map: (m) => maskForDisplay(m) },

  // Provider-specific prefixes whose shape is sufficiently distinctive to
  // treat as credential material. `nvapi-` is NVIDIA NIM's production key
  // prefix and was the source of the clipboard-to-model leak this guards.
  { kind: 'api-key', re: /\b(?:nvapi-|xai-|pplx-)[A-Za-z0-9_\-]{24,}\b/g,
    map: (m) => maskForDisplay(m) },
  { kind: 'api-key', re: /\b(?:gsk_|hf_|gh[pousr]_)[A-Za-z0-9_\-]{24,}\b/g,
    map: (m) => maskForDisplay(m) },
  { kind: 'api-key', re: /\bAIza[A-Za-z0-9_\-]{30,}\b/g,
    map: (m) => maskForDisplay(m) },

  // Long hex blobs (>= 40 chars, common for SHA, HMAC keys, worker secrets)
  { kind: 'secret-like-hex', re: /\b[a-f0-9]{40,}\b/g,
    map: (m) => maskForDisplay(m) },

  // X-Worker-Token / X-Worker-Sig header values
  { kind: 'worker-credential', re: /\b(x-worker-(?:token|sig)\s*[:=]\s*)([A-Za-z0-9+/=._\-]{16,})/gi,
    secret: (m, p, t) => t,
    map: (m, p, t) => `${p}${maskForDisplay(t)}`,
    full: (m, p) => `${p}[REDACTED:worker-credential]` },
];

function maskForDisplay(v) {
  if (typeof v !== 'string') v = String(v || '');
  v = v.trim();
  if (v.length <= 8) return '****';
  if (v.length <= 16) return v.slice(0, 2) + '****' + v.slice(-2);
  return v.slice(0, 6) + '…' + '*'.repeat(4) + v.slice(-4);
}

function recordFinding(tracker, kind, secret) {
  if (!tracker || !secret) return;
  const fingerprint = crypto.createHash('sha256').update(String(secret)).digest('hex');
  if (tracker.seen.has(fingerprint)) return;
  tracker.seen.add(fingerprint);
  tracker.byKind.set(kind, (tracker.byKind.get(kind) || 0) + 1);
}

function redactString(input, { full = false, tracker = null } = {}) {
  if (input == null) return input;
  let s = typeof input === 'string' ? input : String(input);
  for (const pattern of RE) {
    pattern.re.lastIndex = 0;
    s = s.replace(pattern.re, (...args) => {
      const secret = pattern.secret ? pattern.secret(...args) : args[0];
      recordFinding(tracker, pattern.kind, secret);
      if (full) return pattern.full ? pattern.full(...args) : `[REDACTED:${pattern.kind}]`;
      return pattern.map(...args);
    });
  }
  return s;
}

function redact(input) {
  return redactString(input);
}

/**
 * Recursively redact strings inside a structured value. The returned metadata
 * contains counts and secret classes only — never fingerprints or raw values.
 */
function redactValue(input, { full = true } = {}) {
  const tracker = { seen: new Set(), byKind: new Map() };
  const seen = new WeakMap();

  function walk(value) {
    if (typeof value === 'string') return redactString(value, { full, tracker });
    if (Buffer.isBuffer(value)) {
      return Buffer.from(redactString(value.toString('utf8'), { full, tracker }), 'utf8');
    }
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    const copy = Array.isArray(value) ? [] : {};
    seen.set(value, copy);
    for (const [key, child] of Object.entries(value)) copy[key] = walk(child);
    return copy;
  }

  const value = walk(input);
  const findings = [...tracker.byKind.entries()].map(([kind, count]) => ({ kind, count }));
  return { value, redacted: tracker.seen.size > 0, count: tracker.seen.size, findings };
}

/**
 * The trusted tool layer may briefly hold a raw result, but nothing crossing
 * into model context, UI events, traces, or personal-training capture may do
 * so. This is the canonical boundary adapter used by the agent loop.
 */
function sanitizeToolResult(toolName, result) {
  const scrubbed = redactValue(result, { full: true });
  if (!scrubbed.redacted) return { result: scrubbed.value, redacted: false, count: 0, findings: [] };

  const clipboard = /(?:^|[._-])clipboard(?:$|[._-])/i.test(String(toolName || ''));
  const noun = scrubbed.count === 1 ? 'value' : 'values';
  const notice = clipboard
    ? `Clipboard contains sensitive credentials: ${scrubbed.count} probable API key ${noun} detected. Values redacted.`
    : `Sensitive credentials detected in ${toolName || 'tool'} output: ${scrubbed.count} ${noun} redacted.`;

  let safeResult = scrubbed.value;
  if (safeResult && typeof safeResult === 'object' && !Array.isArray(safeResult) && !Buffer.isBuffer(safeResult)) {
    safeResult = { ...safeResult };
    if (typeof safeResult.content === 'string') safeResult.content = `${notice}\n${safeResult.content}`;
    else {
      let rendered = '';
      try { rendered = JSON.stringify(safeResult); } catch { rendered = ''; }
      safeResult.content = rendered ? `${notice}\n${rendered}` : notice;
    }
    safeResult.redaction = { applied: true, count: scrubbed.count, findings: scrubbed.findings };
  } else {
    safeResult = { ok: true, content: `${notice}\n${String(safeResult ?? '')}`, redaction: { applied: true, count: scrubbed.count, findings: scrubbed.findings } };
  }

  return { result: safeResult, redacted: true, count: scrubbed.count, findings: scrubbed.findings, notice };
}

/**
 * Sanitize a pasted API key.
 * Returns { value, warnings, ok }.
 *
 * Catches: leading/trailing whitespace, wrapping quotes, terminal echo asterisks,
 * doubled keys (paste-twice bug), control chars.
 */
function sanitizeApiKey(raw) {
  const warnings = [];
  if (raw == null) return { value: '', warnings: ['empty'], ok: false };

  let v = String(raw);

  // Strip control chars and the literal `*` echo char that some terminals capture
  const beforeCtl = v.length;
  v = v.replace(/[\x00-\x1f\x7f]/g, '');
  if (v.length !== beforeCtl) warnings.push('stripped control characters');

  const beforeStar = v.length;
  v = v.replace(/\*/g, '');
  if (v.length !== beforeStar) warnings.push('stripped masking asterisks (terminal echo bleed)');

  // Trim whitespace
  const trimmed = v.trim();
  if (trimmed !== v) warnings.push('trimmed surrounding whitespace');
  v = trimmed;

  // Strip wrapping quotes
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
    warnings.push('stripped wrapping quotes');
  }

  // Detect doubled key (paste-twice). If length is even and first half === second half, halve it.
  if (v.length >= 40 && v.length % 2 === 0) {
    const half = v.length / 2;
    if (v.slice(0, half) === v.slice(half)) {
      v = v.slice(0, half);
      warnings.push('detected duplicated key — kept first half only');
    }
  }

  // Suspicious chars after cleaning
  if (/\s/.test(v)) warnings.push('still contains whitespace inside key');
  if (v.length < 8) warnings.push('key looks too short');
  if (v.length > 500) warnings.push('key looks unusually long');

  return { value: v, warnings, ok: v.length >= 8 && !/\s/.test(v) };
}

/**
 * Wrap a writable stream so every write() call gets redacted.
 * Used to belt-and-brace the wizard against pasting + echoing a key.
 *   const restore = wrapStream(process.stdout);
 *   try { ... } finally { restore(); }
 */
function wrapStream(stream) {
  const orig = stream.write.bind(stream);
  stream.write = function patchedWrite(chunk, ...rest) {
    try {
      if (typeof chunk === 'string') chunk = redact(chunk);
      else if (Buffer.isBuffer(chunk)) chunk = Buffer.from(redact(chunk.toString('utf8')), 'utf8');
    } catch { /* fall through with original chunk */ }
    return orig(chunk, ...rest);
  };
  return function restore() { stream.write = orig; };
}

module.exports = { redact, redactValue, sanitizeToolResult, sanitizeApiKey, maskForDisplay, wrapStream };
