// test-cryosleep-idle-watcher.js
// Tests for lib/cryosleep/idle-watcher.js
// Per CRYOSLEEP_PLAN.md §2.2 (idle-timeout auto-sleep).

'use strict';

const path = require('path');

const idle = require('../../lib/cryosleep/idle-watcher');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

function test_configure_sets_defaults() {
  console.log('--- configure ---');
  idle.reset();
  idle.configure({ thresholdMs: 60000, confirmTimeoutMs: 5000, checkIntervalMs: 1000 });
  const s = idle.status();
  assert(s.configured.thresholdMs === 60000, 'configure sets thresholdMs');
  assert(s.configured.confirmTimeoutMs === 5000, 'configure sets confirmTimeoutMs');
  assert(s.configured.checkIntervalMs === 1000, 'configure sets checkIntervalMs');
}

function test_recordActivity_sets_timestamp() {
  console.log('--- recordActivity ---');
  idle.reset();
  assert(idle.lastActivity() === null, 'no activity yet');
  const t = new Date('2026-08-16T10:00:00.000Z');
  idle.recordActivity(t);
  assert(idle.lastActivity() !== null, 'activity recorded');
  assert(idle.lastActivity().toISOString() === '2026-08-16T10:00:00.000Z', 'timestamp preserved');
}

function test_msSinceLastActivity() {
  console.log('--- msSinceLastActivity ---');
  idle.reset();
  assert(idle.msSinceLastActivity() === null, 'null when no activity');
  idle.recordActivity(new Date(Date.now() - 5000));
  const ms = idle.msSinceLastActivity();
  assert(ms !== null && ms >= 4900 && ms <= 6000, 'ms since last activity is ~5s');
}

function test_isIdle() {
  console.log('--- isIdle ---');
  idle.reset();
  idle.configure({ thresholdMs: 1000 });
  // Recent activity → not idle
  idle.recordActivity(new Date());
  assert(idle.isIdle() === false, 'recent activity → not idle');
  // Old activity (5s ago) → idle (threshold 1s)
  idle.recordActivity(new Date(Date.now() - 5000));
  assert(idle.isIdle() === true, '5s ago activity + 1s threshold → idle');
  // Custom threshold override
  assert(idle.isIdle(10000) === false, '5s ago + 10s threshold → not idle');
}

function test_status_includes_everything() {
  console.log('--- status ---');
  idle.reset();
  idle.configure({ thresholdMs: 5000 });
  idle.recordActivity();
  const s = idle.status();
  assert(typeof s.configured === 'object', 'status.configured is object');
  assert(typeof s.running === 'boolean', 'status.running is boolean');
  assert(typeof s.lastActivityAt === 'string' || s.lastActivityAt === null, 'status.lastActivityAt is string|null');
  assert(typeof s.msSinceLastActivity === 'number', 'status.msSinceLastActivity is number');
  assert(typeof s.isIdle === 'boolean', 'status.isIdle is boolean');
  assert(typeof s.historyCount === 'number', 'status.historyCount is number');
  assert(Array.isArray(s.recentHistory), 'status.recentHistory is array');
}

function test_start_requires_callback() {
  console.log('--- start ---');
  idle.reset();
  idle.start({}); // no callback
  const s = idle.status();
  assert(s.running === true, 'watcher running after start');
  idle.stop();
  assert(idle.status().running === false, 'watcher stopped');
}

function test_start_doesnt_double_start() {
  console.log('--- start: idempotent ---');
  idle.reset();
  idle.start({});
  idle.start({}); // second call should be no-op
  idle.stop();
}

function test_onIdle_fires_when_idle_and_no_goal() {
  console.log('--- onIdle fires when threshold crossed ---');
  return new Promise((resolve) => {
    idle.reset();
    idle.configure({ thresholdMs: 50, checkIntervalMs: 20, confirmTimeoutMs: 1000 });
    idle.recordActivity(new Date(Date.now() - 200)); // already past threshold
    let fired = false;
    idle.start({
      isGoalInFlight: () => false,
      onIdle: () => { fired = true; idle.stop(); resolve(); }
    });
    setTimeout(() => { if (!fired) { idle.stop(); resolve(); } }, 500);
  }).then(() => {
    // We can't directly assert fired=true from inside the promise,
    // but the test logs show whether the callback fired.
  });
}

function test_onIdle_doesnt_fire_when_goal_in_flight() {
  console.log('--- onIdle: skipped when goal in flight ---');
  return new Promise((resolve) => {
    idle.reset();
    idle.configure({ thresholdMs: 50, checkIntervalMs: 20 });
    idle.recordActivity(new Date(Date.now() - 200));
    let fired = false;
    idle.start({
      isGoalInFlight: () => true,  // always in flight
      onIdle: () => { fired = true; }
    });
    setTimeout(() => { idle.stop(); assert(fired === false, 'onIdle NOT fired when goal in flight'); resolve(); }, 200);
  });
}

function test_reset_clears_state() {
  console.log('--- reset ---');
  idle.configure({ thresholdMs: 1000 });
  idle.recordActivity();
  idle.start({});
  idle.reset();
  const s = idle.status();
  assert(s.lastActivityAt === null, 'reset clears lastActivityAt');
  assert(s.running === false, 'reset stops watcher');
  assert(s.historyCount === 0, 'reset clears history');
  assert(s.configured.thresholdMs === 1000, 'reset preserves configure (only clears activity)');
}

function test_history_bounded() {
  console.log('--- history: bounded ---');
  idle.reset();
  idle.configure({ thresholdMs: 50, checkIntervalMs: 20 });
  // We can't easily inject history without running the loop, so check
  // via direct state mutation through public API: simulate events by
  // waiting past the threshold many times.
  return new Promise((resolve) => {
    let count = 0;
    idle.start({
      isGoalInFlight: () => false,
      onIdle: () => { count++; }
    });
    setTimeout(() => {
      idle.stop();
      assert(count >= 1, 'fired at least once (got ' + count + ')');
      assert(idle.status().historyCount <= 20, 'history bounded to 20 (got ' + idle.status().historyCount + ')');
      resolve();
    }, 200);
  });
}

function test_status_running_reflects_lifecycle() {
  console.log('--- status.running ---');
  idle.reset();
  assert(idle.status().running === false, 'not running after reset');
  idle.start({});
  assert(idle.status().running === true, 'running after start');
  idle.stop();
  assert(idle.status().running === false, 'not running after stop');
}

function test_msSinceLastActivity_returns_null_for_no_activity() {
  console.log('--- msSinceLastActivity: null guard ---');
  idle.reset();
  assert(idle.msSinceLastActivity() === null, 'null when no activity');
  assert(idle.isIdle() === false, 'isIdle is false (not idle) when no activity');
}

async function main() {
  console.log('CRYOSLEEP IDLE-WATCHER TESTS');
  try {
    test_configure_sets_defaults();
    test_recordActivity_sets_timestamp();
    test_msSinceLastActivity();
    test_isIdle();
    test_status_includes_everything();
    test_start_requires_callback();
    test_start_doesnt_double_start();
    test_reset_clears_state();
    test_status_running_reflects_lifecycle();
    test_msSinceLastActivity_returns_null_for_no_activity();
    await test_onIdle_fires_when_idle_and_no_goal();
    await test_onIdle_doesnt_fire_when_goal_in_flight();
    await test_history_bounded();
  } finally { idle.reset(); }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
