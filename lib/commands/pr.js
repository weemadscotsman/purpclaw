'use strict';
/**
 * lib/commands/pr.js — CLI for the Codex PR workflow
 *
 * Subcommands:
 *   help                    : usage
 *   status                  : current branch + remote + ahead/behind
 *   create [--title T] [--summary S] [--test-plan P] [--base B]
 *                         : create a real PR bundle (no push)
 *   list                    : list PR bundles
 *   show <id>               : show bundle details
 *   push <id> [--apply]     : dry-run by default; --apply actually pushes via gh
 *   delete <id>             : remove a bundle
 */
const fs = require('fs');
const path = require('path');
const pr = require('../git-pr');

function help() {
  return [
    'purpclaw pr — Codex parity deep GitHub / PR workflow',
    '',
    'Usage:',
    '  purpclaw pr help',
    '  purpclaw pr status',
    '  purpclaw pr create [--title <t>] [--summary <s>] [--test-plan <p>] [--base <b>]',
    '  purpclaw pr list',
    '  purpclaw pr show <id>',
    '  purpclaw pr push <id> [--apply]',
    '  purpclaw pr delete <id>',
    '',
    'Bundle layout: agent_work/prs/<id>/',
    '  description.md  - PR body (markdown)',
    '  diff.patch      - full diff vs base',
    '  metadata.json   - title, branch, base, headSha, files, evidence',
    '  gh-dry-run.json - output of `gh pr create --dry-run` if applicable',
    '',
    'Default safety: `purpclaw pr push` is DRY-RUN. Use --apply to actually open the PR.',
  ].join('\n');
}

function status(_args) {
  const s = pr.getStatus();
  const ab = s.aheadBehind ? ` (ahead ${s.aheadBehind.ahead}, behind ${s.aheadBehind.behind})` : '';
  console.log(`PR WORKFLOW STATUS`);
  console.log(`  branch:    ${s.branch || '(none)'}${ab}`);
  console.log(`  head:      ${s.headSha || '(none)'}`);
  console.log(`  remote:    ${s.remote || '(none)'} ${s.hasRemote ? '' : '— no origin'}`);
  console.log(`  uncommitted: ${s.uncommittedCount} file(s) ${s.dirty ? '(dirty)' : '(clean)'}`);
}

function getFlag(args, name) {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
}

function create(args) {
  const opts = {
    title: getFlag(args, 'title'),
    summary: getFlag(args, 'summary'),
    testPlan: getFlag(args, 'test-plan'),
    base: getFlag(args, 'base') || 'main',
  };
  const r = pr.createBundle(opts);
  if (!r.ok) {
    console.log(`error: ${r.error}${r.hint ? ' — ' + r.hint : ''}`);
    return 1;
  }
  console.log(`PR bundle created: ${r.id}`);
  console.log(`  path:      ${r.bundleDir}`);
  console.log(`  title:     ${r.metadata.title}`);
  console.log(`  branch:    ${r.metadata.branch} → ${r.metadata.base}`);
  console.log(`  files:     ${r.metadata.filesCount} changed`);
  console.log(`  diff size: ${r.metadata.diffBytes} bytes`);
  console.log(`  next:      purpclaw pr push ${r.id}    (dry-run)`);
  console.log(`             purpclaw pr push ${r.id} --apply    (actually open)`);
}

function list(_args) {
  const bundles = pr.listBundles();
  if (!bundles.length) { console.log('No PR bundles. Run "purpclaw pr create" first.'); return; }
  console.log(`PR BUNDLES  (${bundles.length})`);
  for (const b of bundles) {
    console.log(`  ${b.id}  ${b.title.slice(0, 60)}`);
    console.log(`    ${b.branch} → ${b.base}  | ${b.filesCount} files  | ${b.createdAt}`);
  }
}

function show(args) {
  const id = args[0];
  if (!id) { console.log('usage: purpclaw pr show <id>'); return; }
  const r = pr.showBundle(id);
  if (!r.ok) { console.log(`error: bundle ${id} not found`); return; }
  console.log(`PR BUNDLE  ${r.id}`);
  console.log(`  path:    ${r.bundleDir}`);
  console.log(`  title:   ${r.metadata.title}`);
  console.log(`  branch:  ${r.metadata.branch} → ${r.metadata.base}`);
  console.log(`  head:    ${r.metadata.headSha}`);
  console.log(`  files:   ${r.metadata.filesCount}`);
  console.log(`  remote:  ${r.metadata.remote || '(none)'}`);
  console.log(`  created: ${r.metadata.createdAt}`);
  if (r.ghDryRun) {
    console.log(`  gh dry-run: ${r.ghDryRun.stdout ? 'ok' : 'failed'}`);
  }
  if (r.description) {
    console.log('');
    console.log('--- description.md (first 30 lines) ---');
    console.log(r.description.split('\n').slice(0, 30).join('\n'));
  }
}

function push(args) {
  const id = args[0];
  if (!id) { console.log('usage: purpclaw pr push <id> [--apply]'); return; }
  const apply = args.includes('--apply');
  const r = pr.pushBundle(id, { apply });
  if (!r.ok) { console.log(`error: ${r.error || 'push failed'}`); return 1; }
  if (r.dryRun) {
    console.log(`DRY-RUN: would push PR for ${r.id} via gh pr create`);
    if (r.gh && r.gh.stdout) console.log(`  gh stdout: ${r.gh.stdout.trim()}`);
    if (r.gh && r.gh.stderr) console.log(`  gh stderr: ${r.gh.stderr.trim()}`);
    console.log('  pass --apply to actually open the PR');
  } else if (r.applied) {
    console.log(`PR pushed: ${r.id}`);
    if (r.gh && r.gh.stdout) console.log(`  ${r.gh.stdout.trim()}`);
  } else {
    console.log(`push incomplete: ${r.error || 'unknown'}`);
  }
}

function del(args) {
  const id = args[0];
  if (!id) { console.log('usage: purpclaw pr delete <id>'); return; }
  const r = pr.deleteBundle(id);
  if (!r.ok) { console.log(`error: ${r.error}`); return 1; }
  console.log(`deleted bundle ${r.id}`);
}

async function run(args, ctx = {}) {
  const sub = (args[0] || 'help').toLowerCase();
  try {
    if (sub === 'help' || sub === '--help' || sub === '-h') return console.log(help());
    if (sub === 'status') return status(args.slice(1));
    if (sub === 'create' || sub === 'new') return create(args.slice(1));
    if (sub === 'list' || sub === 'ls') return list(args.slice(1));
    if (sub === 'show') return show(args.slice(1));
    if (sub === 'push') return push(args.slice(1));
    if (sub === 'delete' || sub === 'rm') return del(args.slice(1));
    console.log(`unknown subcommand: ${sub}\n\n${help()}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    return 1;
  }
}

module.exports = { run, help };
