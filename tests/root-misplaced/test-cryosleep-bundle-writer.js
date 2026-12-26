// test-cryosleep-bundle-writer.js
// Tests for lib/cryosleep/bundle-writer.js
// Per CRYOSLEEP_PLAN.md §4 + §8 acceptance criteria.

'use strict';

const fs   = require('fs');
const fsp  = require('fs/promises');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const writer = require('../../lib/cryosleep/bundle-writer');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

async function makeTmpRoot() {
  const root = path.join(os.tmpdir(), 'purpclaw-cryosleep-test-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  return root;
}

function makeFixture() {
  return {
    trigger: 'manual',
    purpclawVersion: '0.5.0',
    pid: 12345,
    activeGoals: ['goal-1', 'goal-2'],
    activeSouls: ['soul-arch', 'soul-bld'],
    openLeases: 0,
    state: {
      supervisor: { plan: { foo: 'bar' }, pillars: { spawned: 3, dormant: 6 } },
      souls: [
        { soulId: 'soul-arch', role: 'Architect', fatigue: 0.1 },
        { soulId: 'soul-bld',  role: 'Builder',   fatigue: 0.4 }
      ],
      workflow: { workflowId: 'wf-1', nodeId: 'node-7', status: 'IN_FLIGHT', runId: 'r-1', taskId: 't-1' },
      steering: { capsuleId: 'cap-X', rules: ['FORBID never use mock'] },
      parliament: { history: { minimax: 12, openai: 3 } },
      benchmarksDelta: [
        { provider: 'minimax', taskType: 'coding', ok: true, ms: 1200 },
        { provider: 'openai',  taskType: 'coding', ok: false, ms: 900 }
      ],
      conversations: [{ chatId: 'c-1', messages: 5 }],
      cronPending: [{ name: 'hourly-audio', nextRun: 1700000000 }],
      leases: []
    }
  };
}

async function test_validateContext() {
  console.log('--- validateContext ---');
  const issues = writer.validateContext({});
  assert(issues.length >= 4, 'empty context rejected with multiple issues');
  assert(issues.some(i => i.includes('trigger')), 'trigger missing reported');
  assert(issues.some(i => i.includes('purpclawVersion')), 'version missing reported');
  assert(issues.some(i => i.includes('pid')), 'pid missing reported');
  assert(issues.some(i => i.includes('state')), 'state missing reported');
  const bad = writer.validateContext({ trigger: 'nope', purpclawVersion: 'x', pid: 1, state: {} });
  assert(bad.some(i => i.includes('trigger invalid')), 'invalid trigger rejected');
  const ok = writer.validateContext(makeFixture());
  assert(ok.length === 0, 'valid context accepted');
}

async function test_write_creates_structure(rootDir) {
  console.log('--- write: structure ---');
  const ctx = makeFixture();
  const now = new Date('2026-08-16T10:30:00.000Z');
  const res = await writer.write(ctx, { rootDir, now });
  assert(typeof res.sleepId === 'string' && res.sleepId.length > 0, 'sleepId returned');
  assert(/^2026-08-16T10-30-00-000Z-sleep-001$/.test(res.sleepId), 'sleepId format matches plan §4.1');
  assert(res.path.startsWith(rootDir), 'bundle path under rootDir');
  assert(res.size > 0, 'size > 0');
  assert(res.checksum.length === 64, 'sha256 hex is 64 chars');
  const exists = fs.existsSync(res.path);
  assert(exists, 'bundle directory exists on disk');
  const noTmp = !fs.existsSync(res.path + '.tmp');
  assert(noTmp, '.tmp directory removed after rename');
}

async function test_write_writes_all_subfiles(rootDir) {
  console.log('--- write: subfiles ---');
  const res = await writer.write(makeFixture(), {
    rootDir, now: new Date('2026-08-16T10:30:01.000Z')
  });
  const expected = [
    'manifest.json', 'checksum.sha256', 'supervisor.json', 'souls.json',
    'workflow.json', 'steering.json', 'parliament.json',
    'benchmarks-delta.jsonl', 'conversations.json',
    'cron-pending.json', 'leases.json'
  ];
  for (const f of expected) {
    const p = path.join(res.path, f);
    assert(fs.existsSync(p), 'subfile present: ' + f);
  }
}

async function test_write_manifest_fields(rootDir) {
  console.log('--- write: manifest ---');
  const ctx = makeFixture();
  const res = await writer.write(ctx, {
    rootDir, now: new Date('2026-08-16T10:30:02.000Z')
  });
  const m = JSON.parse(await fsp.readFile(path.join(res.path, 'manifest.json'), 'utf8'));
  assert(m.schema === 'purpclaw.cryosleep.manifest.v1', 'manifest schema v1');
  assert(m.trigger === 'manual', 'trigger recorded');
  assert(m.pid === 12345, 'pid recorded');
  assert(m.purpclawVersion === '0.5.0', 'version recorded');
  assert(m.activeGoals.length === 2, 'activeGoals recorded');
  assert(m.activeSouls.length === 2, 'activeSouls recorded');
  assert(m.openLeases === 0, 'openLeases recorded');
  assert(m.sha256 === res.checksum, 'manifest checksum matches returned checksum');
  assert(m.size === res.size, 'manifest size matches returned size');
  assert(typeof m.completedAt === 'string' && m.completedAt.endsWith('Z'), 'completedAt ISO8601 UTC');
}

async function test_checksum_verifies(rootDir) {
  console.log('--- write: checksum ---');
  const res = await writer.write(makeFixture(), {
    rootDir, now: new Date('2026-08-16T10:30:03.000Z')
  });
  // Manually recompute the checksum from the subfiles
  const expected = ['supervisor.json', 'souls.json', 'workflow.json', 'steering.json',
                    'parliament.json', 'benchmarks-delta.jsonl', 'conversations.json',
                    'cron-pending.json', 'leases.json'];
  const h = crypto.createHash('sha256');
  for (const n of expected) {
    const bytes = await fsp.readFile(path.join(res.path, n));
    h.update(n); h.update('\0');
    h.update(crypto.createHash('sha256').update(bytes).digest('hex'));
    h.update('\0');
  }
  const recomputed = h.digest('hex');
  assert(recomputed === res.checksum, 'recomputed checksum matches');
}

async function test_counter_increments() {
  console.log('--- write: counter (isolated rootDir) ---');
  const root = await makeTmpRoot();
  try {
    const r1 = await writer.write(makeFixture(), {
      rootDir: root, now: new Date('2026-08-16T11:00:00.000Z')
    });
    const r2 = await writer.write(makeFixture(), {
      rootDir: root, now: new Date('2026-08-16T11:00:00.000Z')
    });
    assert(r1.sleepId.endsWith('-sleep-001'), 'first write -001');
    assert(r2.sleepId.endsWith('-sleep-002'), 'second write -002 (counter incremented)');
    // Different date starts counter at 001 again (per CRYOSLEEP_PLAN §4.1)
    const r3 = await writer.write(makeFixture(), {
      rootDir: root, now: new Date('2026-08-17T11:00:00.000Z')
    });
    assert(r3.sleepId.endsWith('-sleep-001'), 'new date starts counter at 001');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_refuses_duplicate() {
  console.log('--- write: duplicate refusal (isolated rootDir) ---');
  const root = await makeTmpRoot();
  try {
    // Manually create a sleepId dir to simulate a pre-existing completed sleep
    const existingSleepId = '2026-08-16T13-00-00-000Z-sleep-001';
    await fsp.mkdir(path.join(root, existingSleepId), { recursive: true });
    // Patch nextSleepId to return our existing sleepId
    const realNext = writer.nextSleepId;
    writer.nextSleepId = async () => existingSleepId;
    let threw = null;
    try {
      await writer.write(makeFixture(), {
        rootDir: root, now: new Date('2026-08-16T13:00:00.000Z')
      });
    } catch (e) { threw = e; }
    writer.nextSleepId = realNext;
    assert(threw && threw.code === 'CRYOSLEEP_DUPLICATE_SLEEP',
      'duplicate sleepId throws CRYOSLEEP_DUPLICATE_SLEEP (simulated)');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_index_json_updated() {
  console.log('--- index.json (isolated rootDir) ---');
  const root = await makeTmpRoot();
  try {
    const r1 = await writer.write(makeFixture(), {
      rootDir: root, now: new Date('2026-08-16T14:00:00.000Z')
    });
    const r2 = await writer.write(makeFixture(), {
      rootDir: root, now: new Date('2026-08-16T14:30:00.000Z')
    });
    const idx = JSON.parse(await fsp.readFile(path.join(root, 'index.json'), 'utf8'));
    assert(idx.schema === 'purpclaw.cryosleep.index.v1', 'index schema v1');
    assert(idx.lastSleepId === r2.sleepId, 'index.lastSleepId is most recent');
    assert(idx.bundles.length === 2, 'index has both bundles');
    assert(idx.bundles[0].sleepId === r2.sleepId, 'most recent bundle is first');
    assert(idx.bundles[1].sleepId === r1.sleepId, 'older bundle is second');
    assert(idx.bundles[0].sha256 === r2.checksum, 'index entry carries checksum');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_corrupt_index_recovery() {
  console.log('--- index corruption recovery (§5.3, isolated rootDir) ---');
  const root = await makeTmpRoot();
  try {
    // Write a corrupt index.json
    await fsp.writeFile(path.join(root, 'index.json'), '{ this is not json', 'utf8');
    // nextSleepId should recover by scanning the directory
    const now = new Date('2026-08-16T15:00:00.000Z');
    const id = await writer.nextSleepId(root, now);
    assert(id.endsWith('-sleep-001'), 'corrupt index → scan dir → starts at 001');
    // Write succeeds even with corrupt index (recovers + rewrites index)
    const res = await writer.write(makeFixture(), { rootDir: root, now });
    assert(res.sleepId === id, 'write succeeds after corruption, sleepId matches recovered value');
    // And the new index.json is now valid JSON
    const reidx = JSON.parse(await fsp.readFile(path.join(root, 'index.json'), 'utf8'));
    assert(reidx.schema === 'purpclaw.cryosleep.index.v1', 'index.json rewritten valid');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_benchmarks_jsonl_format() {
  console.log('--- benchmarks-delta.jsonl (isolated rootDir) ---');
  const root = await makeTmpRoot();
  try {
    const res = await writer.write(makeFixture(), {
      rootDir: root, now: new Date('2026-08-16T15:30:00.000Z')
    });
    const raw = await fsp.readFile(path.join(res.path, 'benchmarks-delta.jsonl'), 'utf8');
    const lines = raw.split('\n').filter(l => l.length > 0);
    assert(lines.length === 2, 'jsonl has 2 records (one per delta)');
    const r0 = JSON.parse(lines[0]);
    assert(r0.provider === 'minimax' && r0.ok === true, 'first record parses cleanly');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_gc_keeps_last_n() {
  console.log('--- gcOldBundles (isolated rootDir) ---');
  const root = await makeTmpRoot();
  try {
    // Create 5 bundles
    for (let i = 0; i < 5; i++) {
      const now = new Date(`2026-08-16T16:0${i}:00.000Z`);
      await writer.write(makeFixture(), { rootDir: root, now });
    }
    // GC keeping last 3
    const removed = await writer.gcOldBundles(root, 3);
    assert(removed.length === 2, 'gc removed 2 bundles (kept last 3)');
    const remaining = (await fsp.readdir(root, { withFileTypes: true }))
      .filter(d => d.isDirectory() && /sleep-\d+$/.test(d.name));
    assert(remaining.length === 3, '3 bundle directories remain');
    const idx = JSON.parse(await fsp.readFile(path.join(root, 'index.json'), 'utf8'));
    assert(idx.bundles.length === 3, 'index trimmed to 3 entries');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_round_trip_integrity(rootDir) {
  console.log('--- round-trip integrity ---');
  const ctx = makeFixture();
  const res = await writer.write(ctx, {
    rootDir, now: new Date('2026-08-16T17:00:00.000Z')
  });
  // Read every subfile back, parse JSON, compare deep
  const sup = JSON.parse(await fsp.readFile(path.join(res.path, 'supervisor.json'), 'utf8'));
  assert(sup.plan.foo === 'bar', 'supervisor round-trips');
  const souls = JSON.parse(await fsp.readFile(path.join(res.path, 'souls.json'), 'utf8'));
  assert(souls.length === 2 && souls[0].soulId === 'soul-arch', 'souls round-trip');
  const wf = JSON.parse(await fsp.readFile(path.join(res.path, 'workflow.json'), 'utf8'));
  assert(wf.workflowId === 'wf-1' && wf.status === 'IN_FLIGHT', 'workflow round-trips');
  const steering = JSON.parse(await fsp.readFile(path.join(res.path, 'steering.json'), 'utf8'));
  assert(steering.capsuleId === 'cap-X', 'steering round-trips');
}

async function test_invalid_context_throws(rootDir) {
  console.log('--- invalid context ---');
  let threw = null;
  try { await writer.write({}, { rootDir }); }
  catch (e) { threw = e; }
  assert(threw && threw.code === 'CRYOSLEEP_INVALID_CONTEXT', 'empty context throws CRYOSLEEP_INVALID_CONTEXT');
}

async function main() {
  const rootDir = await makeTmpRoot();
  console.log('TEST_ROOT: ' + rootDir);
  try {
    await test_validateContext();
    await test_invalid_context_throws(rootDir);
    await test_write_creates_structure(rootDir);
    await test_write_writes_all_subfiles(rootDir);
    await test_write_manifest_fields(rootDir);
    await test_checksum_verifies(rootDir);
    await test_counter_increments();
    await test_refuses_duplicate();
    await test_index_json_updated();
    await test_corrupt_index_recovery();
    await test_benchmarks_jsonl_format();
    await test_gc_keeps_last_n();
    await test_round_trip_integrity(rootDir);
  } finally {
    // Best-effort cleanup (we're in a tmpdir; just nuke it)
    try { await fsp.rm(rootDir, { recursive: true, force: true }); } catch (_) {}
  }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
