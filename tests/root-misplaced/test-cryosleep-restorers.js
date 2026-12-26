// test-cryosleep-restorers.js
// Tests for lib/cryosleep/restorers.js
// Per CRYOSLEEP_PLAN.md Â§10 step 5.

'use strict';

const fs   = require('fs');
const fsp  = require('fs/promises');
const path = require('path');
const os   = require('os');

const ROOT = path.resolve(__dirname);

const restorers = require('../../lib/cryosleep/restorers');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

function makeFixtureReplay() {
  return {
    sleepId: '2026-08-16T11:00:00-000Z-sleep-001',
    startedAt: '2026-08-16T11:00:00.000Z',
    completedAt: '2026-08-16T11:00:01.000Z',
    trigger: 'manual',
    pid: 12345,
    purpclawVersion: '0.5.0',
    activeGoals: ['goal-1'],
    activeSouls: ['soul-arch'],
    openLeases: 0,
    supervisor: { plan: { iter: 7 }, pillars: { spawned: 2, dormant: 7 }, turnId: 'turn-99' },
    souls: [{ soulId: 'soul-arch', role: 'Architect', fatigue: 0.1 }],
    workflow: { workflowId: 'wf-1', nodeId: 'n-3', status: 'IN_FLIGHT', runId: 'r-1', taskId: 't-1' },
    steering: { capsuleId: 'cap-A', rules: ['FORBID never mock'] },
    parliament: { history: { minimax: 5 } },
    benchmarksDelta: [{ provider: 'minimax', taskType: 'coding', ok: true, ms: 850 }],
    conversations: [{ chatId: 'c-1', messages: 3 }],
    cronPending: [{ name: 'tick', nextRun: 1700000000 }],
    leases: []
  };
}

async function test_restoreAll_handles_null_replay() {
  console.log('--- restoreAll: null replay ---');
  const r = await restorers.restoreAll(null);
  assert(r.total === 10, 'total subsystems = 10');
  assert(r.skipped.length === 10, 'all 10 skipped (null replay)');
  assert(r.applied.length === 0, '0 applied');
  assert(r.errors.length === 0, '0 errors');
}

async function test_restoreAll_with_empty_replay() {
  console.log('--- restoreAll: empty replay ---');
  const empty = {
    sleepId: 'x', startedAt: 'x', completedAt: 'x', trigger: 'manual', pid: 1,
    purpclawVersion: '0.5.0', activeGoals: [], activeSouls: [], openLeases: 0,
    supervisor: null, souls: [], workflow: null, steering: null,
    parliament: null, benchmarksDelta: [], conversations: [],
    cronPending: [], leases: []
  };
  const r = await restorers.restoreAll(empty);
  assert(r.applied.length === 0, 'empty replay â†’ 0 applied');
  assert(r.skipped.length === 10, 'empty replay â†’ 10 skipped');
  assert(r.errors.length === 0, '0 errors');
}

async function test_restoreAll_in_isolated_env() {
  console.log('--- restoreAll: missing modules (isolated env via spawn) ---');
  const { spawnSync } = require('child_process');
  const tmp = path.join(os.tmpdir(), 'cryosleep-restorer-iso-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });
  const script = `
    const path = require('path');
    process.env.PURP_DIR = ${JSON.stringify(tmp)};
    const r = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/restorers'))});
    (async () => {
      const res = await r.restoreAll({
        sleepId: 'x', startedAt: 'x', completedAt: 'x', trigger: 'manual', pid: 1,
        purpclawVersion: '0.5.0', activeGoals: [], activeSouls: [], openLeases: 0,
        supervisor: { plan: { x: 1 } }, souls: [{ soulId: 'a' }], workflow: { workflowId: 'w' },
        steering: { capsuleId: 'c' }, parliament: { history: { x: 1 } },
        benchmarksDelta: [{ provider: 'p' }], conversations: [{ chatId: 'c' }],
        cronPending: [{ name: 'n' }], leases: []
      });
      process.stdout.write(JSON.stringify({
        total: res.total, applied: res.applied, skipped: res.skipped, errors: res.errors
      }));
    })();
  `;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: tmp });
  const out = JSON.parse(r.stdout);
  assert(out.total === 10, '10 subsystems addressed');
  assert(out.errors.length === 0, 'no errors');
  // In an empty tmp dir, all modules are missing â†’ all should be skipped
  assert(out.applied.length === 0, 'no module to apply to â†’ 0 applied');
  assert(out.skipped.length === 10, 'all 10 skipped (no modules)');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

async function test_restoreAll_in_real_repo_uses_module_hooks() {
  console.log('--- restoreAll: real repo, real module hooks ---');
  // In the real repo, most modules are present. The restorers will try
  // to call `adoptPlan`, `replaceActive`, etc. â€” most of these don't
  // exist yet (they're forward-compat hooks), so the result is mostly
  // skipped. The supervisor and steering modules MAY have them.
  const r = await restorers.restoreAll(makeFixtureReplay());
  assert(r.total === 10, '10 subsystems addressed');
  assert(r.errors.length === 0, '0 errors (forward-compat hooks are optional)');
  // At least one subsystem should be applied OR skipped
  assert(r.applied.length + r.skipped.length === 10, 'every subsystem is applied or skipped');
}

function test_planRestore_reports_correctly() {
  console.log('--- planRestore ---');
  const plan = restorers.planRestore(makeFixtureReplay());
  assert(Array.isArray(plan), 'plan is array');
  assert(plan.length === 10, 'plan has 10 entries');
  const sup = plan.find(p => p.subsystem === 'supervisor');
  assert(sup && sup.wouldApply === true, 'supervisor wouldApply: true');
  const empty = plan.find(p => p.subsystem === 'leases');
  assert(empty && empty.wouldApply === false, 'leases (empty) wouldApply: false');
}

function test_planRestore_null_replay() {
  console.log('--- planRestore: null replay ---');
  const plan = restorers.planRestore(null);
  assert(Array.isArray(plan), 'plan is array even for null');
  assert(plan.length === 10, '10 entries even for null');
  assert(plan.every(p => p.wouldApply === false), 'all wouldApply false for null');
}

function test_planRestore_undefined_replay() {
  console.log('--- planRestore: undefined replay ---');
  const plan = restorers.planRestore(undefined);
  assert(plan.length === 10, '10 entries for undefined');
  assert(plan.every(p => p.wouldApply === false), 'all wouldApply false for undefined');
}

function test_individual_restorers_handle_null_state() {
  console.log('--- individual restorers: null state ---');
  assert(restorers.restoreSupervisor(null).status === 'skipped', 'supervisor(null) skipped');
  assert(restorers.restoreSouls(null).status === 'skipped', 'souls(null) skipped');
  assert(restorers.restoreWorkflow(null).status === 'skipped', 'workflow(null) skipped');
  assert(restorers.restoreSteering(null).status === 'skipped', 'steering(null) skipped');
  assert(restorers.restoreParliament(null).status === 'skipped', 'parliament(null) skipped');
  assert(restorers.restoreBenchmarksDelta(null).status === 'skipped', 'benchmarks(null) skipped');
  assert(restorers.restoreConversations(null).status === 'skipped', 'conversations(null) skipped');
  assert(restorers.restoreCronPending(null).status === 'skipped', 'cron(null) skipped');
  assert(restorers.restoreLeases(null).status === 'skipped', 'leases(null) skipped');
}

function test_individual_restorers_handle_empty_arrays() {
  console.log('--- individual restorers: empty array state ---');
  assert(restorers.restoreSouls([]).status === 'skipped', 'souls([]) skipped');
  assert(restorers.restoreBenchmarksDelta([]).status === 'skipped', 'benchmarks([]) skipped');
  assert(restorers.restoreConversations([]).status === 'skipped', 'conversations([]) skipped');
  assert(restorers.restoreCronPending([]).status === 'skipped', 'cron([]) skipped');
  assert(restorers.restoreLeases([]).status === 'skipped', 'leases([]) skipped');
}

function test_restoreAll_idempotent() {
  console.log('--- restoreAll: idempotent (called twice) ---');
  // Run the same restore twice; second call should not change the result
  // structure (it might change applied count, but no errors)
  return restorers.restoreAll(makeFixtureReplay()).then(async (r1) => {
    const r2 = await restorers.restoreAll(makeFixtureReplay());
    assert(r1.errors.length === r2.errors.length, 'errors count stable');
    assert(r1.applied.length + r1.skipped.length === 10, 'first call: 10 addressed');
    assert(r2.applied.length + r2.skipped.length === 10, 'second call: 10 addressed');
  });
}

async function test_restoreSupervisor_handles_real_supervisor_module() {
  console.log('--- restoreSupervisor: real supervisor module ---');
  // In the real repo, the supervisor module exists. The restorer tries
  // adoptPlan/adoptPillars; if those don't exist, it's a skip (not error).
  const r = restorers.restoreSupervisor({ plan: { iter: 5 }, pillars: { spawned: 1 }, turnId: 't-1' });
  assert(r.status === 'skipped' || r.status === 'applied', 'supervisor: skipped or applied (no error)');
  assert(r.subsystem === 'supervisor', 'subsystem = supervisor');
}

function test_module_surface_check() {
  console.log('--- module surface: all 10 restorers exported ---');
  const fns = ['restoreSupervisor', 'restoreSouls', 'restoreWorkflow', 'restoreSteering',
               'restoreParliament', 'restoreBenchmarksDelta', 'restoreConversations',
               'restoreCronPending', 'restoreLeases', 'restoreAll', 'planRestore'];
  for (const fn of fns) {
    assert(typeof restorers[fn] === 'function', fn + ' is a function');
  }
}

async function main() {
  console.log('CRYOSLEEP RESTORERS TESTS');
  try {
    await test_restoreAll_handles_null_replay();
    await test_restoreAll_with_empty_replay();
    await test_restoreAll_in_isolated_env();
    await test_restoreAll_in_real_repo_uses_module_hooks();
    test_planRestore_reports_correctly();
    test_planRestore_null_replay();
    test_planRestore_undefined_replay();
    test_individual_restorers_handle_null_state();
    test_individual_restorers_handle_empty_arrays();
    await test_restoreAll_idempotent();
    await test_restoreSupervisor_handles_real_supervisor_module();
    test_module_surface_check();
  } finally { /* tmp dirs cleaned in each test */ }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
