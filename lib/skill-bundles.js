'use strict';
/**
 * lib/skill-bundles.js — Skill bundle system for PURPCLAW.
 *
 * A skill bundle loads multiple skills under one slash command.
 * E.g. `/backend-dev` loads github-code-review + test-driven-development + github-pr-workflow.
 *
 * Storage: ~/.purpclaw/skill-bundles/<name>.json
 *
 * JSON shape:
 *   {
 *     "name": "backend-dev",
 *     "description": "Backend feature work — code review, testing, PR workflow.",
 *     "skills": ["github-code-review", "test-driven-development", "github-pr-workflow"],
 *     "instruction": "Optional extra guidance injected above the skill bodies."
 *   }
 *
 * Public API:
 *   getBundles()           → {"/slug": bundleInfo}
 *   resolveBundle(cmd)    → "/slug" or null
 *   buildInvocation(cmd, userInstruction)
 *   listBundles()          → sorted array of bundleInfo
 *   reloadBundles()        → {added, removed, unchanged, total}
 *
 * CLI:
 *   purpclaw bundles          — list all bundles
 *   purpclaw bundles show <name>  — show bundle + loaded/missing skills
 *   purpclaw bundles create <name> — create from template
 *   purpclaw bundles reload    — re-scan disk
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const VERSION = '1.0.0';

// ── Path resolution ──────────────────────────────────────────────────────────

function bundlesDir() {
  return process.env.PURPCLAW_BUNDLES_DIR
    || path.join(os.homedir(), '.purpclaw', 'skill-bundles');
}

function skillsDir() {
  return process.env.PURPCLAW_SKILLS_DIR
    || path.join(process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw'), 'skills');
}

// ── Slug normalization ──────────────────────────────────────────────────────

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// ── Cache ───────────────────────────────────────────────────────────────────

let _cache = null;
let _cacheMtime = null;

function maxMtime(files) {
  const dir = bundlesDir();
  const mtimes = [];
  try {
    const st = fs.statSync(dir);
    mtimes.push(st.mtimeMs);
  } catch {}
  for (const f of files) {
    try { mtimes.push(fs.statSync(f).mtimeMs); } catch {}
  }
  return mtimes.length ? Math.max(...mtimes) : 0;
}

function iterBundleFiles() {
  const dir = bundlesDir();
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .map(f => path.join(dir, f))
      .sort();
  } catch {
    return [];
  }
}

function loadBundleFile(filePath) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }

  const name = String(data.name || path.basename(filePath, '.json')).trim();
  if (!name) return null;

  const skills = Array.isArray(data.skills)
    ? data.skills.map(s => String(s).trim()).filter(Boolean)
    : [];
  if (!skills.length) return null;

  const slug = slugify(name);
  if (!slug) return null;

  return {
    name,
    slug,
    description: String(data.description || `Load ${skills.length} skills`).trim(),
    skills,
    instruction: String(data.instruction || '').trim(),
    path: filePath,
  };
}

function scanBundles() {
  const files = iterBundleFiles();
  const out = {};

  for (const f of files) {
    const info = loadBundleFile(f);
    if (!info) continue;
    const key = `/${info.slug}`;
    if (key in out) continue; // first file wins (alphabetical)
    out[key] = info;
  }

  _cache = out;
  _cacheMtime = maxMtime(files);
  return out;
}

function getBundles() {
  const files = iterBundleFiles();
  const currentMtime = maxMtime(files);
  if (!_cache || _cacheMtime !== currentMtime) {
    scanBundles();
  }
  return _cache || {};
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Resolve a user-typed command to its canonical bundle slash key.
 * "backend-dev" → "/backend-dev"
 * "backend_dev" → "/backend-dev"
 */
function resolveBundle(cmd) {
  if (!cmd) return null;
  const key = '/' + slugify(String(cmd).replace(/_/g, '-'));
  return key in getBundles() ? key : null;
}

/**
 * Build the user message content for a bundle invocation.
 * Returns { message, loaded, missing, bundle } or null if bundle not found.
 */
function buildInvocation(cmd, userInstruction = '') {
  const key = resolveBundle(cmd);
  if (!key) return null;

  const info = getBundles()[key];
  const skillsBase = skillsDir();
  const loaded = [];
  const missing = [];
  const bodies = [];

  if (info.instruction) {
    bodies.push(`[Bundle instruction]\n${info.instruction}`);
  }

  if (userInstruction) {
    bodies.push(`[User request]\n${userInstruction}`);
  }

  for (const skillName of info.skills) {
    const skillPath = path.join(skillsBase, skillName, 'SKILL.md');
    if (fs.existsSync(skillPath)) {
      try {
        bodies.push(`[Skill: ${skillName}]\n${fs.readFileSync(skillPath, 'utf-8').trim()}`);
        loaded.push(skillName);
      } catch {
        missing.push(skillName);
      }
    } else {
      missing.push(skillName);
    }
  }

  return { message: bodies.join('\n\n'), loaded, missing, bundle: info };
}

/** Sorted array of bundle info dicts */
function listBundles() {
  return Object.values(getBundles()).sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Re-scan and return diff */
function reloadBundles() {
  const before = {};
  for (const [k, v] of Object.entries(getBundles())) {
    before[k] = (v || {}).description || '';
  }

  scanBundles();

  const after = {};
  for (const [k, v] of Object.entries(getBundles())) {
    after[k] = (v || {}).description || '';
  }

  const beforeKeys = new Set(Object.keys(before));
  const afterKeys = new Set(Object.keys(after));

  const added = Object.keys(afterKeys).filter(k => !beforeKeys.has(k));
  const removed = Object.keys(beforeKeys).filter(k => !afterKeys.has(k));
  const unchanged = Object.keys(afterKeys).filter(k => beforeKeys.has(k));

  return {
    added: added.map(k => ({ name: k, description: after[k] })),
    removed: removed.map(k => ({ name: k, description: before[k] })),
    unchanged,
    total: Object.keys(after).length,
  };
}

// ── CLI entry point ─────────────────────────────────────────────────────────

if (require.main === module) {
  const args = process.argv.slice(2);
  const sub = (args[0] || '').toLowerCase();
  const name = args[1] || '';

  if (sub === 'create') {
    if (!name) { console.error('Usage: purpclaw bundles create <name>'); process.exit(1); }
    const dir = bundlesDir();
    fs.mkdirSync(dir, { recursive: true });
    const slug = slugify(name);
    const filePath = path.join(dir, `${slug}.json`);
    if (fs.existsSync(filePath)) {
      console.error(`Bundle /${slug} already exists at ${filePath}`);
      process.exit(1);
    }
    const template = {
      name,
      description: `Load skills for: ${name}`,
      skills: ['github-code-review', 'test-driven-development', 'github-pr-workflow'],
      instruction: 'Optional extra guidance injected above the skill bodies.',
    };
    fs.writeFileSync(filePath, JSON.stringify(template, null, 2), 'utf-8');
    console.log(`Created /${slug} at ${filePath}`);
    process.exit(0);
  }

  if (sub === 'show') {
    if (!name) { console.error('Usage: purpclaw bundles show <slug>'); process.exit(1); }
    const key = resolveBundle(name);
    if (!key) { console.error(`Bundle /${name} not found`); process.exit(1); }
    const info = getBundles()[key];
    const inv = buildInvocation(name, '');
    console.log(`\n  Bundle: /${info.slug}`);
    console.log(`  Name: ${info.name}`);
    console.log(`  Description: ${info.description}`);
    console.log(`  Skills (${info.skills.length}):`);
    for (const s of info.skills) {
      const status = inv.loaded.includes(s) ? '✓' : '✗ MISSING';
      console.log(`    ${status} ${s}`);
    }
    if (info.instruction) console.log(`\n  Instruction:\n${info.instruction}`);
    console.log('');
    process.exit(0);
  }

  // Default: list all bundles
  const bundles = listBundles();
  if (!bundles.length) {
    console.log('No bundles found. Create ~/.purpclaw/skill-bundles/<name>.json');
    console.log('Example: purpclaw bundles create backend-dev');
    process.exit(0);
  }
  console.log(`\n  Skill Bundles (${bundles.length})\n`);
  for (const b of bundles) {
    console.log(`  /${b.slug}  — ${b.description}`);
    console.log(`    skills: ${b.skills.join(', ')}`);
    console.log('');
  }
  process.exit(0);
}

module.exports = { getBundles, resolveBundle, buildInvocation, listBundles, reloadBundles, VERSION };
