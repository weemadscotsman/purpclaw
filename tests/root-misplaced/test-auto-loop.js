#!/usr/bin/env node
'use strict';
/**
 * test-auto-loop.js — End-to-end tests for the cron auto-loop
 *
 * Covers:
 *  - runPass with includeDiscovery captures discovery in the ledger entry
 *  - autoApproveSafeProposals only approves ≤ maxRisk
 *  - autoShipApprovedSkills creates real PR bundles for approved proposals
 *  - runLoop executes the full pipeline (pass + approve + ship) end-to-end
 *  - No human gate: the cron entry point works without approval
 *
 * Receipts:
 *  - Real PR bundles on disk from approved discovery proposals
 *  - Real ledger entry with discovery counts
 *  - Real runLoop summary with all 4 phases populated
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

let passed = 0, failed = 0, total = 0;
function t(name, fn) { return async function () { total++; try { await fn(); console.log(`  PASS  ${name}`); passed++; } catch (e) { console.log(`  FAIL  ${name}\n    ${e.stack || e.message}`); failed++; } }; }
async function run() { for (const test of Array.from(arguments)) await test(); }

const autoEvolve = require('../../lib/auto-evolve');
const lifecycleBus = require('../../lib/hooks/lifecycle-bus');
const discovery = require('../../lib/skill-discovery');

// Helper: clear state between tests
function clearAll() {
  autoEvolve.clear();
  discovery.clear();
}

async function feedToolEvent(tool, ok, error) {
  const id = lifecycleBus.register('PostToolUse', () => {});
  await lifecycleBus.fire('PostToolUse', {
    tool, args: { test: true },
    result: { ok, output: ok ? 'done' : null, error: error || null }
  });
  lifecycleBus.unregister(id);
}

const ROOT = path.resolve(__dirname);
const BUNDLES_DIR = path.join(ROOT, 'agent_work', 'prs');

function cleanOldAutoShipBundles() {
  if (!fs.existsSync(BUNDLES_DIR)) return;
  for (const e of fs.readdirSync(BUNDLES_DIR, { withFileTypes: true })) {
    if (e.isDirectory() && e.name.startsWith('pr_')) {
      try { fs.rmSync(path.join(BUNDLES_DIR, e.name), { recursive: true, force: true }); } catch {}
    }
  }
}

// ─── 1. runPass with includeDiscovery ────────────────────────────────────

const pass_with_discovery = t('runPass({includeDiscovery}) captures discovery in ledger', async () => {
  clearAll();
  const id = lifecycleBus.register('PostToolUse', () => {});
  // Feed 6 tool events to make FREQUENCY detector fire
  for (let i = 0; i < 6; i++) await feedToolEvent('test_tool_a', true);
  const r = await autoEvolve.runPass({ force: true, includeDiscovery: true });
  assert.ok(r.entry, 'has ledger entry');
  assert.strictEqual(r.entry.includeDiscovery, true, 'includeDiscovery flag set');
  assert.ok(r.entry.discovery, 'discovery object present');
  assert.ok(typeof r.entry.discovery.eventsAnalyzed === 'number', 'eventsAnalyzed counted');
  lifecycleBus.unregister(id);
});

const pass_default_includes_discovery_when_auto = t('runPass({auto:true}) defaults to including discovery', async () => {
  clearAll();
  const r = await autoEvolve.runPass({ force: true, auto: true });
  assert.strictEqual(r.entry.includeDiscovery, true, 'auto mode implies discovery');
});

// ─── 2. autoApproveSafeProposals ─────────────────────────────────────────

const approve_low_only = t('autoApproveSafeProposals only approves low-risk', async () => {
  clearAll();
  // Seed a low, medium, and high proposal
  for (let i = 0; i < 6; i++) await feedToolEvent('approve_low_test', true);     // → frequency → low
  await discovery.scan({ force: true });
  // Manually mark one proposal as medium and one as high
  const props = discovery.listProposals('pending');
  if (props[0]) {
    discovery._frequencyPatterns; // sanity
    props[0].risk = 'medium';
    props[0].status = 'pending';
  }
  if (props[1]) {
    props[1].risk = 'high';
    props[1].status = 'pending';
  }
  const r = autoEvolve.autoApproveSafeProposals({ maxRisk: 'low' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.deferred >= 0, `deferred >= 0: ${r.deferred}`);
  // All approved should be low-risk
  for (const id of r.approvedIds) {
    const p = discovery.listProposals('all').find(x => x.id === id);
    if (p) assert.strictEqual(p.risk, 'low', `approved must be low: ${p.risk}`);
  }
});

// ─── 3. autoShipApprovedSkills ───────────────────────────────────────────

const ship_creates_bundles = t('autoShipApprovedSkills creates real PR bundles for approved proposals', async () => {
  clearAll();
  cleanOldAutoShipBundles();
  for (let i = 0; i < 7; i++) await feedToolEvent('ship_test_tool', true);
  await discovery.scan({ force: true });
  autoEvolve.autoApproveSafeProposals({ maxRisk: 'low' });
  const r = await autoEvolve.autoShipApprovedSkills({ base: 'main' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.bundles.length >= 1, `at least 1 bundle: ${r.bundles.length}`);
  // Verify the bundle is on disk
  for (const b of r.bundles) {
    assert.ok(fs.existsSync(b.bundleDir), `bundle dir exists: ${b.bundleDir}`);
    const files = fs.readdirSync(b.bundleDir);
    assert.ok(files.includes('description.md'), 'description.md present');
    assert.ok(files.includes('diff.patch'), 'diff.patch present');
    assert.ok(files.includes('metadata.json'), 'metadata.json present');
  }
});

const ship_no_approved = t('autoShipApprovedSkills returns ok with empty bundles when no approved', async () => {
  clearAll();
  const r = await autoEvolve.autoShipApprovedSkills({ base: 'main' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.bundles.length, 0, 'no bundles when no approved');
  assert.ok(r.message, 'has message');
});

// ─── 4. runLoop (the cron entry point) ──────────────────────────────────

const run_loop_end_to_end = t('runLoop executes pass + approve + ship in one call', async () => {
  clearAll();
  cleanOldAutoShipBundles();
  for (let i = 0; i < 8; i++) await feedToolEvent('loop_test_tool', true);
  const r = await autoEvolve.runLoop({ force: true, maxRisk: 'low', base: 'main' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.summary, 'summary present');
  assert.ok(typeof r.summary.elapsedMs === 'number', 'elapsedMs counted');
  assert.ok(r.summary.discoveryEvents >= 8, `discoveryEvents >= 8: ${r.summary.discoveryEvents}`);
  assert.ok(r.summary.shippedBundles >= 1, `shippedBundles >= 1: ${r.summary.shippedBundles}`);
  // Verify each phase ran
  assert.ok(r.pass, 'pass phase ran');
  assert.ok(r.approve, 'approve phase ran');
  assert.ok(r.ship, 'ship phase ran');
});

const run_loop_skips_when_user_active = t('runLoop skips when user is active (no force)', async () => {
  clearAll();
  autoEvolve.markActive();
  const r = await autoEvolve.runLoop({ /* no force */ });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.skipped, true);
  assert.ok(r.reason, 'has reason');
});

const run_loop_with_force = t('runLoop with --force bypasses user-active guard', async () => {
  clearAll();
  autoEvolve.markActive();
  for (let i = 0; i < 5; i++) await feedToolEvent('force_loop_tool', true);
  const r = await autoEvolve.runLoop({ force: true });
  assert.strictEqual(r.ok, true, 'force bypasses guard');
  assert.ok(r.summary, 'summary present even with active user');
});

// ─── 5. PR push still requires --apply (safety) ─────────────────────────

const ship_does_not_push = t('autoShipApprovedSkills creates bundles but never pushes to GitHub', async () => {
  clearAll();
  for (let i = 0; i < 6; i++) await feedToolEvent('safety_test_tool', true);
  await discovery.scan({ force: true });
  autoEvolve.autoApproveSafeProposals({ maxRisk: 'low' });
  const r = await autoEvolve.autoShipApprovedSkills({ base: 'main' });
  // All bundles should be on disk, no PR should be pushed
  for (const b of r.bundles) {
    assert.ok(fs.existsSync(b.bundleDir), 'bundle on disk');
    // gh-dry-run.json only appears after explicit push
    assert.ok(!fs.existsSync(path.join(b.bundleDir, 'gh-dry-run.json')), 'no gh-dry-run.json (never pushed)');
  }
});

// ─── Run ──────────────────────────────────────────────────────────────

(async () => {
  console.log('\ntest-auto-loop.js — cron auto-loop end-to-end\n');
  await run(
    pass_with_discovery,
    pass_default_includes_discovery_when_auto,
    approve_low_only,
    ship_creates_bundles,
    ship_no_approved,
    run_loop_end_to_end,
    run_loop_skips_when_user_active,
    run_loop_with_force,
    ship_does_not_push,
  );
  console.log(`\n${passed} passed, ${failed} failed, ${total} total\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
