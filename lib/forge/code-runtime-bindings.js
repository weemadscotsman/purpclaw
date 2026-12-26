'use strict';

/**
 * lib/forge/code-runtime-bindings.js
 * ══════════════════════════════════════════════════════════════
 * PurpClaw tool bindings for the Code Runtime.
 *
 * Maps PurpClaw's existing file tools (`read_file`, `write_file`, `edit_file`,
 * `glob`, `grep`, `run_command`) into a single `tools` namespace the model
 * can call from inside a program.
 *
 * Each binding takes a `CodeJsonValue` arg (validated lossless JSON in the
 * runtime) and returns a `CodeJsonValue` (also validated). The runtime
 * enforces lossless-JSON at the seam — this module just shapes the values.
 *
 * Bindings:
 *   - tools.read_file({ path }) → { content, bytes, lines }
 *   - tools.write_file({ path, content }) → { ok, path, bytes_written }
 *   - tools.edit_file({ path, find, replace, replaceAll? }) → { ok, matches, replacements }
 *   - tools.glob({ pattern, cwd? }) → { files: string[] }
 *   - tools.grep({ pattern, path?, ignoreCase? }) → { matches: Array<{file, line, text}> }
 *   - tools.run_command({ command, cwd?, timeoutMs? }) → { ok, stdout, stderr, exitCode, elapsedMs }
 *
 * The error class is `ToolCallError` with `member` exposing the called
 * member's name. Model-facing rejection is a typed error the program can
 * `instanceof ToolCallError` to branch on.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

class ToolCallError extends Error {
  constructor(member, message) {
    super(message);
    Object.defineProperty(this, 'name', { value: 'ToolCallError', enumerable: true });
    Object.defineProperty(this, 'member', {
      value: member, enumerable: true, writable: true, configurable: true,
    });
  }
}

function asString(v, name) {
  if (typeof v !== 'string') {
    throw new ToolCallError(name, `${name} expected string, got ${typeof v}`);
  }
  return v;
}
function asObject(v, name) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new ToolCallError(name, `${name} expected object, got ${Array.isArray(v) ? 'array' : typeof v}`);
  }
  return v;
}

/**
 * Build the `tools` namespace. Caller can pass a `cwd` to scope the
 * operations; the namespace function-args override that.
 */
function buildToolsNamespace(opts = {}) {
  const defaultCwd = opts.cwd || process.cwd();

  function read_file(args) {
    args = asObject(args, 'read_file');
    const filePath = path.resolve(defaultCwd, asString(args.path, 'read_file.path'));
    if (!fs.existsSync(filePath)) {
      throw new ToolCallError('read_file', `file not found: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
      lines: content.split('\n').length,
      path: filePath,
    };
  }

  function write_file(args) {
    args = asObject(args, 'write_file');
    const filePath = path.resolve(defaultCwd, asString(args.path, 'write_file.path'));
    const content = asString(args.content, 'write_file.content');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    return {
      ok: true,
      path: filePath,
      bytes_written: Buffer.byteLength(content, 'utf8'),
    };
  }

  function edit_file(args) {
    args = asObject(args, 'edit_file');
    const filePath = path.resolve(defaultCwd, asString(args.path, 'edit_file.path'));
    const find = asString(args.find, 'edit_file.find');
    const replace = asString(args.replace, 'edit_file.replace');
    const replaceAll = !!args.replaceAll;
    if (!fs.existsSync(filePath)) {
      throw new ToolCallError('edit_file', `file not found: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, 'utf8');
    let matches = 0;
    let newContent;
    if (replaceAll) {
      matches = (content.match(new RegExp(escapeRegExp(find), 'g')) || []).length;
      newContent = content.split(find).join(replace);
    } else {
      if (content.includes(find)) {
        matches = 1;
        newContent = content.replace(find, replace);
      } else {
        newContent = content;
      }
    }
    fs.writeFileSync(filePath, newContent, 'utf8');
    return {
      ok: matches > 0,
      path: filePath,
      matches,
      replacements: matches,
    };
  }

  function glob(args) {
    args = asObject(args, 'glob');
    const pattern = asString(args.pattern, 'glob.pattern');
    const cwd = args.cwd ? path.resolve(defaultCwd, asString(args.cwd, 'glob.cwd')) : defaultCwd;
    // Tiny glob: support `*` and `**` only.
    const out = walkGlob(cwd, pattern);
    return { files: out.map((f) => path.relative(cwd, f)) };
  }

  function grep(args) {
    args = asObject(args, 'grep');
    const pattern = asString(args.pattern, 'grep.pattern');
    const root = args.path ? path.resolve(defaultCwd, asString(args.path, 'grep.path')) : defaultCwd;
    const ignoreCase = !!args.ignoreCase;
    const re = new RegExp(pattern, ignoreCase ? 'gi' : 'g');
    const matches = [];
    walkFiles(root, (file) => {
      if (file.includes('node_modules') || file.includes('.git/')) return;
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i])) {
          matches.push({ file: path.relative(root, file), line: i + 1, text: lines[i] });
        }
      }
    });
    return { matches };
  }

  function run_command(args) {
    args = asObject(args, 'run_command');
    const command = asString(args.command, 'run_command.command');
    const cwd = args.cwd ? path.resolve(defaultCwd, asString(args.cwd, 'run_command.cwd')) : defaultCwd;
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 30000;
    const t0 = Date.now();
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    let ok = true;
    try {
      stdout = execFileSync(command, {
        cwd,
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: true,
      });
    } catch (err) {
      ok = false;
      exitCode = err.status || 1;
      stdout = err.stdout || '';
      stderr = err.stderr || err.message || String(err);
    }
    return {
      ok,
      stdout: typeof stdout === 'string' ? stdout : stdout.toString(),
      stderr: typeof stderr === 'string' ? stderr : stderr.toString(),
      exitCode,
      elapsedMs: Date.now() - t0,
    };
  }

  return {
    global: 'tools',
    errorClass: { name: 'ToolCallError', memberNameProperty: 'member' },
    functions: {
      read_file,
      write_file,
      edit_file,
      glob,
      grep,
      run_command,
    },
  };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function walkGlob(cwd, pattern) {
  // Very small subset: `*` (one dir) and `**` (any depth). No negation.
  const parts = pattern.split('/').filter(Boolean);
  const out = [];
  const recurse = (dir, idx) => {
    if (idx === parts.length) {
      if (fs.existsSync(dir) && fs.statSync(dir).isFile()) out.push(dir);
      return;
    }
    const part = parts[idx];
    if (part === '**') {
      // Match any number of dirs.
      recurse(dir, idx + 1);
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) recurse(path.join(dir, e.name), idx);
      }
      return;
    }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const matcher = new RegExp('^' + part.replace(/\./g, '\\.').replace(/\*/g, '[^/]*') + '$');
    for (const e of entries) {
      if (!matcher.test(e.name)) continue;
      recurse(path.join(dir, e.name), idx + 1);
    }
  };
  recurse(cwd, 0);
  return out;
}

function walkFiles(root, visit) {
  const stat = (() => { try { return fs.statSync(root); } catch { return null; } })();
  if (!stat) return;
  if (stat.isFile()) {
    visit(root);
    return;
  }
  if (!stat.isDirectory()) return;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const child = path.join(root, e.name);
    if (e.isDirectory()) walkFiles(child, visit);
    else if (e.isFile()) visit(child);
  }
}

module.exports = {
  ToolCallError,
  buildToolsNamespace,
  escapeRegExp,
  walkGlob,
  walkFiles,
};
