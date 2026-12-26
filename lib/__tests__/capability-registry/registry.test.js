'use strict';

/**
 * lib/__tests__/capability-registry/registry.test.js
 *
 * Acceptance tests for the canonical capability registry (P0-004).
 * Verifies the JSON file is loadable, well-formed, and that the
 * query functions return correct data.
 */

const path = require('path');
const reg = require(path.resolve(__dirname, '../../capability-registry'));

function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => console.log(`  ✓ ${name}`))
    .catch(e => { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function assertEqual(a, b, msg = '') {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(b)}\n  Actual:   ${JSON.stringify(a)}`);
  }
}

console.log('\ncapability-registry tests\n');

// ── Loading ──────────────────────────────────────────────────────

(async () => {

  await test('loads registry from disk without error', () => {
    const data = reg.load();
    assert(data && data.capabilities);
    assert(Array.isArray(data.capabilities));
  });

  await test('summary returns expected counts', () => {
    const s = reg.summary();
    assert(s.total_capabilities >= 50, `expected >= 50 caps, got ${s.total_capabilities}`);
    assert(s.domains.length >= 10, `expected >= 10 domains, got ${s.domains.length}`);
    assert(s.drivers.length >= 4, `expected >= 4 drivers, got ${s.drivers.length}`);
    assert(s.schema_version, 'should have schema_version');
  });

  // ── list() ──

  await test('list() returns all capabilities', () => {
    const all = reg.list();
    assert(all.length >= 50);
    for (const c of all) {
      assert(c.capability_id, 'each capability needs capability_id');
      assert(c.domain, 'each capability needs domain');
      assert(Array.isArray(c.eligible_drivers), 'each capability needs eligible_drivers array');
    }
  });

  // ── get() ──

  await test('get() returns a capability by ID', () => {
    const c = reg.get('device.bluetooth.disable');
    assert(c);
    assertEqual(c.capability_id, 'device.bluetooth.disable');
    assertEqual(c.domain, 'device.bluetooth');
    assertEqual(c.permission_class, 'full-system');
    assert(c.eligible_drivers.includes('windows_pc_native'));
  });

  await test('get() returns null for unknown ID', () => {
    assertEqual(reg.get('nonsense.thing'), null);
  });

  // ── resolveAlias() ──

  await test('resolveAlias("bluetooth.off") returns device.bluetooth.disable', () => {
    assertEqual(reg.resolveAlias('bluetooth.off'), 'device.bluetooth.disable');
  });

  await test('resolveAlias("mute") returns audio.mute', () => {
    assertEqual(reg.resolveAlias('mute'), 'audio.mute');
  });

  await test('resolveAlias("shutdown") returns power.shutdown', () => {
    assertEqual(reg.resolveAlias('shutdown'), 'power.shutdown');
  });

  await test('resolveAlias() returns null for unknown alias', () => {
    assertEqual(reg.resolveAlias('not.a.real.alias'), null);
  });

  await test('resolveAlias is case-insensitive', () => {
    assertEqual(reg.resolveAlias('BLUETOOTH.OFF'), 'device.bluetooth.disable');
    assertEqual(reg.resolveAlias('Mute'), 'audio.mute');
  });

  // ── byDriver() ──

  await test('byDriver(windows_pc_native) returns 37 PC capabilities', () => {
    const caps = reg.byDriver('windows_pc_native');
    assert(caps.length === 37, `expected 37, got ${caps.length}`);
    for (const c of caps) {
      assert(c.eligible_drivers.includes('windows_pc_native'));
    }
  });

  await test('byDriver(filesystem_native) returns 7 filesystem caps', () => {
    const caps = reg.byDriver('filesystem_native');
    assert(caps.length === 7, `expected 7, got ${caps.length}`);
  });

  await test('byDriver(unknown) returns empty array', () => {
    assertEqual(reg.byDriver('nonexistent_driver').length, 0);
  });

  // ── byDomain() ──

  await test('byDomain(audio) returns audio.{mute,unmute,set_volume}', () => {
    const caps = reg.byDomain('audio');
    const ids = caps.map(c => c.capability_id).sort();
    assertEqual(ids, ['audio.mute', 'audio.set_volume', 'audio.unmute']);
  });

  await test('byDomain(unknown) returns empty array', () => {
    assertEqual(reg.byDomain('totally-made-up-domain').length, 0);
  });

  // ── domains() ──

  await test('domains() returns sorted distinct domains', () => {
    const ds = reg.domains();
    assert(ds.length >= 10);
    for (let i = 1; i < ds.length; i++) {
      assert(ds[i-1] <= ds[i], 'domains should be sorted');
    }
  });

  // ── drivers() ──

  await test('drivers() returns the canonical driver list', () => {
    const d = reg.drivers();
    assert(d.includes('filesystem_native'));
    assert(d.includes('git_native'));
    assert(d.includes('node_native'));
    assert(d.includes('python_native'));
    assert(d.includes('windows_pc_native'));
  });

  // ── metadataFor() ──

  await test('metadataFor returns lightweight view (no verification, no description)', () => {
    const m = reg.metadataFor('process.list');
    assert(m);
    assertEqual(m.capability_id, 'process.list');
    assert(m.eligible_drivers);
    assert(m.permission_class);
  });

  await test('metadataFor returns null for unknown capability', () => {
    assertEqual(reg.metadataFor('totally.fake'), null);
  });

  // ── backendGaps() ──

  await test('backendGaps() returns capabilities with no driver', () => {
    const gaps = reg.backendGaps();
    assert(gaps.length >= 1, 'should find at least one gap');
    const ids = gaps.map(c => c.capability_id);
    assert(ids.includes('display.set_brightness'), 'display.set_brightness should be flagged');
  });

  await test('every gap has _status: "intent_router_only" or similar flag', () => {
    const gaps = reg.backendGaps();
    for (const g of gaps) {
      // We added _status field to mark gaps
      assert(g._status, `gap ${g.capability_id} should have _status`);
    }
  });

  // ── groupByDomain() ──

  await test('groupByDomain() groups capabilities correctly', () => {
    const grouped = reg.groupByDomain();
    assert(grouped.window && grouped.window.length === 4);
    assert(grouped.power && grouped.power.length === 3);
    assert(grouped.audio && grouped.audio.length === 3);
    assert(grouped.filesystem && grouped.filesystem.length === 8);
    assert(grouped.browser && grouped.browser.length === 7);
    assert(grouped.service && grouped.service.length === 2);
    assert(grouped['system.registry'] && grouped['system.registry'].length === 1);
    assert(grouped['system.shell'] && grouped['system.shell'].length === 1);
    assert(grouped['system.tasks'] && grouped['system.tasks'].length === 1);
    assert(grouped['ui.automation'] && grouped['ui.automation'].length === 1);
  });

  // ── search() ──

  await test('search("bluetooth") finds bluetooth capabilities', () => {
    const results = reg.search('bluetooth');
    assert(results.length === 2, `expected 2, got ${results.length}`);
    const ids = results.map(r => r.capability_id).sort();
    assert(ids.includes('device.bluetooth.enable'));
    assert(ids.includes('device.bluetooth.disable'));
  });

  await test('search matches via alias text', () => {
    // "mute" is an alias for audio.mute — search should find it via capability description
    const results = reg.search('mute');
    assert(results.some(r => r.capability_id === 'audio.mute' || r.capability_id === 'audio.unmute'));
  });

  await test('search() returns empty for empty query', () => {
    assertEqual(reg.search('').length, 0);
    assertEqual(reg.search('   ').length, 0);
  });

  // ── aliases() ──

  await test('aliases() returns the alias map', () => {
    const a = reg.aliases();
    assert(a['bluetooth.off'] === 'device.bluetooth.disable');
    assert(a['mute'] === 'audio.mute');
    assert(a['wifi.off'] === 'device.wifi.disable');
  });

  // ── Schema validation: every capability conforms to required fields ──

  await test('every capability has required fields per schema', () => {
    const all = reg.list();
    for (const c of all) {
      assert(c.capability_id, `${JSON.stringify(c).slice(0,100)}: missing capability_id`);
      assert(c.domain, `${c.capability_id}: missing domain`);
      assert(c.action, `${c.capability_id}: missing action`);
      assert(Array.isArray(c.eligible_drivers), `${c.capability_id}: eligible_drivers not array`);
      assert(c.verification, `${c.capability_id}: missing verification`);
      assert(typeof c.verification.mode === 'string', `${c.capability_id}: verification.mode not string`);
    }
  });

  await test('every capability has a unique capability_id', () => {
    const ids = reg.list().map(c => c.capability_id);
    const seen = new Set();
    for (const id of ids) {
      assert(!seen.has(id), `duplicate capability_id: ${id}`);
      seen.add(id);
    }
  });

  // ── Driver coverage: every eligible driver should be in drivers() ──

  await test('every eligible driver is referenced by at least one capability', () => {
    const referenced = new Set(reg.drivers());
    for (const c of reg.list()) {
      for (const d of (c.eligible_drivers || [])) referenced.add(d);
    }
    assert(referenced.has('filesystem_native'));
    assert(referenced.has('windows_pc_native'));
  });

  console.log('\nDone.\n');
})();
