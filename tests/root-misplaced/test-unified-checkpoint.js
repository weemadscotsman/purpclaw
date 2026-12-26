'use strict';

/**
 * test-unified-checkpoint.js
 * â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
 * Tests for lib/unified-checkpoint.js â€” the single canonical surface
 * that unifies the existing filesystem-snapshot manager
 * (lib/checkpoint-manager.mjs) with the legacy per-loop JSON files
 * (lib/forge/loop.js).
 *
 * Per PURPCLAW_INTEGRATION_INVENTORY.md P2 #12, both subsystems must
 * route through one API. The unified module does NOT replace the
 * existing implementations â€” it routes by `kind` so each subsystem
 * remains authoritative for its own concern.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const uc = require('../../lib/unified-checkpoint');
const { CHECKPOINT_BASE, SUPPORTED_KINDS } = uc;

let pass = 0, fail = 0;
function test(name, fn) {
  const isAsync = fn.constructor.name === 'AsyncFunction';
  if (isAsync) {
    return (async () => {
      try { await fn(); pass++; console.log(`  \u2713 ${name}`); }
      catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
    })();
  }
  try { fn(); pass++; console.log(`  \u2713 ${name}`); }
  catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
}

(async () => {
  console.log('\n  â”€â”€ unified-checkpoint (P2 #12) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€\n');

  // â”€â”€ module surface â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('exports save / load / list / remove / lineage / stats', () => {
    for (const fn of ['save','load','list','remove','lineage','latestForRun','migrateFromForge','stats']) {
      assert.strictEqual(typeof uc[fn], 'function', `missing: ${fn}`);
    }
  });

  await test('exposes CHECKPOINT_BASE and SUPPORTED_KINDS', () => {
    assert.ok(CHECKPOINT_BASE);
    assert.ok(Array.isArray(SUPPORTED_KINDS));
    assert.ok(SUPPORTED_KINDS.includes('runtime-state'));
    assert.ok(SUPPORTED_KINDS.includes('filesystem-snapshot'));
    assert.ok(SUPPORTED_KINDS.includes('memory-state'));
    assert.ok(SUPPORTED_KINDS.includes('context-capsule'));
  });

  // â”€â”€ save / load â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('save: writes a runtime-state checkpoint and returns id + ts', async () => {
    const r = await uc.save({
      kind: 'runtime-state', scope: 'test', runId: 'run-test-1',
      state: { iteration: 5, plan: ['a','b','c'] },
      metadata: { intent: 'forge' },
    });
    assert.strictEqual(r.ok, true);
    assert.ok(r.id, 'id should be assigned');
    assert.ok(r.ts, 'ts should be assigned');
    assert.ok(r.sha256, 'sha256 should be assigned');
  });

  await test('load: returns the full checkpoint with state', async () => {
    const r = await uc.save({
      kind: 'runtime-state', scope: 'test', runId: 'run-load-1',
      state: { foo: 'bar', n: 42 },
    });
    const cp = uc.load(r.id);
    assert.ok(cp, 'load should return the checkpoint');
    assert.strictEqual(cp.id, r.id);
    assert.strictEqual(cp.state.foo, 'bar');
    assert.strictEqual(cp.state.n, 42);
  });

  await test('load: returns null for unknown id', () => {
    assert.strictEqual(uc.load('does-not-exist'), null);
  });

  await test('save: rejects unsupported kind', async () => {
    const r = await uc.save({ kind: 'made-up-kind', state: {} });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /unsupported-kind/);
  });

  await test('save: rejects non-serializable state', async () => {
    const circular = {}; circular.self = circular;
    const r = await uc.save({ kind: 'runtime-state', state: circular });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /state-not-serializable/);
  });

  // â”€â”€ list / filter â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('list: returns checkpoints filtered by kind', async () => {
    const a = await uc.save({ kind: 'runtime-state', scope: 'a', state: { x: 1 } });
    const b = await uc.save({ kind: 'context-capsule', scope: 'b', state: { y: 2 } });
    const c = await uc.save({ kind: 'runtime-state', scope: 'c', state: { z: 3 } });
    const rs = uc.list({ kind: 'runtime-state' });
    const rsIds = new Set(rs.map(x => x.id));
    assert.ok(rsIds.has(a.id), 'a is runtime-state');
    assert.ok(!rsIds.has(b.id), 'b is NOT runtime-state');
    assert.ok(rsIds.has(c.id), 'c is runtime-state');
  });

  await test('list: filter by runId', async () => {
    const r1 = await uc.save({ kind: 'runtime-state', runId: 'run-A', state: {} });
    const r2 = await uc.save({ kind: 'runtime-state', runId: 'run-B', state: {} });
    const r3 = await uc.save({ kind: 'runtime-state', runId: 'run-A', state: {} });
    const aOnly = uc.list({ runId: 'run-A' });
    const ids = new Set(aOnly.map(x => x.id));
    assert.ok(ids.has(r1.id));
    assert.ok(ids.has(r3.id));
    assert.ok(!ids.has(r2.id));
  });

  await test('list: filter by sinceMs', async () => {
    const before = Date.now() - 1000;
    const r = await uc.save({ kind: 'runtime-state', state: {} });
    const after = Date.now() + 1000;
    assert.ok(uc.list({ sinceMs: after }).length === 0, 'none after future cutoff');
    assert.ok(uc.list({ sinceMs: before }).some(x => x.id === r.id));
  });

  await test('list: filter by limit returns most recent N', async () => {
    for (let i = 0; i < 5; i++) {
      await uc.save({ kind: 'runtime-state', runId: 'limit-test', state: { i } });
    }
    const last3 = uc.list({ runId: 'limit-test', limit: 3 });
    assert.strictEqual(last3.length, 3);
  });

  // â”€â”€ remove â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('remove: deletes a checkpoint by id', async () => {
    const r = await uc.save({ kind: 'runtime-state', state: { temp: true } });
    assert.ok(uc.load(r.id));
    const rem = uc.remove(r.id);
    assert.strictEqual(rem.ok, true);
    assert.strictEqual(uc.load(r.id), null);
  });

  await test('remove: returns not-found for unknown id', () => {
    const r = uc.remove('does-not-exist');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'not-found');
  });

  // â”€â”€ lineage â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('lineage: returns ancestors, descendants, self', async () => {
    const grand = await uc.save({ kind: 'runtime-state', state: { g: 1 } });
    const parent = await uc.save({ kind: 'runtime-state', parentId: grand.id, state: { p: 1 } });
    const child  = await uc.save({ kind: 'runtime-state', parentId: parent.id, state: { c: 1 } });
    const sib    = await uc.save({ kind: 'runtime-state', parentId: grand.id, state: { s: 1 } });
    const tree = uc.lineage(parent.id);
    assert.strictEqual(tree.self.id, parent.id);
    assert.strictEqual(tree.ancestors.length, 1);
    assert.strictEqual(tree.ancestors[0].id, grand.id);
    const descIds = new Set(tree.descendants.map(x => x.id));
    assert.ok(descIds.has(child.id), 'child of parent must be a descendant');
    assert.ok(!descIds.has(sib.id), 'sibling of parent must NOT be a descendant');
  });

  await test('lineage: returns empty for unknown id', () => {
    const tree = uc.lineage('unknown');
    assert.strictEqual(tree.self, null);
    assert.strictEqual(tree.ancestors.length, 0);
    assert.strictEqual(tree.descendants.length, 0);
  });

  // â”€â”€ migration from legacy forge checkpoints â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('migrateFromForge: imports a legacy JSON into the unified store', async () => {
    const legacyDir = path.join(CHECKPOINT_BASE, '..', 'forge', 'checkpoints');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyId = `cp-${Date.now()}-99`;
    const legacyPath = path.join(legacyDir, `${legacyId}.json`);
    const legacy = {
      id: legacyId,
      loop: { soul: 'migrate-test', goal: 'migrate a thing', iteration: 7 },
      ts: Date.now(),
    };
    fs.writeFileSync(legacyPath, JSON.stringify(legacy));
    const r = await uc.migrateFromForge(legacyPath, { runId: 'migrate-run' });
    assert.strictEqual(r.ok, true);
    const cp = uc.load(r.id);
    assert.ok(cp);
    assert.strictEqual(cp.runId, 'migrate-run');
    assert.strictEqual(cp.metadata.legacyId, legacyId);
    // The legacy cp is preserved as-is under cp.state; the loop
    // sub-object keeps the original soul/goal/iteration fields.
    assert.strictEqual(cp.state.loop.soul, 'migrate-test');
    assert.strictEqual(cp.state.loop.iteration, 7);
    // Cleanup
    try { fs.unlinkSync(legacyPath); } catch { /* */ }
    uc.remove(r.id);
  });

  await test('migrateFromForge: returns not-found for missing path', async () => {
    const r = await uc.migrateFromForge('Z:\\does\\not\\exist\\cp-x.json');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'file-not-found');
  });

  // â”€â”€ stats â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('stats: reports by-kind counts and totals', async () => {
    const s = uc.stats();
    assert.ok(typeof s.total === 'number');
    assert.ok(s.byKind);
    assert.ok(typeof s.totalBytes === 'number');
    assert.ok(s.base === CHECKPOINT_BASE);
  });

  // â”€â”€ latestForRun â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('latestForRun: returns the most recent checkpoint for a runId', async () => {
    const run = 'latest-test-' + Date.now();
    const a = await uc.save({ kind: 'runtime-state', runId: run, state: { i: 1 } });
    await new Promise(r => setTimeout(r, 5));
    const b = await uc.save({ kind: 'runtime-state', runId: run, state: { i: 2 } });
    const latest = uc.latestForRun(run);
    assert.ok(latest);
    assert.strictEqual(latest.id, b.id);
  });

  // â”€â”€ design law: one canonical surface â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('design law: forge loop routes through unified-checkpoint', () => {
    const loopSrc = fs.readFileSync(path.join(__dirname, 'lib', 'forge', 'loop.js'), 'utf8');
    assert.match(loopSrc, /unified-checkpoint/, 'forge/loop.js must reference unified-checkpoint');
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
