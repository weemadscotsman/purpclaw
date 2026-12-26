// test-cryosleep-roundtrip.js
// End-to-end Cryosleep round-trip test per CRYOSLEEP_PLAN.md §10 step 8.
// Captures real state via extractors, writes via writer, reads via reader,
// restores via restorers, asserts the chain holds together.

'use strict';

const fs   = require('fs');
const fsp  = require('fs/promises');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname);

const extractors = require('../../lib/cryosleep/extractors');
const writer = require('../../lib/cryosleep/bundle-writer');
const reader = require('../../lib/cryosleep/bundle-reader');
const restorers = require('../../lib/cryosleep/restorers');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

function makeFixtureState() {
  return {
    supervisor: { plan: { iter: 7, next: 'act' }, pillars: { spawned: 2, dormant: 7 }, turnId: 'turn-X' },
    souls: [
      { soulId: 'soul-arch', role: 'Architect', fatigue: 0.1 },
      { soulId: 'soul-bld',  role: 'Builder',   fatigue: 0.4 }
    ],
    workflow: { workflowId: 'wf-1', nodeId: 'n-3', status: 'IN_FLIGHT', runId: 'r-1', taskId: 't-1' },
    steering: { capsuleId: 'cap-A', rules: ['FORBID never mock'] },
    parliament: { history: { minimax: 12, openai: 3, anthropic: 5 } },
    benchmarksDelta: [
      { provider: 'minimax', taskType: 'coding', ok: true, ms: 850 },
      { provider: 'openai',  taskType: 'coding', ok: false, ms: 1200 }
    ],
    conversations: [{ chatId: 'c-1', messages: 5 }, { chatId: 'c-2', messages: 2 }],
    cronPending: [{ name: 'tick', nextRun: 1700000000 }, { name: 'audio', nextRun: 1700003600 }],
    leases: []
  };
}

async function test_write_read_roundtrip() {
  console.log('--- write → read round-trip ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    const state = makeFixtureState();
    const ctx = {
      trigger: 'manual', purpclawVersion: '0.5.0', pid: process.pid,
      activeGoals: ['goal-1'], activeSouls: ['soul-arch', 'soul-bld'],
      openLeases: 0, state
    };
    const w = await writer.write(ctx, { rootDir: root, now: new Date('2026-08-16T12:00:00.000Z') });
    const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    assert(r.manifest.sha256 === w.checksum, 'manifest.sha256 matches writer.checksum');
    assert(r.manifest.fileCount === 9, 'manifest has 9 subfiles');
    // Per-subsystem state preservation
    assert(r.replay.supervisor.plan.iter === 7, 'supervisor plan.iter preserved');
    assert(r.replay.souls.length === 2, 'souls count preserved');
    assert(r.replay.workflow.runId === 'r-1', 'workflow runId preserved');
    assert(r.replay.steering.capsuleId === 'cap-A', 'steering capsuleId preserved');
    assert(Object.keys(r.replay.parliament.history).length === 3, 'parliament history has 3 providers');
    assert(r.replay.benchmarksDelta.length === 2, 'benchmarksDelta count preserved');
    assert(r.replay.conversations.length === 2, 'conversations count preserved');
    assert(r.replay.cronPending.length === 2, 'cronPending count preserved');
    return { root, w, r };
  } finally { /* root cleaned in caller */ }
}

async function test_capture_write_read_restore() {
  console.log('--- capture → write → read → restore full chain ---');
  const { spawnSync } = require('child_process');
  const tmp = path.join(os.tmpdir(), 'cryosleep-rt-chain-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(tmp, { recursive: true });
  const script = `
    const path = require('path');
    process.env.PURP_DIR = ${JSON.stringify(tmp)};
    const ext = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/extractors'))});
    const w = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/bundle-writer'))});
    const r = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/bundle-reader'))});
    const rest = require(${JSON.stringify(path.join(ROOT, 'lib/cryosleep/restorers'))});
    (async () => {
      // 1. Capture (empty in this isolated env, so we use a fixture)
      const fixture = {
        supervisor: { plan: { iter: 1 }, pillars: { spawned: 0, dormant: 9 } },
        souls: [{ soulId: 'a' }], workflow: null, steering: null,
        parliament: null, benchmarksDelta: [], conversations: [],
        cronPending: [], leases: []
      };
      // 2. Write
      const ctx = { trigger: 'manual', purpclawVersion: '0.5.0', pid: 1,
                    activeGoals: [], activeSouls: ['a'], openLeases: 0, state: fixture };
      const wRes = await w.write(ctx, { rootDir: ${JSON.stringify(tmp)} });
      // 3. Read
      const rRes = await r.read({ rootDir: ${JSON.stringify(tmp)}, sleepId: wRes.sleepId, forceVersionSkip: true });
      // 4. Restore
      const restore = await rest.restoreAll(rRes.replay);
      // 5. Re-read after restore: re-running capture in this isolated env
      //    will still be empty, but the restore call itself should not error.
      process.stdout.write(JSON.stringify({
        wroteSize: wRes.size,
        wroteChecksum: wRes.checksum,
        readValidation: rRes.validation,
        readReplayKeys: Object.keys(rRes.replay),
        restoreApplied: restore.applied.length,
        restoreSkipped: restore.skipped.length,
        restoreErrors: restore.errors.length
      }));
    })().catch(e => { console.error('CHAIN_FAIL', e.message); process.exit(2); });
  `;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: tmp });
  if (r.status !== 0) {
    assert(false, 'chain script exited 0 (status was ' + r.status + ')');
    console.error(r.stderr);
  } else {
    const out = JSON.parse(r.stdout);
    assert(out.wroteSize > 0, 'write produced bytes (' + out.wroteSize + ')');
    assert(typeof out.wroteChecksum === 'string' && out.wroteChecksum.length === 64, 'write produced 64-char sha256');
    assert(out.readValidation.schema === 'ok', 'read validation.schema === ok');
    assert(out.readValidation.checksum === 'ok', 'read validation.checksum === ok');
    assert(out.readReplayKeys.length >= 9, 'read replay has >= 9 keys (subsystem + meta)');
    assert(out.restoreApplied + out.restoreSkipped === 10, 'restore addresses 10 subsystems');
    assert(out.restoreErrors === 0, 'restore produced 0 errors');
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

async function test_corruption_recovery_via_roundtrip() {
  console.log('--- write → tamper → read (rejected) → restore prev bundle ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-tamper-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    const w1 = await writer.write({
      trigger: 'manual', purpclawVersion: '0.5.0', pid: 1,
      activeGoals: [], activeSouls: ['s'], openLeases: 0,
      state: { supervisor: null, souls: [{ soulId: 's' }], workflow: null, steering: null, parliament: null, benchmarksDelta: [], conversations: [], cronPending: [], leases: [] }
    }, { rootDir: root, now: new Date('2026-08-16T08:00:00.000Z') });
    const w2 = await writer.write({
      trigger: 'manual', purpclawVersion: '0.5.0', pid: 1,
      activeGoals: [], activeSouls: ['s'], openLeases: 0,
      state: { supervisor: null, souls: [{ soulId: 's' }], workflow: null, steering: null, parliament: null, benchmarksDelta: [], conversations: [], cronPending: [], leases: [] }
    }, { rootDir: root, now: new Date('2026-08-16T09:00:00.000Z') });
    // Tamper w2's souls.json
    const tampered = path.join(root, w2.sleepId, 'souls.json');
    await fsp.writeFile(tampered, '[{"soulId":"EVIL","role":"Hacker","fatigue":0}]\n', 'utf8');
    // Read w2 → checksum mismatch
    let threw = null;
    try { await reader.read({ rootDir: root, sleepId: w2.sleepId, forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_CHECKSUM_MISMATCH', 'tampered w2 rejected at checksum gate');
    // Read w1 (untouched) → ok
    const r1 = await reader.read({ rootDir: root, sleepId: w1.sleepId, forceVersionSkip: true });
    assert(r1.manifest.sha256 === w1.checksum, 'untouched w1 still readable');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_idempotency_write_read_write_read() {
  console.log('--- write → read → write → read same content ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-idem-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    const state = makeFixtureState();
    const ctx = { trigger: 'manual', purpclawVersion: '0.5.0', pid: 1, activeGoals: [], activeSouls: [], openLeases: 0, state };
    const w1 = await writer.write(ctx, { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const r1 = await reader.read({ rootDir: root, sleepId: w1.sleepId, forceVersionSkip: true });
    // Round-trip back: feed r1.replay into a new write
    const ctx2 = { ...ctx, state: r1.replay };
    const w2 = await writer.write(ctx2, { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const r2 = await reader.read({ rootDir: root, sleepId: w2.sleepId, forceVersionSkip: true });
    // State is preserved across round-trip
    assert(r2.replay.supervisor.plan.iter === r1.replay.supervisor.plan.iter, 'plan.iter stable across 2 writes');
    assert(r2.replay.souls.length === r1.replay.souls.length, 'souls length stable');
    assert(r2.replay.benchmarksDelta.length === r1.replay.benchmarksDelta.length, 'benchmarks length stable');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_gc_old_bundles_after_roundtrip() {
  console.log('--- write 5 → gc 3 ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-gc-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    for (let i = 0; i < 5; i++) {
      await writer.write({
        trigger: 'manual', purpclawVersion: '0.5.0', pid: 1, activeGoals: [], activeSouls: [], openLeases: 0,
        state: { supervisor: null, souls: [], workflow: null, steering: null, parliament: null, benchmarksDelta: [], conversations: [], cronPending: [], leases: [] }
      }, { rootDir: root, now: new Date(`2026-08-16T10:0${i}:00.000Z`) });
    }
    const removed = await writer.gcOldBundles(root, 3);
    assert(removed.length === 2, 'gc removed 2 bundles, kept 3');
    const remaining = (await fsp.readdir(root, { withFileTypes: true }))
      .filter(d => d.isDirectory() && /sleep-\d+$/.test(d.name));
    assert(remaining.length === 3, '3 bundles remain on disk');
    // Reading the most recent should still work
    const r = await reader.read({ rootDir: root, forceVersionSkip: true });
    assert(r.sleepId.endsWith('sleep-005'), 'most recent is sleep-005');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_extractors_writer_reader_consistent_shape() {
  console.log('--- extractors output feeds writer feeds reader without shape change ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-shape-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    const captured = extractors.captureAll();
    const ctx = { trigger: 'manual', purpclawVersion: '0.5.0', pid: 1, activeGoals: [], activeSouls: [], openLeases: 0, state: captured };
    const w = await writer.write(ctx, { rootDir: root, now: new Date('2026-08-16T11:00:00.000Z') });
    const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    // Round-trip should be a no-op for the shape
    assert(typeof r.replay.supervisor === 'object' || r.replay.supervisor === null, 'supervisor shape preserved');
    assert(Array.isArray(r.replay.souls), 'souls is array');
    assert(Array.isArray(r.replay.benchmarksDelta), 'benchmarksDelta is array');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_manifest_sha256_matches_recomputed() {
  console.log('--- manifest.sha256 matches recompute from subfiles ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-sha-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    const w = await writer.write({
      trigger: 'manual', purpclawVersion: '0.5.0', pid: 1, activeGoals: [], activeSouls: [], openLeases: 0,
      state: { supervisor: null, souls: [], workflow: null, steering: null, parliament: null, benchmarksDelta: [], conversations: [], cronPending: [], leases: [] }
    }, { rootDir: root, now: new Date('2026-08-16T12:00:00.000Z') });
    const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    // Recompute from subfiles using the same algorithm
    const h = crypto.createHash('sha256');
    for (const f of r.manifest.files) {
      const bytes = await fsp.readFile(path.join(r.path, f.name));
      h.update(f.name); h.update('\0');
      h.update(crypto.createHash('sha256').update(bytes).digest('hex'));
      h.update('\0');
    }
    const recomputed = h.digest('hex');
    assert(recomputed === r.manifest.sha256, 'recomputed sha256 matches manifest');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_real_repo_capture_write_read() {
  console.log('--- real-repo extractors → writer → reader end-to-end ---');
  const root = path.join(os.tmpdir(), 'cryosleep-rt-real-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  try {
    // Use the real extractors in the real repo
    const captured = extractors.captureAll();
    // Add a known marker so we can assert preservation
    captured.workflow = { workflowId: 'wf-test-1', status: 'IN_FLIGHT' };
    captured.steering = { capsuleId: 'cap-roundtrip-test' };
    const ctx = { trigger: 'manual', purpclawVersion: '0.5.0', pid: 1,
                  activeGoals: [], activeSouls: ['s'], openLeases: 0, state: captured };
    const w = await writer.write(ctx, { rootDir: root, now: new Date('2026-08-16T13:00:00.000Z') });
    const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    assert(r.replay.workflow.workflowId === 'wf-test-1', 'real-repo workflow marker preserved');
    assert(r.replay.steering.capsuleId === 'cap-roundtrip-test', 'real-repo steering marker preserved');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function main() {
  console.log('CRYOSLEEP ROUND-TRIP TESTS');
  try {
    await test_write_read_roundtrip();
    await test_capture_write_read_restore();
    await test_corruption_recovery_via_roundtrip();
    await test_idempotency_write_read_write_read();
    await test_gc_old_bundles_after_roundtrip();
    await test_extractors_writer_reader_consistent_shape();
    await test_manifest_sha256_matches_recomputed();
    await test_real_repo_capture_write_read();
  } finally { /* tmp dirs cleaned per test */ }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
