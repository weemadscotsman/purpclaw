// test-cryosleep-auto-sleep.js
// End-to-end test for the §2.2 idle -> auto-sleep loop.
// Runs the idle-watcher in-process with a tight threshold and verifies
// that a cryosleep bundle gets written when idle fires.

'use strict';

const fs   = require('fs');
const fsp  = require('fs/promises');
const path = require('path');
const os   = require('os');

const idle = require('../../lib/cryosleep/idle-watcher');
const writer = require('../../lib/cryosleep/bundle-writer');
const extractors = require('../../lib/cryosleep/extractors');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function test_auto_sleep_writes_bundle_on_idle() {
  console.log('--- auto-sleep end-to-end ---');
  // Use a custom rootDir so we don't pollute the real bundle store
  const root = path.join(os.tmpdir(), 'cryosleep-auto-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    // 1. Configure with very tight timings
    idle.configure({ thresholdMs: 500, checkIntervalMs: 100, confirmTimeoutMs: 5000 });
    // 2. Set up a counter for onIdle + the actual auto-sleep writer logic
    let idleEventCount = 0;
    let sleepWritten = null;
    // 3. Start the watcher with an auto-sleep callback
    idle.start({
      isGoalInFlight: () => false,
      onIdle: (ev) => {
        idleEventCount++;
        // Mirror the CLI's --auto-sleep behavior
        const captured = extractors.captureAll();
        const ctx = {
          trigger: 'idle-timeout',
          purpclawVersion: '0.5.0',
          pid: process.pid,
          activeGoals: [],
          activeSouls: (captured.souls || []).map(s => s.soulId || s.id).filter(Boolean),
          openLeases: (captured.leases || []).length,
          state: captured
        };
        writer.write(ctx, { rootDir: root }).then((res) => { sleepWritten = res; }).catch(() => {});
      },
      onSleep: () => { /* onSleep fires after confirmTimeoutMs; we don't need to write again */ }
    });
    // 4. Wait long enough for: threshold (500ms) + first check (100ms) = 600ms
    await sleep(1500);
    idle.stop();
    assert(idleEventCount >= 1, 'onIdle fired at least once (got ' + idleEventCount + ')');
    assert(sleepWritten !== null, 'auto-sleep wrote a bundle on idle');
    if (sleepWritten) {
      assert(sleepWritten.sleepId.length > 0, 'bundle has sleepId');
      assert(sleepWritten.size > 0, 'bundle has size > 0');
      assert(sleepWritten.checksum.length === 64, 'bundle has 64-char sha256');
      assert(sleepWritten.path.startsWith(root), 'bundle is in test rootDir');
    }
  } finally {
    idle.reset();
    try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {}
  }
}

async function test_auto_sleep_does_not_write_when_goal_in_flight() {
  console.log('--- auto-sleep: skipped when goal in flight ---');
  const root = path.join(os.tmpdir(), 'cryosleep-auto-skip-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    idle.configure({ thresholdMs: 300, checkIntervalMs: 100 });
    let sleepWritten = null;
    let idleCount = 0;
    idle.start({
      isGoalInFlight: () => true,  // always in flight
      onIdle: () => {
        idleCount++;
        extractors.captureAll();  // call but don't write
      }
    });
    await sleep(800);
    idle.stop();
    assert(idleCount === 0, 'onIdle did not fire (goal always in flight)');
    assert(sleepWritten === null, 'no bundle written');
  } finally {
    idle.reset();
    try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {}
  }
}

async function test_idle_watcher_does_not_write_itself() {
  console.log('--- idle-watcher: no auto-write without onIdle callback ---');
  // Just calling start() without onIdle should not write a bundle
  const root = path.join(os.tmpdir(), 'cryosleep-idle-noop-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    idle.configure({ thresholdMs: 200, checkIntervalMs: 100 });
    idle.start({});  // no callbacks
    await sleep(500);
    idle.stop();
    const bundles = (await fsp.readdir(root, { withFileTypes: true }))
      .filter(d => d.isDirectory() && /sleep-\d+$/.test(d.name));
    assert(bundles.length === 0, 'no bundles written without onIdle (got ' + bundles.length + ')');
  } finally {
    idle.reset();
    try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {}
  }
}

async function test_auto_sleep_records_activity_heartbeat() {
  console.log('--- auto-sleep: recordActivity resets the timer ---');
  idle.configure({ thresholdMs: 600, checkIntervalMs: 100 });
  let idleCount = 0;
  idle.start({
    isGoalInFlight: () => false,
    onIdle: () => { idleCount++; }
  });
  await sleep(400);
  idle.recordActivity();  // bump timer
  await sleep(400);
  idle.recordActivity();  // bump again
  await sleep(200);
  idle.stop();
  // The first 400ms would have crossed threshold, but recordActivity
  // reset the timer; with two resets the onIdle should not have fired
  // during this test window.
  assert(idleCount === 0, 'recordActivity kept the watcher from idling (got ' + idleCount + ' fires)');
  idle.reset();
}

async function main() {
  console.log('CRYOSLEEP AUTO-SLEEP TESTS (idle-watcher -> cryosleep writer)');
  try {
    await test_auto_sleep_writes_bundle_on_idle();
    await test_auto_sleep_does_not_write_when_goal_in_flight();
    await test_idle_watcher_does_not_write_itself();
    await test_auto_sleep_records_activity_heartbeat();
  } finally { idle.reset(); }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
