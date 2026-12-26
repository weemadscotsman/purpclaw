'use strict';

/**
 * lib/soul-memory.js
 * ══════════════════════════════════════════════════════
 * PurpClaw Soul Memory contract — the high-signal context
 * files that get loaded into every prompt.
 *
 * Per PURPCLAW_INTEGRATION_MANIFEST.md §8 "Memory contract":
 *   USER.md    = HUMAN CONTRACT (durable human facts, ~1375 chars per spec)
 *   MEMORY.md  = HOT OPERATING CONTEXT (~2200 chars per spec)
 *   Checkpoint DB = exact resumable execution state
 *   Event Spine   = immutable history
 *   Skills        = reusable procedures
 *   Cryosleep     = whole-runtime snapshot
 *   Driver Registry = application-control knowledge
 *   Provider Benchmarks = model-routing knowledge
 *
 * "These stores MUST NOT collapse into one another."
 *
 * This module enforces the size + contract on the two top-level files
 * and provides a CLI surface for view/edit.
 *
 * Runtime semantic memory (episodic/semantic) lives in lib/memory-*.js
 * and the memory_matrix_v2 service. This module is the static context —
 * loaded into every prompt, never auto-modified.
 */

const fs = require('fs');
const path = require('path');

const PURP_DIR = path.resolve(__dirname, '..');
const USER_FILE = path.join(PURP_DIR, 'USER.md');
const MEMORY_FILE = path.join(PURP_DIR, 'MEMORY.md');

// Recommended size limits per the canonical spec
const USER_MAX_CHARS = 4000;     // 1375 chars is the spec target; allow some headroom
const MEMORY_MAX_CHARS = 3000;   // 2200 chars is the spec target
const USER_MIN_CHARS = 200;      // must be non-trivial
const MEMORY_MIN_CHARS = 100;

/**
 * Read both files. Returns the canonical contract view.
 */
function readContracts() {
  const user = safeRead(USER_FILE);
  const memory = safeRead(MEMORY_FILE);
  return {
    user: { path: 'USER.md', content: user.content, chars: user.chars, exists: user.exists, mtime: user.mtime },
    memory: { path: 'MEMORY.md', content: memory.content, chars: memory.chars, exists: memory.exists, mtime: memory.mtime },
  };
}

function safeRead(file) {
  try {
    if (!fs.existsSync(file)) return { content: '', chars: 0, exists: false, mtime: null };
    const stat = fs.statSync(file);
    const content = fs.readFileSync(file, 'utf8');
    return { content, chars: content.length, exists: true, mtime: stat.mtime };
  } catch (e) {
    return { content: '', chars: 0, exists: false, mtime: null, error: e.message };
  }
}

/**
 * Validate the contracts. Returns { ok, issues: [{ file, severity, message }] }.
 * Severity: 'error' = contract violated; 'warn' = approaching limit.
 */
function validateContracts() {
  const { user, memory } = readContracts();
  const issues = [];

  if (!user.exists) {
    issues.push({ file: 'USER.md', severity: 'error', message: 'USER.md does not exist' });
  } else {
    if (user.chars < USER_MIN_CHARS) {
      issues.push({ file: 'USER.md', severity: 'error', message: `USER.md is only ${user.chars} chars (min ${USER_MIN_CHARS})` });
    } else if (user.chars > USER_MAX_CHARS) {
      issues.push({ file: 'USER.md', severity: 'warn', message: `USER.md is ${user.chars} chars (max recommended ${USER_MAX_CHARS})` });
    }
  }

  if (!memory.exists) {
    issues.push({ file: 'MEMORY.md', severity: 'error', message: 'MEMORY.md does not exist' });
  } else {
    if (memory.chars < MEMORY_MIN_CHARS) {
      issues.push({ file: 'MEMORY.md', severity: 'error', message: `MEMORY.md is only ${memory.chars} chars (min ${MEMORY_MIN_CHARS})` });
    } else if (memory.chars > MEMORY_MAX_CHARS) {
      issues.push({ file: 'MEMORY.md', severity: 'warn', message: `MEMORY.md is ${memory.chars} chars (max recommended ${MEMORY_MAX_CHARS})` });
    }
  }

  const ok = !issues.some(i => i.severity === 'error');
  return { ok, issues, user, memory };
}

/**
 * Update a contract file. Caller is responsible for not over-writing
 * a file that has grown since the last read (TOCTOU guard).
 */
function updateContract(file, content, expectedMtime) {
  const abs = file === 'USER.md' ? USER_FILE : file === 'MEMORY.md' ? MEMORY_FILE : null;
  if (!abs) throw new Error(`Unknown contract file: ${file}`);

  // TOCTOU guard: if caller passed expectedMtime, verify before writing
  if (expectedMtime) {
    const current = safeRead(abs);
    if (current.exists && current.mtime && current.mtime !== expectedMtime) {
      throw new Error(`File ${file} was modified since read (expected mtime ${expectedMtime}, got ${current.mtime})`);
    }
  }

  // Validate size limits before writing
  const maxChars = file === 'USER.md' ? USER_MAX_CHARS : MEMORY_MAX_CHARS;
  if (content.length > maxChars) {
    throw new Error(`Content exceeds max ${maxChars} chars for ${file} (got ${content.length})`);
  }

  fs.writeFileSync(abs, content, 'utf8');
  return safeRead(abs);
}

/**
 * Build the prompt-injection block that includes both contracts.
 * This is what gets prepended to every LLM prompt per the contract.
 */
function buildPromptContext(opts = {}) {
  const { user, memory } = readContracts();
  const includeUser = opts.includeUser !== false;
  const includeMemory = opts.includeMemory !== false;
  const maxChars = opts.maxChars || 6000; // hard cap on combined size

  let ctx = '';
  if (includeUser && user.exists) {
    ctx += `<!-- USER.md (stable human contract) -->\n${user.content}\n<!-- end USER.md -->\n\n`;
  }
  if (includeMemory && memory.exists) {
    ctx += `<!-- MEMORY.md (hot operating context) -->\n${memory.content}\n<!-- end MEMORY.md -->\n\n`;
  }
  if (ctx.length > maxChars) {
    // Truncate with a marker — caller should accept this
    ctx = ctx.slice(0, maxChars) + `\n<!-- (truncated at ${maxChars} chars) -->\n`;
  }
  return ctx;
}

/**
 * Format a validation result for CLI output.
 */
function formatResult(result) {
  const lines = [];
  lines.push('');
  lines.push('  \x1b[36m\x1b[1mSOUL MEMORY CONTRACT — Validation\x1b[0m');
  lines.push('');
  const fmtFile = (f) => {
    if (!f.exists) return '  ✗  (missing)';
    const sizeColor = f.chars > (f.path === 'USER.md' ? USER_MAX_CHARS : MEMORY_MAX_CHARS) ? '\x1b[33m' : '\x1b[32m';
    return `  ✓  ${f.chars} chars`;
  };
  lines.push(`  \x1b[1mUSER.md\x1b[0m     ${fmtFile(result.user)}`);
  if (result.user.exists) {
    const firstLine = result.user.content.split('\n').find(l => l.trim() && !l.startsWith('#')) || '';
    lines.push(`         ${firstLine.slice(0, 60)}${firstLine.length > 60 ? '…' : ''}`);
  }
  lines.push('');
  lines.push(`  \x1b[1mMEMORY.md\x1b[0m   ${fmtFile(result.memory)}`);
  if (result.memory.exists) {
    const firstLine = result.memory.content.split('\n').find(l => l.trim() && !l.startsWith('#')) || '';
    lines.push(`         ${firstLine.slice(0, 60)}${firstLine.length > 60 ? '…' : ''}`);
  }
  if (result.issues.length > 0) {
    lines.push('');
    for (const issue of result.issues) {
      const color = issue.severity === 'error' ? '\x1b[31m' : '\x1b[33m';
      const symbol = issue.severity === 'error' ? '✗' : '~';
      lines.push(`  ${color}${symbol} ${issue.file}: ${issue.message}\x1b[0m`);
    }
  } else {
    lines.push('');
    lines.push('  \x1b[32m\x1b[1mCONTRACT: VALID\x1b[0m');
  }
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  USER_FILE, MEMORY_FILE,
  USER_MAX_CHARS, MEMORY_MAX_CHARS,
  USER_MIN_CHARS, MEMORY_MIN_CHARS,
  readContracts, validateContracts, updateContract, buildPromptContext, formatResult,
};
