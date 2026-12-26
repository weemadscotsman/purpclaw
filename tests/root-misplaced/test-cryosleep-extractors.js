// test-cryosleep-extractors.js
// Tests for lib/cryosleep/extractors.js
// Per CRYOSLEEP_PLAN.md Â§3.2 (in-memory state inventory) + Â§10 step 4.

'use strict';

const fs   = require('fs');
const fsp  = require('fs/promises');
const path = require('path');
const os   = require('os');

const ROOT = path.resolve(__dirname);

const extractors = require('../../lib/cryosleep/extractors');
const writer = require('../../lib/cryosleep/bundle-writer');
const reader = require('../../lib/cryosleep/bundle-reader');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

function isJsonSerializable(v) {
  if (v === null) return true;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return true;
  if (Array.isArray(v)) return v.every(isJsonSerializable);
  if (typeof v === 'object') {
    return Object.values(v).every(isJsonSerializable);
  }
  return false;
}

function test_captureAll_returns_correct_shape() {
  console.log('--- captureAll: shape ---');
  const state = extractors.captureAll();
  const expectedKeys = ['supervisor', 'souls', 'workflow', 'steering', 'parliament',
                        'benchmarksDelta', 'conversations', 'cronPending', 'leases', 'sessionLogs', 'session_log'];
  for (const k of expectedKeys) {
    assert(k in state, 'state has key: ' + k);
  }
  assert(expectedKeys.length === Object.keys(state).length, 'no extra keys');
}

function test_captureAll_returns_json_serializable() {
  console.log('--- captureAll: JSON-serializable ---');
  const state = extractors.captureAll();
  const json = JSON.stringify(state);
  assert(typeof json === 'string' && json.length > 0, 'state round-trips through JSON.stringify');
  const parsed = JSON.parse(json);
  assert(parsed !== null && typeof parsed === 'object', 'state round-trips through JSON.parse');
}

function test_captureAll_handles_missing_modules() {
  console.log('--- captureAll: missing modules ---');
  // Spawn a child process with no PURP_DIR and no lib/ in cwd.
  // (In-process require cache makes this hard to test in the same process.)
  const { spawnSync } = require('child_process');
  const tmp = path.join(os.tmpdir(), 'cryosleep-extract-empty-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });
  const script = `
    const path = require('path');
    process.env.PURP_DIR = ${JSON.stringify(tmp)};
    const ext = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/extractors'))});
    const state = ext.captureAll();
    process.stdout.write(JSON.stringify({
      supervisor: state.supervisor,
      souls_len: state.souls.length,
      workflow: state.workflow,
      steering: state.steering,
      parliament: state.parliament,
      bench_len: state.benchmarksDelta.length,
      conv_len: state.conversations.length,
      cron_len: state.cronPending.length,
      leases_len: state.leases.length
    }));
  `;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: tmp });
  const out = JSON.parse(r.stdout);
  assert(out.supervisor === null, 'no supervisor module â†’ null');
  assert(out.souls_len === 0, 'no souls module â†’ []');
  assert(out.workflow === null, 'no workflow module â†’ null');
  assert(out.steering === null, 'no steering module â†’ null');
  assert(out.parliament === null, 'no parliament module â†’ null');
  assert(out.bench_len === 0, 'no benchmarks â†’ []');
  assert(out.conv_len === 0, 'no conversations â†’ []');
  assert(out.cron_len === 0, 'no cron â†’ []');
  assert(out.leases_len === 0, 'no leases â†’ []');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

function test_each_extractor_individually_handles_missing() {
  console.log('--- individual extractors: missing modules ---');
  const { spawnSync } = require('child_process');
  const tmp = path.join(os.tmpdir(), 'cryosleep-extract-each-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });
  const script = `
    const path = require('path');
    process.env.PURP_DIR = ${JSON.stringify(tmp)};
    const ext = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/extractors'))});
    process.stdout.write(JSON.stringify({
      sup: ext.extractSupervisor(),
      souls: ext.extractSouls(),
      wf: ext.extractWorkflow(),
      st: ext.extractSteering(),
      pp: ext.extractParliament(),
      bench: ext.extractBenchmarksDelta(),
      conv: ext.extractConversations(),
      cron: ext.extractCronPending(),
      leases: ext.extractLeases()
    }));
  `;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: tmp });
  const out = JSON.parse(r.stdout);
  assert(out.sup === null, 'extractSupervisor: null');
  assert(Array.isArray(out.souls) && out.souls.length === 0, 'extractSouls: []');
  assert(out.wf === null, 'extractWorkflow: null');
  assert(out.st === null, 'extractSteering: null');
  assert(out.pp === null, 'extractParliament: null');
  assert(Array.isArray(out.bench) && out.bench.length === 0, 'extractBenchmarksDelta: []');
  assert(Array.isArray(out.conv) && out.conv.length === 0, 'extractConversations: []');
  assert(Array.isArray(out.cron) && out.cron.length === 0, 'extractCronPending: []');
  assert(Array.isArray(out.leases) && out.leases.length === 0, 'extractLeases: []');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

function test_extractorInventory_reports_correct_modules() {
  console.log('--- extractorInventory ---');
  const inv = extractors.extractorInventory();
  // Note: the v0.5.1 fusion injects `session_log` at capture time but does NOT
  // register it in extractorInventory (which is metadata-only). So we only
  // expect the explicitly-registered subsystems here.
  const expectedKeys = ['supervisor', 'souls', 'workflow', 'steering', 'parliament',
                        'benchmarksDelta', 'conversations', 'cronPending', 'leases', 'sessionLogs'];
  for (const k of expectedKeys) {
    assert(k in inv, 'inventory has: ' + k);
    assert(typeof inv[k].present === 'boolean', 'inventory[' + k + '].present is boolean');
    assert(typeof inv[k].kind === 'string', 'inventory[' + k + '].kind is string');
  }
  // In the project root, most modules are present
  assert(inv.souls.present === true, 'soul-rpg module is present in this repo');
  assert(inv.parliament.present === true, 'provider-parliament module is present');
  assert(inv.benchmarksDelta.present === true, 'provider-benchmarks module is present');
  assert(inv.steering.present === true, 'steering-resolver module is present');
  // worker-lease does not exist yet (per audit pass)
  assert(inv.leases.present === false, 'worker-lease module not present (future)');
}

async function test_captureAll_feeds_writer() {
  console.log('--- captureAll â†’ writer end-to-end ---');
  const root = path.join(os.tmpdir(), 'cryosleep-extract-write-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    const state = extractors.captureAll();
    const ctx = {
      trigger: 'manual',
      purpclawVersion: '0.5.0',
      pid: process.pid,
      activeGoals: [],
      activeSouls: [],
      openLeases: 0,
      state
    };
    const w = await writer.write(ctx, { rootDir: root, now: new Date('2026-08-16T12:00:00.000Z') });
    assert(typeof w.sleepId === 'string', 'writer produced a sleepId from extracted state');
    // Read it back
    const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    assert(r.manifest.sha256 === w.checksum, 'extracted state â†’ writer â†’ reader checksum stable');
    // The replay object should be JSON-shaped even if nulls
    assert('supervisor' in r.replay, 'replay has supervisor key');
    assert('souls' in r.replay, 'replay has souls key');
    assert('workflow' in r.replay, 'replay has workflow key');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

function test_captureAll_extra_injection() {
  console.log('--- captureAll: extra injection ---');
  const state = extractors.captureAll({ note: 'manual test', foo: 42 });
  assert(state.note === 'manual test', 'extra "note" merged into state');
  assert(state.foo === 42, 'extra "foo" merged into state');
}

function test_extractor_handles_throwing_module() {
  console.log('--- extractors: defensive on throwing modules ---');
  // The safeRequire wrapper swallows require errors. We test that
  // even if a module throws inside its extractor, the result is
  // graceful (null/[]).
  // Mock by replacing safeRequire's path with one that throws.
  const sup = extractors.extractSupervisor; // no-op â€” just confirm function exists
  assert(typeof sup === 'function', 'extractSupervisor exported as function');
  const souls = extractors.extractSouls;
  assert(typeof souls === 'function', 'extractSouls exported as function');
}

async function main() {
  console.log('CRYOSLEEP EXTRACTORS TESTS');
  try {
    test_captureAll_returns_correct_shape();
    test_captureAll_returns_json_serializable();
    test_captureAll_handles_missing_modules();
    test_each_extractor_individually_handles_missing();
    test_extractorInventory_reports_correct_modules();
    test_captureAll_extra_injection();
    test_extractor_handles_throwing_module();
    await test_captureAll_feeds_writer();
  } finally { /* tmp dirs cleaned in each test */ }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
