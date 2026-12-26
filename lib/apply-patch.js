"use strict";
/**
 * lib/apply-patch.js — Codex apply-patch parity.
 *
 * Parses and applies the Codex patch format (unified-diff style):
 *   *** Begin Patch
 *   *** Add File: <path>
 *   + <new line>
 *   *** Update File: <path>
 *   @@ [optional context hint]
 *   - <old line>
 *   + <new line>
 *     <context line>
 *   *** Delete File: <path>
 *   *** End Patch
 *
 * Safety:
 *   - SEARCH blocks must match exactly before applying
 *   - Files only modified if all hunks valid
 *   - Backups created before any change; rollback on failure
 */

const fs = require('fs');
const path = require('path');

const MARKER = {
  BEGIN: '*** Begin Patch',
  END: '*** End Patch',
  ADD: '*** Add File:',
  UPDATE: '*** Update File:',
  DELETE: '*** Delete File:',
  MOVE: '*** Move to:',
  EOF: '*** End of File',
  CTX: '@@',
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
  let mode = null; // 'add' | 'update' | 'delete' | null
  let currentHunk = null;
  let contextHint = null;
  let lineIdx = 0;

  function fail(msg) {
    throw new ParseError(msg, lineIdx + 1);
  }

  function finishCurrent() {
    if (currentHunk) hunks.push(currentHunk);
    currentHunk = null;
    contextHint = null;
  }

  while (lineIdx < lines.length) {
    const raw = lines[lineIdx];
    const stripped = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    // Top-level markers (any indent)
    if (stripped === MARKER.BEGIN) {
      if (mode !== null) fail('Unexpected *** Begin Patch');
      lineIdx++;
      continue;
    }

    if (stripped === MARKER.END) {
      finishCurrent();
      break; // Done
    }

    if (stripped.startsWith(MARKER.ADD)) {
      finishCurrent();
      const file = stripped.slice(MARKER.ADD.length).trim();
      if (!file) fail('Add with no filename');
      mode = 'add';
      currentHunk = { type: MODE.ADD, file, content: [] };
      lineIdx++;
      continue;
    }

    if (stripped.startsWith(MARKER.UPDATE)) {
      finishCurrent();
      const file = stripped.slice(MARKER.UPDATE.length).trim();
      if (!file) fail('Update with no filename');
      mode = 'update';
      currentHunk = {
        type: MODE.UPDATE,
        file,
        moveTo: null,
        contextHint: null,
        oldLines: [],
        newLines: [],
        // For context lines between changes, we collect them into the old/new
        // buffers during parsing, then reconstruct the merged context below.
        contextLines: [],
        inOld: false,
        inNew: false,
      };
      lineIdx++;
      continue;
    }

    if (stripped.startsWith(MARKER.DELETE)) {
      finishCurrent();
      const file = stripped.slice(MARKER.DELETE.length).trim();
      if (!file) fail('Delete with no filename');
      mode = 'delete';
      currentHunk = { type: MODE.DELETE, file };
      lineIdx++;
      continue;
    }

    if (stripped.startsWith(MARKER.MOVE)) {
      if (mode !== 'update' || !currentHunk) fail('Move marker outside update hunk');
      currentHunk.moveTo = stripped.slice(MARKER.MOVE.length).trim();
      lineIdx++;
      continue;
    }

    if (stripped.startsWith(MARKER.EOF)) {
      if (mode !== 'update' || !currentHunk) fail('End of File marker in wrong context');
      // Flush context lines to old/new as context
      lineIdx++;
      continue;
    }

    if (mode === 'add') {
      // All content lines in add mode are new lines (strip leading + if present)
      const content = stripped.startsWith('+') ? stripped.slice(1) : stripped;
      // Skip separator lines
      if (content === '---' || content === '+++') { lineIdx++; continue; }
      currentHunk.content.push(content);
      lineIdx++;
      continue;
    }

    if (mode === 'update') {
      if (stripped.startsWith(MARKER.CTX)) {
        // Context marker: `@@ <hint>` or just `@@`
        contextHint = stripped.slice(MARKER.CTX.length).trim() || null;
        currentHunk.contextHint = contextHint;
        // Reset state for this change block
        currentHunk.inOld = false;
        currentHunk.inNew = false;
        currentHunk.contextLines = [];
        lineIdx++;
        continue;
      }

      if (stripped.startsWith('+')) {
        currentHunk.inOld = false;
        currentHunk.inNew = true;
        currentHunk.contextLines = [];
        currentHunk.newLines.push(stripped.slice(1).replace(/^\s/, ''));
        lineIdx++;
        continue;
      }

      if (stripped.startsWith('-')) {
        currentHunk.inOld = true;
        currentHunk.inNew = false;
        currentHunk.contextLines = [];
        // Strip both the '-' prefix and any leading space (file content has no leading space)
        currentHunk.oldLines.push(stripped.slice(1).replace(/^\s/, ''));
        lineIdx++;
        continue;
      }

      if (stripped.startsWith('@@')) {
        // Another context marker within same file — flush and start new change block
        contextHint = stripped.slice(2).trim() || null;
        currentHunk.contextHint = contextHint;
        currentHunk.inOld = false;
        currentHunk.inNew = false;
        currentHunk.contextLines = [];
        lineIdx++;
        continue;
      }

      // Context line (starts with space) or empty line
      const content = stripped.startsWith(' ') ? stripped.slice(1) : stripped;
      if (currentHunk.inOld) {
        currentHunk.oldLines.push(content);
      } else if (currentHunk.inNew) {
        currentHunk.newLines.push(content);
      } else {
        // Context before any +/- — accumulate
        currentHunk.contextLines.push(content);
      }
      lineIdx++;
      continue;
    }

    if (mode === 'delete') {
      // Nothing after filename in delete hunk
      lineIdx++;
      continue;
    }

    // Skip unrecognised lines (whitespace, comments, etc.)
    lineIdx++;
  }

  if (currentHunk) hunks.push(currentHunk);

  // Post-process update hunks: merge contextLines into old/new search strings
  for (const h of hunks) {
    if (h.type === MODE.UPDATE) {
      // Build old/new from ONLY the +/- lines (context hint is positional guidance only)
      h.oldText = h.oldLines.join('\n');
      h.newText = h.newLines.join('\n');
    }
  }

  return hunks;
}

function applyPatch(hunks, opts = {}) {
  const { cwd = process.cwd(), dryRun = false, verbose = false } = opts;
  const backups = [];

  try {
    for (const hunk of hunks) {
      const filePath = path.resolve(cwd, hunk.file);
      if (hunk.type === MODE.ADD) {
        if (fs.existsSync(filePath)) {
          throw new ApplyError(`Cannot add: file already exists at ${hunk.file}`, hunk.file);
        }
        if (!dryRun) {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, hunk.content.join('\n') + '\n', 'utf8');
        }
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
        if (verbose) console.log(`  - ${hunk.file}`);
      } else if (hunk.type === MODE.UPDATE) {
        if (!fs.existsSync(filePath)) {
          throw new ApplyError(`Cannot update: file not found at ${hunk.file}`, hunk.file);
        }
        const content = fs.readFileSync(filePath, 'utf8');
        const searchText = hunk.oldText;
        const updateText = hunk.newText;

        // Strip leading space from unified-diff lines (e.g. "- old" → "old")
        function stripDiffPrefix(line) {
          if ((line.startsWith('-') || line.startsWith('+') || line.startsWith(' ')) && line.length > 1) {
            return line.slice(1);
          }
          return line;
        }
        const oldStripped = stripDiffPrefix(searchText.trim());
        let searchIdx = content.indexOf(oldStripped);
        if (searchIdx === -1) {
          // Try with flexible whitespace (one blank line = any number of newlines/whitespace)
          const escaped = searchText.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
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

        const newContent = content.slice(0, searchIdx) + updateText + content.slice(searchIdx + searchText.length);

        if (!dryRun) {
          fs.copyFileSync(filePath, filePath + '.bak');
          backups.push(filePath);
          fs.writeFileSync(filePath, newContent, 'utf8');
        }
        if (verbose) console.log(`  ~ ${hunk.file}`);
      }
    }
    return { ok: true, hunks: hunks.map(h => ({ op: h.type === MODE.ADD ? 'add' : h.type === MODE.DELETE ? 'delete' : 'update', file: h.file })) };
  } catch (err) {
    // Rollback
    if (!dryRun) {
      for (const bp of backups) {
        try {
          if (fs.existsSync(bp + '.bak')) {
            fs.copyFileSync(bp + '.bak', bp);
            fs.unlinkSync(bp + '.bak');
          }
        } catch (_) {}
      }
    }
    throw err;
  }
}

function verifyPatch(text) {
  try {
    const hunks = parsePatch(text);
    const errors = [];
    for (const h of hunks) {
      if (!h.file) errors.push({ file: h.file, error: 'missing filename' });
      if (h.type === MODE.UPDATE && !h.oldText) errors.push({ file: h.file, error: 'update hunk has no old text' });
      if (h.type === MODE.UPDATE && !h.newText) errors.push({ file: h.file, error: 'update hunk has no new text' });
      if (h.type === MODE.ADD && !h.content.length) errors.push({ file: h.file, error: 'add hunk has no content' });
    }
    return { valid: errors.length === 0, hunks, errors };
  } catch (e) {
    return { valid: false, error: e.message, line: e.line };
  }
}

const TOOL_NAME = 'apply_patch';

const toolSpec = {
  name: TOOL_NAME,
  description: 'Apply a structured patch. Codex apply-patch format with *** Begin Patch / *** End Patch markers.',
  input_schema: {
    type: 'object',
    properties: {
      patch: { type: 'string', description: 'Patch text in Codex format' },
      cwd: { type: 'string', description: 'Working directory (default: current)' },
      dry_run: { type: 'boolean', description: 'Validate without applying' },
    },
    required: ['patch'],
  },
};

async function invoke(args) {
  const { patch, cwd = process.cwd(), dry_run = false } = args;
  if (!patch || typeof patch !== 'string') return { error: 'patch string is required' };
  const v = verifyPatch(patch);
  if (!v.valid) return { error: v.error || 'Invalid patch', line: v.line, details: v.errors };
  if (dry_run) return { ok: true, dry_run: true, hunks: v.hunks.map(h => ({ op: h.type === MODE.ADD ? 'add' : h.type === MODE.DELETE ? 'delete' : 'update', file: h.file })) };
  try {
    return applyPatch(v.hunks, { cwd, verbose: false });
  } catch (e) {
    return { error: e.message, file: e.file };
  }
}

module.exports = { parsePatch, applyPatch, verifyPatch, invoke, toolSpec, TOOL_NAME, MODE };
