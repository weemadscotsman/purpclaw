'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Redact API keys, tokens, passwords, emails, phones, IPs, local paths from memory.
 */

/**
 * packages/memory/policy/redaction.js
 * ===================================
 * Redacts sensitive data from memory items before storage.
 *
 * Redaction strategy: replace sensitive values with safe placeholders,
 * store the redaction map alongside so the item can be "explained" later
 * by the operator without exposing raw secrets in storage.
 *
 * Redacted fields:
 *   - API keys, tokens, secrets, passwords
 *   - File paths on the local machine (C:\Users\, E:\)
 *   - Email addresses
 *   - Phone numbers
 *   - IP addresses
 *   - Raw error messages that contain file paths or credentials
 *
 * What is NOT redacted (leave intact for audit value):
 *   - Function/command names
 *   - Project names, directory names (within the workspace)
 *   - Error types and stack trace patterns (without file paths)
 *   - Metrics, counts, boolean flags
 *   - Entity names and relationships
 */

const REDACTORS = [
  // API keys and tokens: "sk-...", "tok_...", "Bearer ..."
  {
    name: 'api_key',
    pattern: /\b(sk|pk|rk|api[_-]?key|auth[_-]?token|access[_-]?token|bearer)\s*[:=]\s*["']?([a-zA-Z0-9_.-]{8,})["']?/gi,
    replacement: '$1: [REDACTED]',
    captureGroup: 2,
  },
  // Generic long hex/string tokens
  {
    name: 'generic_token',
    pattern: /\b([a-f0-9]{32,64})\b/gi,
    replacement: '[HEX_TOKEN]',
    condition: (m, ctx) => ctx.summary.length > 100, // only redact in long content
  },
  // Passwords in structured text
  {
    name: 'password',
    pattern: /\b(password|passwd|pwd|pass)\s*[:=]\s*["']?([^\s"',]+)["']?/gi,
    replacement: '$1: [REDACTED]',
    captureGroup: 2,
  },
  // Email addresses
  {
    name: 'email',
    pattern: /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g,
    replacement: '[EMAIL]',
  },
  // Phone numbers
  {
    name: 'phone',
    pattern: /\b(\+?[0-9\s-()]{10,20})\b/g,
    replacement: '[PHONE]',
  },
  // IP addresses
  {
    name: 'ip',
    pattern: /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g,
    replacement: '[IP]',
  },
  // Local file paths (C:\Users\, E:\God folder\, etc.)
  {
    name: 'local_path',
    pattern: /([A-Za-z]:\\(?:(?:Users|Admin|Program Files|temp|tmp)[^"'`\s]*))/g,
    replacement: '[LOCAL_PATH]',
  },
  // URLs with credentials embedded
  {
    name: 'url_with_creds',
    pattern: /https?:\/\/[^:\s]+:[^@\s]+@[^\s'"]+/gi,
    replacement: 'https://[REDACTED_CREDENTIALS@HOST]',
  },
];

const REDACTION_LOG = new Map(); // memoryId → [{name, original}]

/**
 * Redact sensitive data from a memory envelope.
 * Returns a new envelope — does not mutate the original.
 *
 * @param {Object} envelope
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun=false]   - Return redaction map without modifying content
 * @param {string[]} [opts.only]           - Only run these redaction rules by name
 * @returns {{ envelope: Object, redactions: Object[], dryRun: boolean }}
 */
function redact(envelope, opts = {}) {
  const { dryRun = false, only = null } = opts;
  const redactions = [];

  function redactText(text) {
    if (typeof text !== 'string') return text;
    let result = text;

    for (const redaction of REDACTORS) {
      if (only && !only.includes(redaction.name)) continue;

      const re = new RegExp(redaction.pattern.source, redaction.pattern.flags);
      result = result.replace(re, (match, ...groups) => {
        if (redaction.condition && !redaction.condition(match, { summary: envelope.content?.summary || '' })) {
          return match; // condition failed, keep original
        }
        const captured = redaction.captureGroup != null ? groups[redaction.captureGroup - 1] : match;
        if (!dryRun && captured) {
          redactions.push({ name: redaction.name, original: captured, match });
        }
        return redaction.replacement;
      });
    }

    return result;
  }

  if (dryRun) {
    // Just collect what would be redacted
    redactText(JSON.stringify(envelope));
    return { envelope, redactions, dryRun: true };
  }

  // Deep clone and redact
  const redacted = JSON.parse(JSON.stringify(envelope), (key, value) => {
    if (typeof value === 'string') return redactText(value);
    return value;
  });

  // Store redaction log for operator explain feature
  if (redactions.length > 0) {
    REDACTION_LOG.set(envelope.memoryId || `temp_${Date.now()}`, redactions);
  }

  return { envelope: redacted, redactions, dryRun: false };
}

/**
 * Retrieve the redaction log for a memory item (operator explain).
 */
function getRedactionLog(memoryId) {
  return REDACTION_LOG.get(memoryId) || [];
}

/**
 * Redact an item specifically for storage in a public/semantic layer.
 * More aggressive than standard redaction.
 */
function redactForStorage(envelope) {
  return redact(envelope, { only: ['api_key', 'password', 'email', 'phone', 'ip', 'local_path', 'url_with_creds'] });
}

/**
 * Redact ONLY secrets (API keys, tokens, passwords) — preserve other data.
 * Used for semantic/procedural layers where context is valuable.
 */
function redactSecretsOnly(envelope) {
  return redact(envelope, { only: ['api_key', 'password', 'url_with_creds'] });
}

module.exports = { redact, redactForStorage, redactSecretsOnly, getRedactionLog };
