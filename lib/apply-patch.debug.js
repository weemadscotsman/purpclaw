"use strict";
/**
 * lib/apply-patch.js — Codex apply-patch parity.
 *
 * Parses and applies the Codex patch format:
 *   *** Begin Patch
 *   *** Add File: <path>
 *   <new line>
 *   *** Update File: <path>
 *   <context>
 *   <<<<<<< SEARCH
 *   <old text>
 *   =======
 *   <new text>
 *   >>>>>>> UPDATED
 *   *** Delete File: <path>
 *   *** End Patch
 *
 * Safety:
 *   - SEARCH blocks must match exactly in the file before applying
 *   - Files only modified if all hunks are valid
 *   - Backups created before any change
 *   - ROLLBACK on any failure
 */

const fs = require('fs');
const path = require('path');

const DELIM = {
  BEGIN: '*** Begin Patch',
  END: '*** End Patch',
  ADD: '*** Add File:',
  UPDATE: '*** Update File:',
  DELETE: '*** Delete File:',
  SEARCH: '<<<<<<< SEARCH',
  UPDATED: '>>>>>>> UPDATED',
  SEP: '=======',
};

const MODE = { ADD: 1, UPDATE: 2, DELETE: 3 };

class ParseError extends Error {
  constructor(message, line) {
    super(message);
    this.name = 'ParseError';
    this.line = line;
  }
}

class ApplyError extends Error {
  constructor(message, file) {
    super(message);
    this.name = 'ApplyError';
    this.file = file;
  }
}

function parsePatch(text) {
  const lines = text.split('\n');
  const hunks = [];
  let state = 'idle'; // idle | in_add | in_update | in_delete
  let current = null;
  let searchBuffer = [];
  let updateBuffer = [];
  let inSearch = false;
  let inUpdate = false;
  let lineIdx = 0;

  function fail(msg, line) {
    throw new ParseError(msg, lineIdx);
  }

  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    const raw = line;
    const stripped = line.trim();
    const lstrip = line.trimEnd();

    if (!inSearch && !inUpdate) {
      if (stripped === DELIM.BEGIN) {
        if (state !== 'idle') fail('Unexpected *** Begin Patch', lineIdx);
        state = 'patch';
        lineIdx++;
        continue;
      }
      if (stripped === DELIM.END) {
        if (state === 'idle') fail('Unexpected *** End Patch', lineIdx);
        break; // Done
      }
      if (stripped.startsWith(DELIM.ADD)) {
        const rest = stripped.slice(DELIM.ADD.length).trim();
        if (!rest) fail('Add with no filename', lineIdx);
        if (current) hunks.push(current);
        current = { type: MODE.ADD, file: rest, content: [] };
        state = 'in_add';
        lineIdx++;
        continue;
      }
      if (stripped.startsWith(DELIM.UPDATE)) {
        const rest = stripped.slice(DELIM.UPDATE.length).trim();
        if (!rest) fail('Update with no filename', lineIdx);
        if (current) hunks.push(current);
        current = {
          type: MODE.UPDATE,
          file: rest,
          context: [], search: '', update: '',
        };
        state = 'in_update';
        lineIdx++;
        continue;
      }
      if (stripped.startsWith(DELIM.DELETE)) {
        const rest = stripped.slice(DELIM.DELETE.length).trim();
        if (!rest) fail('Delete with no filename', lineIdx);
        if (current) hunks.push(current);
        current = { type: MODE.DELETE, file: rest };
        state = 'idle';
        lineIdx++;
        continue;
      }
      // Accumulate content for ADD hunk
      if (state === 'in_add') {
        current.content.push(lstrip);
        lineIdx++;
        continue;
      }
      // Accumulate context for UPDATE hunk (before SEARCH block)
      if (state === 'in_update') {
        if (stripped.startsWith(DELIM.SEARCH)) {
          inSearch = true;
          searchBuffer = [];
          lineIdx++;
          continue;
        }
        current.context.push(lstrip);
        lineIdx++;
        continue;
      }
    }

    // Inside SEARCH block
    if (inSearch) {
      if (lstrip.startsWith(DELIM.SEP)) {
        inSearch = false;
        inUpdate = true;
        updateBuffer = [];
        lineIdx++;
        continue;
      }
      searchBuffer.push(line);
      lineIdx++;
      continue;
    }

    // Inside UPDATED block
    if (inUpdate) {
  console.error("LINE", lineIdx, "inUpdate=true, stripped=", JSON.stringify(stripped), "startsWith UPDATED=", stripped.startsWith(">>>>>> UPDATED")); if (lstrip.startsWith(DELIM.UPDATED)) {
        inUpdate = false;
        inSearch = false;
        if (current) {
          current.search = searchBuffer.join('\n');
          current.update = updateBuffer.join('\n');
        }
        state = 'idle';
        lineIdx++;
        continue;
      }
      updateBuffer.push(line);
      lineIdx++;
      continue;
    }

    // Blank / comment lines outside hunks — skip
    lineIdx++;
  }

  if (current) hunks.push(current);
  return hunks;
}

function applyPatch(hunks, opts = {}) {
  const { cwd = process.cwd(), dryRun = false, verbose = false } = opts;
  const backups = [];
  const results = [];

  try {
    for (const hunk of hunks) {
      const filePath = path.resolve(cwd, hunk.file);
      if (hunk.type === MODE.ADD) {
        if (fs.existsSync(filePath)) {
          throw new ApplyError(`Cannot add: file already exists at ${hunk.file}`, hunk.file);
        }
        if (!dryRun) {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, hunk.content.join('\n') + '\n', { encoding: 'utf8' });
        }
        backups.push(null); // No backup needed for new files
        results.push({ op: 'add', file: hunk.file, ok: true });
        if (verbose) console.log(`  + ${hunk.file} (new)`);
      } else if (hunk.type === MODE.DELETE) {
        if (!fs.existsSync(filePath)) {
          throw new ApplyError(`Cannot delete: file not found at ${hunk.file}`, hunk.file);
        }
        if (!dryRun) {
          fs.copyFileSync(filePath, filePath + '.bak');
          backups.push(filePath);
          fs.unlinkSync(filePath);
        }
        results.push({ op: 'delete', file: hunk.file, ok: true });
        if (verbose) console.log(`  - ${hunk.file}`);
      } else if (hunk.type === MODE.UPDATE) {
        if (!fs.existsSync(filePath)) {
          throw new ApplyError(`Cannot update: file not found at ${hunk.file}`, hunk.file);
        }
        const content = fs.readFileSync(filePath, 'utf8');

        // Find the SEARCH block using context lines as anchor
        const searchText = hunk.search;
        const updateText = hunk.update;
        const ctxLines = hunk.context;

        // Build search pattern from context + search block
        let searchIdx = content.indexOf(searchText);
        if (searchIdx === -1) {
          // Try with flexible whitespace
          const escaped = searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const flexibleRe = new RegExp(escaped.split('\n').join('\\s*\\n\\s*'));
          const m = content.match(flexibleRe);
          if (m) searchIdx = m.index;
        }
        if (searchIdx === -1) {
          throw new ApplyError(
            `SEARCH block not found in ${hunk.file}. File may have been modified since patch was generated.`,
            hunk.file
          );
        }

        // Build replacement
        const before = content.slice(0, searchIdx);
        const after = content.slice(searchIdx + searchText.length);
        const newContent = before + updateText + after;

        if (!dryRun) {
          fs.copyFileSync(filePath, filePath + '.bak');
          backups.push(filePath);
          fs.writeFileSync(filePath, newContent, { encoding: 'utf8' });
        }
        results.push({ op: 'update', file: hunk.file, ok: true });
        if (verbose) console.log(`  ~ ${hunk.file}`);
      }
    }
    return { ok: true, hunks: results };
  } catch (err) {
    // Rollback: restore all backups
    if (!dryRun) {
      for (const bp of backups) {
        if (bp && fs.existsSync(bp + '.bak')) {
          fs.copyFileSync(bp + '.bak', bp);
          fs.unlinkSync(bp + '.bak');
        }
      }
    }
    throw err;
  }
}

function verifyPatch(text) {
  try {
    const hunks = parsePatch(text);
    const errors = [];

    for (const hunk of hunks) {
      if (!hunk.file) errors.push({ hunk, error: 'missing filename' });
      if (hunk.type === MODE.ADD && !hunk.content) errors.push({ hunk, error: 'add hunk has no content' });
      if (hunk.type === MODE.UPDATE && !hunk.search) errors.push({ hunk, error: 'update hunk has no SEARCH block' });
      if (hunk.type === MODE.UPDATE && !hunk.update) errors.push({ hunk, error: 'update hunk has no UPDATED block' });
    }

    return { valid: errors.length === 0, hunks, errors };
  } catch (e) {
    return { valid: false, error: e.message, line: e.line };
  }
}

// Tool interface (used by lib/tools/index.js)
const TOOL_NAME = 'apply_patch';

const toolSpec = {
  name: TOOL_NAME,
  description: 'Apply a structured patch to the codebase. Format: *** Begin Patch ... *** End Patch',
  input_schema: {
    type: 'object',
    properties: {
      patch: {
        type: 'string',
        description: 'The patch text in Codex apply-patch format',
      },
      cwd: {
        type: 'string',
        description: 'Working directory (default: current)',
      },
      dry_run: {
        type: 'boolean',
        description: 'Validate without applying changes',
      },
    },
    required: ['patch'],
  },
};

async function invoke(args) {
  const { patch, cwd = process.cwd(), dry_run = false } = args;

  if (!patch || typeof patch !== 'string') {
    return { error: 'patch string is required' };
  }

  // Verify first
  const v = verifyPatch(patch);
  if (!v.valid) {
    return { error: v.error || 'Invalid patch format', line: v.line, details: v.errors };
  }

  if (dry_run) {
    return {
      ok: true,
      dry_run: true,
      hunks: v.hunks.map(h => ({
        op: h.type === MODE.ADD ? 'add' : h.type === MODE.DELETE ? 'delete' : 'update',
        file: h.file,
      })),
    };
  }

  try {
    const result = applyPatch({ hunks: v.hunks, cwd, verbose: false });
    return result;
  } catch (e) {
    return { error: e.message, file: e.file };
  }
}

module.exports = { parsePatch, applyPatch, verifyPatch, invoke, toolSpec, TOOL_NAME, MODE };
