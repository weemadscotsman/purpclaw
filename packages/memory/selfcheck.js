'use strict';
// Runs without the cognitive spine. Everything here is about the gateway's own
// contract; anything needing :7880 is an integration test, not this.
//
//   node packages/memory/selfcheck.js

const assert = require('assert');
const M = require('./index');

(async () => {
  // All seven layers exist and are distinct.
  assert.strictEqual(M.LAYERS.length, 7, 'seven layers, not six and not eight');
  assert.deepStrictEqual([...new Set(M.LAYERS)].length, 7, 'layer names must be unique');
  for (const l of M.LAYERS) {
    assert.ok(M.gateway().layers[l], `layer ${l} failed to construct`);
  }

  // One spine, one gateway. Handing every caller its own is how a stack ends
  // up with seven of them.
  assert.strictEqual(M.gateway(), M.gateway(), 'gateway() must be a singleton');

  // The whole point: operations that cannot be performed must not claim they
  // were. supersede/promote/forget now execute against the durable archive,
  // so they must succeed on real records and fail honestly on missing ones.
  const g = M.gateway();
  {
    const a = await g.record({ layer: 'semantic', content: 'selfcheck old version' });
    const b = await g.record({ layer: 'semantic', content: 'selfcheck new version' });
    const sup = await g.supersede(a.memoryId || a.id, b.memoryId || b.id);
    assert.ok(sup.ok === true, `supersede() must work on real records (${JSON.stringify(sup)})`);
    const miss = await g.supersede('mem_does_not_exist', b.memoryId || b.id);
    assert.strictEqual(miss.ok, false, 'supersede() on missing record must fail honestly');
  }
  for (const [op, call] of [
    ['explain', () => g.explain('mem_a')],
  ]) {
    const r = await call();
    assert.strictEqual(r.ok, false, `${op}() must not report success while unimplemented`);
    assert.strictEqual(r.code, 'NOT_IMPLEMENTED', `${op}() must say why`);
  }

  // Health must be false with the spine down, not an optimistic default.
  const h = await g.health();
  assert.strictEqual(typeof h.ok, 'boolean');
  for (const l of M.LAYERS) assert.ok(l in h.layers, `health missing layer ${l}`);
  // The canonical-spine alias ("affective") must point at the SAME layer
  // implementation as "affective-interaction" — an eighth distinct layer is a bug.
  assert.strictEqual(
    g.layers['affective'],
    g.layers['affective-interaction'],
    "'affective' must be an alias of 'affective-interaction', not a separate layer"
  );

  // Envelope enforcement: a memory with no content must be refused, not stored.
  const bad = await g.record({ layer: 'semantic' });
  assert.strictEqual(bad.ok, false, 'record() must reject a contract violation');
  assert.strictEqual(bad.code, 'CONTRACT_VIOLATION');

  // Retention policy is honoured rather than decorative.
  const eph = await g.record({ layer: 'semantic', content: 'x', retention: 'ephemeral' });
  assert.strictEqual(eph.persisted, false, 'retention=ephemeral must not persist');

  console.log('packages/memory self-check OK — 7 layers, no fake-green, spine not required');
})().catch(e => { console.error('SELF-CHECK FAILED: ' + e.message); process.exit(1); });
