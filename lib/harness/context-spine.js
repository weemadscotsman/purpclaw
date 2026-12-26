'use strict';

/**
 * PURPCLAW Context Spine — Stage 3
 * ================================
 * Assembles structured context for every harness equally.
 * Input:  PurpClawTask (normaliseTask output)
 * Output: { sections[], provenance[], totalBytes, truncated }
 *
 * Canonical field names (from task-schema.js):
 *   task.projectId, task.repoPath, task.knownFiles,
 *   task.constraints, task.requiredOutputs, task.acceptanceCriteria
 *
 * Uses existing lib/prompt-builder.js for AGENTS.md / project context loading.
 * Integrates into engine.js run() at the planner input step.
 */

const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');

// ── Context budget defaults ──────────────────────────────────────────────────

const DEFAULTS = {
  maxBytesTotal:    96_000,   // total context budget (planner input cap)
  maxBytesPerFile:  12_000,   // per-file cap before truncation
  maxGitHistory:    5,        // git log --oneline count
  maxProjectDocs:   3,        // ARCHITECTURE.md / CONTRACT.md / ECONOMY.md
  gitDiffLines:     60,       // git diff --stat lines
};

// ── File reading with budget ────────────────────────────────────────────────

const _fileCache = new Map();   // task-scoped, cleared per loadContext call

function readFile(filePath, maxBytes = 12_000) {
  const key = filePath;
  if (_fileCache.has(key)) return _fileCache.get(key);
  let body = '';
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) { body = '(empty)'; }
    else {
      // Read up to maxBytes from the file
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(Math.min(stat.size, maxBytes));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      body = buf.slice(0, read).toString('utf8');
      if (stat.size > maxBytes) body += `\n\n[... truncated at ${maxBytes} bytes of ${stat.size} total]`;
    }
  } catch (e) {
    body = `<!-- file not found or unreadable: ${filePath} -->`;
  }
  const result = body.trim();
  _fileCache.set(key, result);
  return result;
}

function clearCache() { _fileCache.clear(); }

// ── Repo root resolution ─────────────────────────────────────────────────────

function findRepoRoot(startPath) {
  let dir = path.isAbsolute(startPath) ? startPath : path.resolve(process.cwd(), startPath);
  for (let i = 0; i < 20; i++) {
    if (!dir || dir === path.parse(dir).root) break;
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    dir = path.dirname(dir);
  }
  // Fall back to startPath if no .git found
  return path.isAbsolute(startPath) ? startPath : path.resolve(process.cwd(), startPath);
}

function isUnder(dir, filePath) {
  const rp = path.resolve(dir);
  const fp = path.resolve(filePath);
  return fp.startsWith(rp + path.sep) || fp === rp;
}

// ── Git history ──────────────────────────────────────────────────────────────

function gitHistory(repoPath, maxCount = 5) {
  try {
    const out = execSync(
      `git log --oneline -${maxCount} --format="%h %s"`,
      { cwd: repoPath, encoding: 'utf8', timeout: 5000, windowsHide: true }
    ).trim();
    return out ? `\n${out}` : '';
  } catch {
    return '';
  }
}

function gitStatus(repoPath) {
  try {
    const out = execSync(
      `git status --porcelain`,
      { cwd: repoPath, encoding: 'utf8', timeout: 5000, windowsHide: true }
    ).trim();
    if (!out) return 'clean';
    const lines = out.split('\n').filter(Boolean);
    return `${lines.length} file(s) changed: ${lines.slice(0, 5).map(l => l.trim()).join(', ')}${lines.length > 5 ? '...' : ''}`;
  } catch {
    return 'unknown';
  }
}

function gitDiffStat(repoPath, maxLines = 60) {
  try {
    const out = execSync(
      `git diff --stat`,
      { cwd: repoPath, encoding: 'utf8', timeout: 5000, windowsHide: true }
    ).trim();
    const lines = out.split('\n').filter(Boolean).slice(0, maxLines);
    return lines.join('\n');
  } catch {
    return '';
  }
}

// ── Project truth-docs ───────────────────────────────────────────────────────

const TRUTH_DOCS = ['ARCHITECTURE.md', 'CONTRACT.md', 'ECONOMY.md', 'BLOCKERS.md', 'STATUS.md'];

function loadProjectDocs(repoPath, maxDocs = 3) {
  const found = [];
  for (const name of TRUTH_DOCS) {
    const filePath = path.join(repoPath, name);
    if (fs.existsSync(filePath)) found.push({ name, filePath });
    // Also check docs/ subdirectory
    const docsPath = path.join(repoPath, 'docs', name);
    if (fs.existsSync(docsPath)) found.push({ name: `docs/${name}`, filePath: docsPath });
  }
  return found.slice(0, maxDocs);
}

// ── Package metadata ─────────────────────────────────────────────────────────

function loadPackageMeta(repoPath) {
  for (const pkgFile of ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
    const filePath = path.join(repoPath, pkgFile);
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        if (pkgFile.endsWith('.json')) {
          const pkg = JSON.parse(raw);
          return { file: pkgFile, name: pkg.name || '', version: pkg.version || '', description: pkg.description || '' };
        }
        // TOML / other — just return filename + first 300 chars
        return { file: pkgFile, name: raw.slice(0, 100).split('\n')[0] || pkgFile };
      } catch { /* fall through */ }
    }
  }
  return null;
}

// ── knownFiles resolver ───────────────────────────────────────────────────────
// Accepts: absolute paths, relative paths, glob patterns (from task.knownFiles)

function resolveKnownFiles(knownFiles, repoPath, maxBytesPerFile) {
  if (!knownFiles || knownFiles.length === 0) return [];
  const results = [];

  for (const entry of knownFiles) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;

    let absPath;
    if (path.isAbsolute(trimmed)) {
      absPath = trimmed;
    } else if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
      absPath = path.resolve(repoPath, trimmed);
    } else {
      // Treat as relative to repo root
      absPath = path.join(repoPath, trimmed);
    }

    const rel = path.relative(repoPath, absPath);
    const isOutsideRepo = rel.startsWith('..') || path.isAbsolute(rel);
    const label = isOutsideRepo ? path.basename(absPath) : rel;

    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      results.push({
        source: 'knownFiles',
        path: absPath,
        relative: label,
        content: readFile(absPath, maxBytesPerFile),
      });
    } else {
      results.push({
        source: 'knownFiles',
        path: absPath,
        relative: label,
        content: `<!-- known file not found: ${absPath} -->`,
        missing: true,
      });
    }
  }

  return results;
}

// ── Main assembler ────────────────────────────────────────────────────────────

/**
 * loadContext — build structured context from a PurpClawTask
 *
 * @param {Object} task  — normaliseTask() output (canonical schema)
 * @param {Object} opts  — optional budget overrides
 * @returns {Object} context bundle
 */
function loadContext(task, opts = {}) {
  clearCache();

  const cfg = { ...DEFAULTS, ...opts };
  const sections = [];
  const provenance = [];
  let totalBytes = 0;

  function add(label, text, prov = {}) {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes === 0) return;
    provenance.push({ label, bytes, ...prov });
    sections.push({ label, text });
    totalBytes += bytes;
  }

  // ── 1. Repo root ──────────────────────────────────────────────────────────
  const repoPath = task.repoPath
    ? (fs.existsSync(task.repoPath) ? task.repoPath : findRepoRoot(task.repoPath))
    : (task.projectId && fs.existsSync(task.projectId) ? task.projectId : findRepoRoot(process.cwd()));

  add('repo_root', `repo: ${repoPath}`, { source: 'repo_root' });

  // ── 2. Git status + history ─────────────────────────────────────────────
  const status = gitStatus(repoPath);
  const history = gitHistory(repoPath, cfg.maxGitHistory);
  const diffStat = gitDiffStat(repoPath, cfg.gitDiffLines);
  add('git_status', `git status: ${status}${history ? `\n\nrecent commits:${history}` : ''}${diffStat ? `\n\ndiff stat:\n${diffStat}` : ''}`,
    { source: 'git', repoPath });

  // ── 3. Package metadata ──────────────────────────────────────────────────
  const pkg = loadPackageMeta(repoPath);
  if (pkg) {
    add('package_meta', `project: ${pkg.name}\nversion: ${pkg.version || 'unknown'}\ntype: ${pkg.file}\n${pkg.description ? `description: ${pkg.description}` : ''}`.trim(),
      { source: pkg.file, repoPath });
  }

  // ── 4. Truth docs (ARCHITECTURE.md, CONTRACT.md, etc.) ─────────────────
  const truthDocs = loadProjectDocs(repoPath, cfg.maxProjectDocs);
  for (const doc of truthDocs) {
    add(`truth_doc:${doc.name}`, `## ${doc.name}\n${readFile(doc.filePath, cfg.maxBytesPerFile)}`,
      { source: doc.name, path: doc.filePath });
  }

  // ── 5. knownFiles — explicitly provided context files ───────────────────
  if (task.knownFiles && task.knownFiles.length > 0) {
    const known = resolveKnownFiles(task.knownFiles, repoPath, cfg.maxBytesPerFile);
    for (const file of known) {
      const label = `file:${file.relative}`;
      add(label, `// ${label}\n${file.content}`,
        { source: 'knownFiles', path: file.path, missing: file.missing || false });
    }
  }

  // ── 6. Constraints ──────────────────────────────────────────────────────
  if (task.constraints && task.constraints.length > 0) {
    const text = `constraints:\n${task.constraints.map(c => `  - ${c}`).join('\n')}`;
    add('constraints', text, { source: 'constraints' });
  }

  // ── 7. Acceptance criteria ──────────────────────────────────────────────
  if (task.acceptanceCriteria && task.acceptanceCriteria.length > 0) {
    const text = `acceptance criteria:\n${task.acceptanceCriteria.map((a, i) => `  ${i + 1}. ${a}`).join('\n')}`;
    add('acceptance_criteria', text, { source: 'acceptanceCriteria' });
  }

  // ── 8. Required outputs ──────────────────────────────────────────────────
  if (task.requiredOutputs && task.requiredOutputs.length > 0) {
    const text = `required outputs:\n${task.requiredOutputs.map(o => `  - ${o}`).join('\n')}`;
    add('required_outputs', text, { source: 'requiredOutputs' });
  }

  // ── Budget enforcement ───────────────────────────────────────────────────
  let truncated = false;
  if (totalBytes > cfg.maxBytesTotal) {
    // Soft truncation: trim sections from the bottom until under budget
    // Priority order preserved (top sections are most important)
    while (totalBytes > cfg.maxBytesTotal && sections.length > 0) {
      const removed = sections.pop();
      const removedBytes = Buffer.byteLength(removed.text, 'utf8');
      provenance.push({ label: `__truncated:${removed.label}`, bytes: removedBytes, _truncated: true });
      totalBytes -= removedBytes;
      truncated = true;
    }
  }

  return {
    repoPath,
    sections,          // [{ label, text }] in priority order
    provenance,        // [{ label, bytes, source, path? }]
    totalBytes,
    truncated,
    overBudget: totalBytes > cfg.maxBytesTotal,
    sectionCount: sections.length,
  };
}

// ── Format for planner (injects into decomposeGoal pastContext slot) ─────────

/**
 * formatForPlanner — renders context as a readable string for the LLM planner.
 * Respects context budget. Returns empty string if nothing to load.
 */
function formatForPlanner(context, opts = {}) {
  if (!context || context.sectionCount === 0) return '';
  const lines = [`[CONTEXT — ${context.repoPath} — ${context.totalBytes} bytes]`];
  for (const section of context.sections) {
    lines.push(`\n--- ${section.label} ---`);
    lines.push(section.text);
  }
  const out = lines.join('\n');
  if (opts.maxChars && out.length > opts.maxChars) {
    return out.slice(0, opts.maxChars) + `\n\n[... context truncated at ${opts.maxChars} chars]`;
  }
  return out;
}

module.exports = { loadContext, formatForPlanner, clearCache, DEFAULTS };
