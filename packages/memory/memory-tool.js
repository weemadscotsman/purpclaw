'use strict';

/**
 * packages/memory/memory-tool.js — Persistent curated memory
 *
 * Ports Hermes tools/memory_tool.py (~1258 lines)
 *
 * Two stores:
 *   - MEMORY.md: agent's personal notes (environment facts, project conventions, tool quirks)
 *   - USER.md: what the agent knows about the user (preferences, communication style, expectations)
 *
 * Both injected as frozen snapshot at session start.
 * Mid-session writes persist to disk immediately but do NOT change the snapshot.
 * Snapshot refreshes on next session.
 *
 * Entry delimiter: § (section sign). Entries are multiline.
 * Character limits: memory=2200, user=1375 (not tokens — char counts are model-independent).
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const PURP_DIR  = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const MEM_DIR   = path.join(PURP_DIR, 'memories');
const MEMORY_FILE = path.join(MEM_DIR, 'MEMORY.md');
const USER_FILE   = path.join(MEM_DIR, 'USER.md');

const MEMORY_BLOCK_HEADERS = {
  memory: 'MEMORY (your personal notes)',
  user:   'USER PROFILE (who the user is)',
};

const ENTRY_DELIMITER = '\n§\n';

const MEMORY_CHAR_LIMIT = 2200;
const USER_CHAR_LIMIT   = 1375;

// ── File locking (Windows + Unix) ─────────────────────────────────────────────

function acquireLock(filePath, timeoutMs = 5000) {
  const lockPath = filePath + '.lock';
  const start    = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { mode: 0o644 });
      return true;
    } catch (e) {
      if (e.code !== 'EACCES' && e.code !== 'EEXIST') throw e;
      // Wait 50ms before retry
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      // sync version - just try again
      try { require('fs').unlinkSync(lockPath); } catch {}
    }
  }
  return false;
}

function releaseLock(filePath) {
  try { fs.unlinkSync(filePath + '.lock'); } catch {}
}

// ── Threat scan ────────────────────────────────────────────────────────────────

/**
 * Lightweight scan for injection/exfil patterns in memory content.
 * Returns error string if blocked, null if clean.
 */
function scanMemoryContent(content) {
  // Basic injection detection: look for common exfil patterns
  // This is a simplified version — the real one reads threat_patterns.py
  const dangerous = [
    { pattern: /__import__\s*\(/,             msg: 'Python import injection' },
    { pattern: /<script[^>]*>/i,              msg: 'HTML script tag injection' },
    { pattern: /javascript\s*:/i,              msg: 'JavaScript URI injection' },
    { pattern: /data\s*:\s*text\/html/i,     msg: 'Data URI HTML injection' },
    { pattern: /\{\{\s*[^}]+\}\}/,             msg: 'Template literal injection (handlebars/jinja pattern)' },
    { pattern: /\$\{[^}]+\$\{/,               msg: 'Nested template literal injection' },
  ];
  for (const { pattern, msg } of dangerous) {
    if (pattern.test(content)) return `Content blocked: ${msg}`;
  }
  return null;
}

// ── Drift detection ────────────────────────────────────────────────────────────

function detectDrift(filePath, entries, delimiter) {
  if (!fs.existsSync(filePath)) return null; // no drift, file doesn't exist
  try {
    const diskContent = fs.readFileSync(filePath, 'utf8');
    const expected   = entries.join(delimiter);
    if (diskContent !== expected) return diskContent;
    return null;
  } catch { return null; }
}

function takeDriftBackup(diskContent) {
  if (!fs.existsSync(MEM_DIR)) fs.mkdirSync(MEM_DIR, { recursive: true });
  const bak = `${MEM_DIR}/drift-${Date.now()}.bak`;
  fs.writeFileSync(bak, diskContent, { mode: 0o600 });
  return bak;
}

// ── Parse / Serialize ──────────────────────────────────────────────────────────

function parseEntries(content) {
  if (!content || !content.trim()) return [];
  return content.split(ENTRY_DELIMITER).map(s => s.trim()).filter(Boolean);
}

function serializeEntries(entries) {
  if (!entries.length) return '';
  return entries.join(ENTRY_DELIMITER) + '\n';
}

// ── System prompt block ───────────────────────────────────────────────────────

function renderBlock(storeName, entries) {
  const header = MEMORY_BLOCK_HEADERS[storeName] || storeName.toUpperCase();
  if (!entries || !entries.length) {
    return `${header} [empty]\n\n`;
  }
  return `${header} [${entries.length} entries]\n\n${entries.join('\n')}\n`;
}

// ── MemoryStore ────────────────────────────────────────────────────────────────

class MemoryStore {
  constructor(opts = {}) {
    this.memory_entries = [];
    this.user_entries    = [];
    this.memory_char_limit = opts.memory_char_limit || MEMORY_CHAR_LIMIT;
    this.user_char_limit   = opts.user_char_limit   || USER_CHAR_LIMIT;
    // Frozen snapshot for system prompt — set at load time
    this._snapshot = { memory: '', user: '' };
    this._consolidation_failures = 0;
    this._MAX_FAILURES_PER_TURN  = 3;
    this._loaded = false;
  }

  resetConsolidationFailures() {
    this._consolidation_failures = 0;
  }

  _consolidationFailure(response) {
    this._consolidation_failures++;
    if (this._consolidation_failures <= this._MAX_FAILURES_PER_TURN) return response;
    return {
      success: false,
      done:    true,
      error:   `Memory consolidation failed ${this._consolidation_failures} times this turn. Stop retrying memory calls — continue with your reply. The fact can be saved in the next turn.`,
    };
  }

  // ── Load / Save ──────────────────────────────────────────────────────────────

  load() {
    if (!fs.existsSync(MEM_DIR)) fs.mkdirSync(MEM_DIR, { recursive: true });

    if (fs.existsSync(MEMORY_FILE)) {
      try {
        this.memory_entries = parseEntries(fs.readFileSync(MEMORY_FILE, 'utf8'));
      } catch { this.memory_entries = []; }
    }

    if (fs.existsSync(USER_FILE)) {
      try {
        this.user_entries = parseEntries(fs.readFileSync(USER_FILE, 'utf8'));
      } catch { this.user_entries = []; }
    }

    this._snapshot = {
      memory: renderBlock('memory', this.memory_entries),
      user:   renderBlock('user',   this.user_entries),
    };
    this._loaded = true;
    return this;
  }

  save(storeName) {
    const filePath = storeName === 'memory' ? MEMORY_FILE : USER_FILE;
    const entries  = storeName === 'memory' ? this.memory_entries : this.user_entries;
    const limit    = storeName === 'memory' ? this.memory_char_limit : this.user_char_limit;
    const delimiter = ENTRY_DELIMITER;

    // Drift check
    const drift = detectDrift(filePath, entries, delimiter);
    if (drift !== null) {
      const bak = takeDriftBackup(drift);
      return {
        success: false,
        error:   `Refusing to write ${path.basename(filePath)}: file on disk has content that wouldn't round-trip through the memory tool (likely edited manually or by another session). A snapshot was saved to ${bak}. Integrate the missing content first, then retry.`,
        drift_backup: bak,
      };
    }

    try {
      if (!fs.existsSync(MEM_DIR)) fs.mkdirSync(MEM_DIR, { recursive: true });
      fs.writeFileSync(filePath, serializeEntries(entries), { mode: 0o600 });
      return { success: true, saved: entries.length };
    } catch (e) {
      return { success: false, error: `Write failed: ${e.message}` };
    }
  }

  // ── Operations ──────────────────────────────────────────────────────────────

  add(storeName, content) {
    const limit = storeName === 'memory' ? this.memory_char_limit : this.user_char_limit;
    if (content.length > limit) {
      return {
        success: false,
        error:   `Entry too long: ${content.length} chars (limit ${limit}). Truncate and retry.`,
      };
    }

    const threat = scanMemoryContent(content);
    if (threat) {
      return { success: false, error: `Content blocked: ${threat}` };
    }

    if (storeName === 'memory') this.memory_entries.push(content);
    else this.user_entries.push(content);

    const saved = this.save(storeName);
    if (!saved.success) {
      // Rollback
      if (storeName === 'memory') this.memory_entries.pop();
      else this.user_entries.pop();
      return saved;
    }

    return { success: true, entries: storeName === 'memory' ? this.memory_entries.length : this.user_entries.length };
  }

  replace(storeName, oldSubstring, newContent) {
    const limit = storeName === 'memory' ? this.memory_char_limit : this.user_char_limit;
    if (newContent.length > limit) {
      return { success: false, error: `Replacement too long: ${newContent.length} chars (limit ${limit})` };
    }
    const threat = scanMemoryContent(newContent);
    if (threat) {
      return { success: false, error: `Content blocked: ${threat}` };
    }

    const entries = storeName === 'memory' ? this.memory_entries : this.user_entries;
    const idx = entries.findIndex(e => e.includes(oldSubstring));
    if (idx === -1) {
      return { success: false, error: `No entry found containing: "${oldSubstring}"` };
    }

    const oldContent = entries[idx];
    entries[idx] = newContent;
    const saved = this.save(storeName);
    if (!saved.success) {
      entries[idx] = oldContent; // rollback
      return saved;
    }
    return { success: true, updated: idx };
  }

  remove(storeName, substring) {
    const entries = storeName === 'memory' ? this.memory_entries : this.user_entries;
    const idx = entries.findIndex(e => e.includes(substring));
    if (idx === -1) {
      return { success: false, error: `No entry found containing: "${substring}"` };
    }
    const removed = entries.splice(idx, 1)[0];
    const saved = this.save(storeName);
    if (!saved.success) {
      entries.splice(idx, 0, removed); // rollback
      return saved;
    }
    return { success: true, removed: removed.substring(0, 60) };
  }

  // ── Read state ──────────────────────────────────────────────────────────────

  getLive(storeName) {
    const entries = storeName === 'memory' ? this.memory_entries : this.user_entries;
    return {
      entries,
      count:  entries.length,
      char_count: entries.join(ENTRY_DELIMITER).length,
      limit:  storeName === 'memory' ? this.memory_char_limit : this.user_char_limit,
    };
  }

  getSnapshot() {
    return { ...this._snapshot };
  }

  getSystemPromptBlocks() {
    return [this._snapshot.memory, this._snapshot.user].filter(Boolean).join('\n');
  }

  // ── CLI helpers ─────────────────────────────────────────────────────────────

  list(storeName) {
    const entries = storeName === 'memory' ? this.memory_entries : this.user_entries;
    console.log(`\n${MEMORY_BLOCK_HEADERS[storeName]} (${entries.length} entries, limit ${storeName === 'memory' ? this.memory_char_limit : this.user_char_limit} chars/entry):\n`);
    entries.forEach((e, i) => {
      const preview = e.length > 80 ? e.substring(0, 80) + '...' : e;
      console.log(`  ${i + 1}. ${preview.replace(/\n/g, ' | ')}`);
    });
    console.log('');
  }
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function cliMemory(args) {
  const store = new MemoryStore().load();
  const sub   = args[0] || 'list';

  if (sub === 'list' || sub === 'ls') {
    store.list('memory');
    store.list('user');
    return;
  }

  if (sub === 'add') {
    const content = args.slice(1).join(' ');
    if (!content) { console.log('\nUsage: purpclaw memory add <content>\n'); return; }
    const r = store.add('memory', content);
    if (r.success) console.log(`\n✅ Added (${r.entries} total entries)\n`);
    else console.log(`\n❌ ${r.error}\n`);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    const sub2 = args.slice(1).join(' ');
    if (!sub2) { console.log('\nUsage: purpclaw memory remove <substring>\n'); return; }
    const r = store.remove('memory', sub2);
    if (r.success) console.log(`\n✅ Removed: "${r.removed}"\n`);
    else console.log(`\n❌ ${r.error}\n`);
    return;
  }

  store.list('memory');
  console.log('Usage: purpclaw memory list|add <content>|remove <substring>\n');
}

module.exports = {
  MemoryStore,
  cliMemory,
  scanMemoryContent,
  MEMORY_FILE,
  USER_FILE,
  MEM_DIR,
  ENTRY_DELIMITER,
  MEMORY_BLOCK_HEADERS,
};
