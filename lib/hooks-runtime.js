'use strict';
/**
 * lib/hooks-runtime.js — Round 3: Hermes CLI parity for hooks/plugins/worktree.
 *
 * Hermes has purpclaw hooks add/list/show + plugins install/list + worktree
 * new/list/merge. PURPCLAW already has the hook files (hooks/*.kiro.hook) and
 * plugin-manager.js but no CLI surface. This module exposes them.
 *
 * Hook format: a `.kiro.hook` file is JSON with { name, trigger, command }.
 * Triggers: 'pre-tool-call' | 'post-tool-call' | 'session-start' | 'session-end'.
 * Commands run via the shell tool. Output captured; non-zero exit = hook fail.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOOKS_DIR = path.join(ROOT, 'hooks');
const PLUGINS_DIR = path.join(ROOT, 'plugins');  // optional

const VERSION = '1.0.0';

function listHooks() {
  if (!fs.existsSync(HOOKS_DIR)) return [];
  return fs.readdirSync(HOOKS_DIR)
    .filter(f => f.endsWith('.kiro.hook'))
    .map(f => {
      try {
        const raw = fs.readFileSync(path.join(HOOKS_DIR, f), 'utf-8');
        const meta = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim() || '{}');
        return { file: f, ...meta };
      } catch (e) { return { file: f, error: e.message }; }
    });
}

function showHook(name) {
  return listHooks().find(h => (h.name === name) || h.file === name);
}

function runHook(name, ctx = {}) {
  const hook = showHook(name);
  if (!hook) return { ok: false, error: `hook not found: ${name}` };
  if (!hook.command) return { ok: false, error: `hook ${name} has no command` };
  const { execSync } = require('child_process');
  try {
    const env = { ...process.env, ...(ctx.env || {}) };
    const out = execSync(hook.command, { cwd: ctx.cwd || ROOT, env, encoding: 'utf-8', timeout: 30_000 });
    return { ok: true, stdout: out };
  } catch (e) {
    return { ok: false, code: e.status, stderr: e.stderr, error: e.message };
  }
}

function listPlugins() {
  if (!fs.existsSync(PLUGINS_DIR)) return [];
  return fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => ({ name: e.name, path: path.join(PLUGINS_DIR, e.name) }));
}

// Worktree: a thin layer over git worktree. No native lib — uses git directly.
function listWorktrees(cwd = process.cwd()) {
  const { execSync } = require('child_process');
  try {
    const out = execSync('git worktree list --porcelain', { cwd, encoding: 'utf-8' });
    const wts = [];
    let cur = {};
    for (const line of out.split('\n')) {
      if (!line.trim()) { if (cur.path) wts.push(cur); cur = {}; continue; }
      const [k, ...v] = line.split(' ');
      const key = k.trim();
      const val = v.join(' ');
      if (key === 'worktree') cur.path = val;
      else if (key === 'HEAD') cur.head = val;
      else if (key === 'branch') cur.branch = val;
    }
    if (cur.path) wts.push(cur);
    return wts;
  } catch (e) { return []; }
}

function newWorktree(branch, cwd = process.cwd(), baseDir = null) {
  const { execSync } = require('child_process');
  const dir = baseDir || path.join(cwd, '..', 'worktrees', branch.replace(/[^a-z0-9._-]/gi, '-'));
  try { fs.mkdirSync(path.dirname(dir), { recursive: true }); } catch {}
  try {
    execSync(`git worktree add -b "${branch}" "${dir}"`, { cwd, encoding: 'utf-8' });
    return { ok: true, path: dir, branch };
  } catch (e) {
    return { ok: false, error: e.stderr?.toString() || e.message };
  }
}

function mergeWorktree(branch, target = 'main', cwd = process.cwd()) {
  const { execSync } = require('child_process');
  try {
    execSync(`git merge --no-ff "${branch}"`, { cwd, encoding: 'utf-8' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.stderr?.toString() || e.message };
  }
}

function removeWorktree(branch, cwd = process.cwd()) {
  const { execSync } = require('child_process');
  try {
    execSync(`git worktree remove "${branch}"`, { cwd, encoding: 'utf-8' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.stderr?.toString() || e.message };
  }
}

module.exports = {
  listHooks, showHook, runHook,
  listPlugins,
  listWorktrees, newWorktree, mergeWorktree, removeWorktree,
  VERSION,
  HOOKS_DIR, PLUGINS_DIR,
};
