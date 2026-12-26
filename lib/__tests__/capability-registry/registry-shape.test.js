'use strict';

/**
 * lib/__tests__/capability-registry/registry-shape.test.js
 *
 * Acceptance test for P0-004: the canonical capability registry is
 * queryable, complete, and the single source of truth.
 *
 * Proves:
 *   1. JSON loads cleanly
 *   2. All required fields per PURPCLAW_DRIVER_CONSOLIDATION_PACKAGE
 *      capability-record.schema.json are present
 *   3. Every driver declared by the bridge has at least one capability
 *   4. Every capability listed in lib/intent-router.js INTENT_CORPUS
 *      has a matching registry entry
 *   5. Aliases resolve correctly
 *   6. Search and groupByDomain return sensible results
 *   7. Backend gaps are surfaced
 */

const path  = require('path');
const fs    = require('fs');
const reg   = require(path.resolve(__dirname, '../../capability-registry'));

function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => console.log(`  ✓ ${name}`))
    .catch(e => { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

console.log('\ncapability-registry.test.js\n');

// ── Structural tests ──

(async () => {

  await test('registry loads and has summary', () => {
    const s = reg.summary();
    assert(s.total_capabilities > 0, 'expected at least one capability');
    assert(Array.isArray(s.domains));
    assert(typeof s.aliases_count === 'number');
  });

  await test('every record has the required schema fields', () => {
    const required = ['capability_id', 'domain', 'action', 'eligible_drivers', 'verification'];
    for (const c of reg.list()) {
      for (const f of required) {
        assert(c[f] !== undefined && c[f] !== null, `${c.capability_id || '(no id)'} missing ${f}`);
      }
      assert(typeof c.capability_id === 'string' && c.capability_id.includes('.'),
        `capability_id must be dotted: ${c.capability_id}`);
      assert(typeof c.domain === 'string' && c.domain.length > 0,
        `domain required: ${c.capability_id}`);
      assert(Array.isArray(c.eligible_drivers),
        `eligible_drivers must be array: ${c.capability_id}`);
      assert(c.verification && typeof c.verification.mode === 'string',
        `verification.mode required: ${c.capability_id}`);
    }
  });

  await test('capability_ids are unique', () => {
    const ids = reg.list().map(c => c.capability_id);
    const seen = new Set(ids);
    assert(seen.size === ids.length, `duplicate capability_ids found: ${ids.length - seen.size} dupes`);
  });

  // ── Domain coverage ──

  await test('every driver in the bridge has at least one capability', () => {
    const expectedDrivers = [
      'browser_native',
      'filesystem_native',
      'git_native',
      'node_native',
      'python_native',
      'windows_pc_native',
    ];
    const declaredDrivers = reg.drivers();
    for (const d of expectedDrivers) {
      assert(declaredDrivers.includes(d), `driver ${d} has no capabilities`);
      const caps = reg.byDriver(d);
      assert(caps.length > 0, `driver ${d} should have at least one capability`);
    }
  });

  await test('windows_pc_native covers mouse/keyboard/screen/window/process/audio/clipboard/power/device', () => {
    const caps = reg.byDriver('windows_pc_native');
    const domains = new Set(caps.map(c => c.domain));
    for (const expected of ['input.mouse', 'input.keyboard', 'screen', 'window', 'process', 'audio', 'clipboard', 'power', 'device.bluetooth', 'device.wifi', 'application', 'system.network']) {
      assert(domains.has(expected), `windows_pc_native should cover ${expected}`);
    }
  });

  // ── Intent-router parity ──

  await test('every intent-router capability has a registry entry', () => {
    // Pull capabilities from the intent-router's INTENT_CORPUS
    const ir = require(path.resolve(__dirname, '../../intent-router'));
    const intentCaps = new Set();
    for (const e of ir.INTENT_CORPUS) {
      if (e.capability) intentCaps.add(e.capability);
    }
    for (const cap of intentCaps) {
      const rec = reg.get(cap);
      assert(rec, `intent-router references ${cap} but registry has no record`);
    }
  });

  await test('every intent-router alias has a matching registry entry', () => {
    const ir = require(path.resolve(__dirname, '../../intent-router'));
    for (const [alias, canonical] of Object.entries(ir.CAPABILITY_ALIASES || {})) {
      const rec = reg.get(canonical);
      assert(rec, `intent-router alias ${alias} -> ${canonical} but registry has no record`);
      assert(reg.resolveAlias(alias) === canonical,
        `alias ${alias} doesn't resolve via registry.resolveAlias`);
    }
  });

  // ── Alias resolution ──

  await test('resolveAlias maps bluetooth.off to device.bluetooth.disable', () => {
    assert(reg.resolveAlias('bluetooth.off') === 'device.bluetooth.disable');
  });

  await test('resolveAlias maps mute to audio.mute', () => {
    assert(reg.resolveAlias('mute') === 'audio.mute');
  });

  await test('resolveAlias maps volume to audio.set_volume', () => {
    assert(reg.resolveAlias('volume') === 'audio.set_volume');
  });

  await test('resolveAlias returns null for unknown names', () => {
    assert(reg.resolveAlias('xyzzy-no-such-thing') === null);
    assert(reg.resolveAlias('') === null);
    assert(reg.resolveAlias(null) === null);
  });

  // ── Lookup / metadata ──

  await test('get returns the full record with arguments and verification', () => {
    const c = reg.get('audio.set_volume');
    assert(c);
    assert(c.arguments.level, 'should have level argument spec');
    assert(c.verification.mode === 'QUERY_STATE');
  });

  await test('get returns null for unknown ids', () => {
    assert(reg.get('totally.fake.capability') === null);
  });

  await test('metadataFor returns slim view (no arguments, no fallback)', () => {
    const m = reg.metadataFor('filesystem.read');
    assert(m);
    assert(m.capability_id === 'filesystem.read');
    assert(m.permission_class === 'review');
    assert(Array.isArray(m.eligible_drivers));
    assert(!('arguments' in m), 'metadata should be slim');
  });

  // ── Browse helpers ──

  await test('byDomain(audio) returns 3 audio caps', () => {
    const caps = reg.byDomain('audio');
    assert(caps.length === 3, `expected 3, got ${caps.length}`);
    for (const c of caps) assert(c.domain === 'audio');
  });

  await test('groupByDomain returns a map keyed by domain', () => {
    const g = reg.groupByDomain();
    assert(g.audio && g.audio.length === 3);
    assert(g.window && g.window.length >= 4);
    assert(typeof g === 'object');
  });

  await test('search by text matches description', () => {
    const results = reg.search('bluetooth');
    assert(results.length >= 2, 'should find enable+disable bluetooth caps');
    for (const c of results) assert(c.capability_id.includes('bluetooth'));
  });

  await test('search by capability_id fragment works', () => {
    const results = reg.search('mouse');
    assert(results.length >= 6, `expected ≥6 mouse caps, got ${results.length}`);
  });

  await test('search returns empty for empty query', () => {
    assert(reg.search('').length === 0);
    assert(reg.search(null).length === 0);
  });

  // ── Backend gaps surface ──

  await test('backendGaps includes display.set_brightness (no driver yet)', () => {
    const gaps = reg.backendGaps();
    const ids = gaps.map(c => c.capability_id);
    assert(ids.includes('display.set_brightness'),
      `expected display.set_brightness in gaps, got: ${ids.join(', ')}`);
  });

  // ── Domain sanity: count caps per domain ──

  await test('every domain has at least one capability', () => {
    const s = reg.summary();
    for (const d of s.domains) {
      assert(s.capabilities_per_domain[d] > 0, `domain ${d} has no capabilities`);
    }
  });

  // ── Permission rungs all use canonical names ──

  await test('permission_class uses one of 4 canonical rungs', () => {
    const allowed = new Set(['read-only', 'review', 'agent-actions', 'full-system']);
    for (const c of reg.list()) {
      assert(allowed.has(c.permission_class),
        `${c.capability_id} uses non-canonical rung: ${c.permission_class}`);
    }
  });

  // ── Total count sanity ──

  await test('total capability count matches summary', () => {
    const s = reg.summary();
    const listed = reg.list().length;
    assert(s.total_capabilities === listed,
      `summary says ${s.total_capabilities}, list() returned ${listed}`);
    assert(listed >= 50, `expected ≥50 capabilities, got ${listed}`);
  });

  console.log('\nDone.\n');
})();
