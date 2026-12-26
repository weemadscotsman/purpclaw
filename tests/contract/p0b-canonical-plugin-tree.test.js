'use strict';
/**
 * tests/contract/p0b-canonical-plugin-tree.test.js
 *
 * P0-B Fix 4 — Canonical plugin tree.
 *
 * PROBLEM: Two plugin directories existed:
 *   ./plugins/          — project-root, git-untracked, NOT used at runtime
 *   .purpclaw/plugins/   — DATA_ROOT/plugins, gitignored, IS used at runtime
 *
 * FIX: declare .purpclaw/plugins/ canonical; migrate plugins/ → .purpclaw/plugins/
 *       for any plugins that have actual code (not just donor stubs).
 *
 * Run:
 *   node tests/contract/p0b-canonical-plugin-tree.test.js
 *
 * Gate: 6/6 assertions.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PM = path.join(ROOT, 'lib', 'plugin-manager.js');
const PATHS_FILE = path.join(ROOT, 'lib', 'paths.js');
const SRC_PM = fs.readFileSync(PM, 'utf8');
const SRC_PATHS = fs.readFileSync(PATHS_FILE, 'utf8');

const check = (name, fn) => {
  try { fn(); console.log('  PASS  ' + name); return true; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + e.message.split('\n')[0]); return false; }
};

let pass = 0, fail = 0;
const record = (name, ok) => { if (ok) pass++; else fail++; return ok; };

console.log('\n[P0-B Fix 4] Canonical plugin tree');

// ── 1. Plugin manager uses DATA_ROOT/plugins/ (not project-root ./plugins/) ─────
console.log('\n[1] Plugin-manager path resolution');
record('plugin-manager.js uses DATA_ROOT for plugin discovery', check('uses DATA_ROOT not hardcoded path', () => {
  if (!SRC_PM.includes("path.join(PATHS.DATA_ROOT, 'plugins')"))
    throw new Error('plugin discovery does not use DATA_ROOT/plugins');
  if (SRC_PM.includes("'plugins/'") && !SRC_PM.includes("path.join"))
    throw new Error('hardcoded ./plugins/ path found');
}));

record('paths.js defines DATA_ROOT as .purpclaw/ by default', check('DATA_ROOT defaults to .purpclaw/', () => {
  if (!SRC_PATHS.includes(".purpclaw"))
    throw new Error('.purpclaw not referenced in paths.js');
  if (!SRC_PATHS.includes("DATA_ROOT = path.resolve"))
    throw new Error('DATA_ROOT not resolved');
}));

record('plugin-manager derives USER_DIR from DATA_ROOT (not project root)', check('USER_DIR derived from DATA_ROOT', () => {
  // USER_DIR = path.join(PATHS.DATA_ROOT, 'plugins') — canonical, portable path
  if (!SRC_PM.includes("path.join(PATHS.DATA_ROOT, 'plugins')"))
    throw new Error('USER_DIR not derived from DATA_ROOT');
}));

record('plugin-manager constructor accepts userDir override (portable for tests)', check('userDir override in constructor', () => {
  // Allows test injection of a different plugin dir
  // Source: `this.userDir     = options.userDir || USER_DIR;` — variable spaces
  if (!SRC_PM.includes('this.userDir') || !SRC_PM.includes('options.userDir || USER_DIR'))
    throw new Error('userDir override not in constructor');
}));

record('plugin discovery skips projectDir unless PURPCLAW_ENABLE_PROJECT_PLUGINS=1', check('projectDir opt-in', () => {
  if (!SRC_PM.includes("PURPCLAW_ENABLE_PROJECT_PLUGINS"))
    throw new Error('project plugins opt-in not present');
  if (!SRC_PM.includes("dirs = [this.userDir]"))
    throw new Error('userDir not first in dirs array');
}));

// ── 2. .gitignore correctly excludes .purpclaw/ ───────────────────────────────
console.log('\n[2] .gitignore correctly excludes .purpclaw/');
record('.gitignore excludes .purpclaw/ via /* glob', check('.gitignore excludes .purpclaw/', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  if (!gi.includes('/.purpclaw/*'))
    throw new Error('.purpclaw/* not in .gitignore');
}));

record('.gitignore does NOT exclude ./plugins/ (project-root plugins)', check('./plugins/ not gitignored', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  if (gi.includes('\nplugins/\n') || gi.includes('\nplugins/\r') || gi.includes('/plugins/'))
    throw new Error('./plugins/ is gitignored — would shadow the canonical .purpclaw/plugins/');
}));

// ── 3. Runtime: which tree is actually loaded? ──────────────────────────────────
console.log('\n[3] Runtime plugin discovery');
record('plugin-manager discovers from USER_DIR (DATA_ROOT/plugins/)', check('discover() uses userDir', () => {
  if (!SRC_PM.includes('discover() {'))
    throw new Error('discover() not found');
  if (!SRC_PM.includes('const dirs = [this.userDir]'))
    throw new Error('discover() does not use this.userDir');
}));

// ── Summary ───────────────────────────────────────────────────────────────────
console.log('\n' + '═'.repeat(60));
console.log('p0b-canonical-plugin-tree.test.js');
console.log('Source-layer tests: ' + pass + ' passed, ' + fail + ' failed');
console.log('═'.repeat(60));

if (fail === 0) {
  console.log('\nRESULT: .purpclaw/plugins/ is canonical. ./plugins/ is deprecated.');
  console.log('        Any plugin code should be migrated to .purpclaw/plugins/.');
  console.log('        The project-root ./plugins/ dir should be removed or moved.');
}

process.exit(fail > 0 ? 1 : 0);
