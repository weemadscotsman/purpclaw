// test-cryosleep-bundle-reader.js
// Tests for lib/cryosleep/bundle-reader.js
// Per CRYOSLEEP_PLAN.md §5 (recovery) + §5.1 (validation gates) + §5.2
// (idempotency) + §5.3 (multi-bundle fallback).

'use strict';

const fs   = require('fs');
const fsp  = require('fs/promises');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const writer = require('../../lib/cryosleep/bundle-writer');
const reader = require('../../lib/cryosleep/bundle-reader');

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else      { fail++; console.log('  FAIL ' + label); }
}

async function makeTmpRoot() {
  const root = path.join(os.tmpdir(), 'purpclaw-cryosleep-rd-test-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fsp.mkdir(root, { recursive: true });
  return root;
}

function makeFixture() {
  return {
    trigger: 'manual',
    purpclawVersion: '0.5.0',
    pid: 12345,
    activeGoals: ['goal-1'],
    activeSouls: ['soul-arch'],
    openLeases: 0,
    state: {
      supervisor: { plan: { iter: 7 }, pillars: { spawned: 2, dormant: 7 } },
      souls: [{ soulId: 'soul-arch', role: 'Architect', fatigue: 0.1 }],
      workflow: { workflowId: 'wf-1', nodeId: 'n-3', status: 'IN_FLIGHT', runId: 'r-1', taskId: 't-1' },
      steering: { capsuleId: 'cap-A', rules: ['FORBID never mock'] },
      parliament: { history: { minimax: 5 } },
      benchmarksDelta: [
        { provider: 'minimax', taskType: 'coding', ok: true, ms: 850 }
      ],
      conversations: [{ chatId: 'c-1', messages: 3 }],
      cronPending: [{ name: 'tick', nextRun: 1700000000 }],
      leases: []
    }
  };
}

async function test_findLatest_empty_root() {
  console.log('--- findLatest: empty root ---');
  const root = await makeTmpRoot();
  try {
    const r = await reader.findLatest(root);
    assert(r === null, 'no bundles → returns null');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_findLatest_picks_most_recent() {
  console.log('--- findLatest: most recent ---');
  const root = await makeTmpRoot();
  try {
    const w1 = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T08:00:00.000Z') });
    const w2 = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T09:00:00.000Z') });
    const w3 = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const r = await reader.findLatest(root);
    assert(r !== null, 'returns a bundle');
    assert(r.sleepId === w3.sleepId, 'most recent is w3');
    assert(r.entry !== null && r.entry.sleepId === w3.sleepId, 'index entry returned');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_findLatest_skips_missing_dirs() {
  console.log('--- findLatest: skips index entries with missing dirs ---');
  const root = await makeTmpRoot();
  try {
    const w1 = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T08:00:00.000Z') });
    const w2 = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T09:00:00.000Z') });
    // Delete the most-recent bundle directory. Index still has w2 listed.
    await fsp.rm(path.join(root, w2.sleepId), { recursive: true, force: true }).catch(()=>{});
    // findLatest should SKIP w2 (missing dir) and return w1 instead.
    const r = await reader.findLatest(root);
    assert(r !== null, 'findLatest does not return null when older bundles still exist');
    assert(r.sleepId === w1.sleepId, 'skips missing-dir entry, returns next-most-recent (w1)');
    // Now delete w1 too — both are gone
    await fsp.rm(path.join(root, w1.sleepId), { recursive: true, force: true }).catch(()=>{});
    const r2 = await reader.findLatest(root);
    assert(r2 === null, 'all index entries reference missing dirs → null');
    // Now create another bundle at a later time
    const w3 = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const r3 = await reader.findLatest(root);
    assert(r3 !== null && r3.sleepId === w3.sleepId, 'after w3 written, findLatest returns w3');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_basic_round_trip() {
  console.log('--- read: basic round-trip ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    assert(r.sleepId === w.sleepId, 'sleepId round-trips');
    assert(r.manifest.schema === 'purpclaw.cryosleep.manifest.v1', 'manifest schema v1');
    assert(r.manifest.sha256 === w.checksum, 'checksum matches');
    assert(r.validation.checksum === 'ok', 'checksum validation ok');
    assert(r.validation.schema === 'ok', 'schema validation ok');
    assert(r.replay.supervisor.plan.iter === 7, 'supervisor round-trips');
    assert(r.replay.souls[0].soulId === 'soul-arch', 'souls round-trip');
    assert(r.replay.workflow.runId === 'r-1', 'workflow round-trips');
    assert(r.replay.steering.capsuleId === 'cap-A', 'steering round-trips');
    assert(r.replay.benchmarksDelta.length === 1, 'benchmarks-delta round-trips');
    assert(r.replay.conversations[0].chatId === 'c-1', 'conversations round-trip');
    assert(r.replay.cronPending[0].name === 'tick', 'cron-pending round-trips');
    assert(r.consumed === false, 'not consumed when apply=false');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_rejects_checksum_tamper() {
  console.log('--- read: rejects tampered subfile ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    // Tamper with supervisor.json
    const tamperedPath = path.join(root, w.sleepId, 'supervisor.json');
    await fsp.writeFile(tamperedPath, '{"plan":{"iter":999},"pillars":{"hacked":true}}\n', 'utf8');
    let threw = null;
    try { await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_CHECKSUM_MISMATCH', 'tampered subfile throws CRYOSLEEP_CHECKSUM_MISMATCH');
    assert(threw.expected === w.checksum, 'mismatch error carries expected checksum');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_rejects_missing_subfile() {
  console.log('--- read: rejects missing subfile ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    // Delete conversations.json
    await fsp.unlink(path.join(root, w.sleepId, 'conversations.json'));
    let threw = null;
    try { await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_SUBFILE_MISSING', 'missing subfile throws CRYOSLEEP_SUBFILE_MISSING');
    assert(threw && threw.message.includes('conversations.json'), 'error names the missing file');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_rejects_unsupported_schema() {
  console.log('--- read: rejects unsupported schema ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    // Overwrite manifest with a v2 schema (unsupported)
    const m = JSON.parse(await fsp.readFile(path.join(root, w.sleepId, 'manifest.json'), 'utf8'));
    m.schema = 'purpclaw.cryosleep.manifest.v99';
    // Recompute checksum so the read gets past the checksum gate and hits the schema gate
    const subfiles = (m.files || []).map(f => f.name);
    const h = crypto.createHash('sha256');
    for (const name of subfiles) {
      const bytes = await fsp.readFile(path.join(root, w.sleepId, name));
      h.update(name); h.update('\0');
      h.update(crypto.createHash('sha256').update(bytes).digest('hex'));
      h.update('\0');
    }
    m.sha256 = h.digest('hex');
    await fsp.writeFile(path.join(root, w.sleepId, 'manifest.json'), JSON.stringify(m, null, 2) + '\n', 'utf8');
    let threw = null;
    try { await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_SCHEMA_UNSUPPORTED', 'unsupported schema throws CRYOSLEEP_SCHEMA_UNSUPPORTED');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_handles_corrupt_manifest_json() {
  console.log('--- read: corrupt manifest JSON ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    await fsp.writeFile(path.join(root, w.sleepId, 'manifest.json'), '{ this is not json', 'utf8');
    let threw = null;
    try { await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_MANIFEST_INVALID_JSON', 'corrupt manifest throws CRYOSLEEP_MANIFEST_INVALID_JSON');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_unknown_sleepId() {
  console.log('--- read: unknown sleepId ---');
  const root = await makeTmpRoot();
  try {
    let threw = null;
    try { await reader.read({ rootDir: root, sleepId: '2099-01-01T00-00-00-000Z-sleep-001', forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_BUNDLE_NOT_FOUND', 'unknown sleepId throws CRYOSLEEP_BUNDLE_NOT_FOUND');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_no_bundles_in_empty_root() {
  console.log('--- read: empty root (no bundles) ---');
  const root = await makeTmpRoot();
  try {
    let threw = null;
    try { await reader.read({ rootDir: root, forceVersionSkip: true }); }
    catch (e) { threw = e; }
    assert(threw && threw.code === 'CRYOSLEEP_NO_BUNDLES', 'empty root throws CRYOSLEEP_NO_BUNDLES');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_idempotency_mark_consumed() {
  console.log('--- markConsumed (idempotency, §5.2) ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const r1 = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true, apply: true });
    assert(r1.consumed === true, 'first read with apply=true returns consumed=true');
    // Idempotency: a second read with apply=true is a no-op (consumed was already true)
    const r2 = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true, apply: true });
    assert(r2.consumed === true, 'second read with apply=true still consumed=true');
    // Without apply, the bundle is still readable
    const r3 = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
    assert(r3.consumed === false, 'read without apply still returns consumed=false');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_index_corrupt_recovers_via_scan() {
  console.log('--- index corruption recovery (§5.3) ---');
  const root = await makeTmpRoot();
  try {
    await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    await fsp.writeFile(path.join(root, 'index.json'), '{ broken', 'utf8');
    // read() should still work — findLatest falls back to dir scan
    const r = await reader.read({ rootDir: root, forceVersionSkip: true });
    assert(r.sleepId.length > 0, 'read succeeds despite corrupt index (scans dir)');
    assert(r.replay.supervisor.plan.iter === 7, 'state intact via scan fallback');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_subfile_returns_parsed_json() {
  console.log('--- readSubfile direct ---');
  const root = await makeTmpRoot();
  try {
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    const souls = await reader.readSubfile(path.join(root, w.sleepId), 'souls.json');
    assert(Array.isArray(souls) && souls.length === 1, 'souls.json → array');
    const bench = await reader.readSubfile(path.join(root, w.sleepId), 'benchmarks-delta.jsonl');
    assert(Array.isArray(bench) && bench.length === 1, 'benchmarks-delta.jsonl → array (one record)');
    const missing = await reader.readSubfile(path.join(root, w.sleepId), 'nonexistent.json');
    assert(missing === null, 'missing subfile returns null');
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function test_read_version_skip() {
  console.log('--- read: version skip override ---');
  const root = await makeTmpRoot();
  try {
    // Write a bundle as v0.5.0
    const w = await writer.write(makeFixture(), { rootDir: root, now: new Date('2026-08-16T10:00:00.000Z') });
    // The current package.json will have a different version (e.g. 0.1.7 or similar)
    // Without skip, this should fail with VERSION_MISMATCH
    let mismatch = null;
    try { await reader.read({ rootDir: root, sleepId: w.sleepId }); }
    catch (e) { mismatch = e; }
    if (mismatch && mismatch.code === 'CRYOSLEEP_VERSION_MISMATCH') {
      assert(true, 'without skip → VERSION_MISMATCH (expected)');
      // With skip, should succeed
      const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
      assert(r.validation.version === 'skipped', 'with skip → validation.version === skipped');
    } else {
      // Current package.json happens to match 0.5.0; skip doesn't apply
      console.log('  SKIP current package.json version matches bundle — skip override not exercised');
      const r = await reader.read({ rootDir: root, sleepId: w.sleepId, forceVersionSkip: true });
      assert(r.validation.version === 'ok' || r.validation.version === 'skipped', 'read succeeded either way');
    }
  } finally { try { await fsp.rm(root, { recursive: true, force: true }); } catch (_) {} }
}

async function main() {
  console.log('CRYOSLEEP BUNDLE-READER TESTS');
  try {
    await test_findLatest_empty_root();
    await test_findLatest_picks_most_recent();
    await test_findLatest_skips_missing_dirs();
    await test_read_basic_round_trip();
    await test_read_rejects_checksum_tamper();
    await test_read_rejects_missing_subfile();
    await test_read_rejects_unsupported_schema();
    await test_read_handles_corrupt_manifest_json();
    await test_read_unknown_sleepId();
    await test_read_no_bundles_in_empty_root();
    await test_idempotency_mark_consumed();
    await test_index_corrupt_recovers_via_scan();
    await test_read_subfile_returns_parsed_json();
    await test_read_version_skip();
  } finally {
    // best-effort cleanup if any tmp root leaked
  }
  console.log('');
  console.log('SUMMARY: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL: ' + e.stack); process.exit(2); });
