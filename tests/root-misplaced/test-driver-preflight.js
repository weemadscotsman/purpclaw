'use strict';

/**
 * test-driver-preflight.js
 * ════════════════════════════════════════════════════════════════════
 * Tests for the driver preflight checks.
 *
 * Stolen from the Hermes install flow's preflight step. Each test
 * exercises a real binary probe — no mocks.
 *
 * Run: `node test-driver-preflight.js` — exits 0 on all pass, 1 on fail.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const {
  DRIVERS,
  probeOnPath,
  runPreflight,
} = require('../../lib/driver-preflight');

let totalAssertions = 0;
let failedAssertions = 0;
const failures = [];

function test(name, fn) {
  totalAssertions++;
  try {
    fn();
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    failedAssertions++;
    failures.push({ name, err });
    process.stdout.write(`  FAIL  ${name}\n         ${err.message}\n`);
  }
}

function main() {
  console.log('── Driver preflight — catalog & constants ────────');

  test('DRIVERS catalog has exactly 10 native drivers', () => {
    assert.strictEqual(DRIVERS.length, 10);
  });

  test('catalog includes all 10 expected driver ids', () => {
    const ids = DRIVERS.map((d) => d.id).sort();
    assert.deepStrictEqual(ids, [
      'blender', 'ffmpeg', 'filesystem', 'git', 'mcp',
      'node', 'python', 'shell', 'unreal', 'websearch',
    ]);
  });

  test('every driver has id, surface, probe function, installHint', () => {
    for (const d of DRIVERS) {
      assert.strictEqual(typeof d.id, 'string');
      assert.strictEqual(typeof d.surface, 'string');
      assert.strictEqual(typeof d.probe, 'function');
      assert.strictEqual(typeof d.installHint, 'string');
    }
  });

  test('every driver probe returns an object with ok + detail', () => {
    for (const d of DRIVERS) {
      const r = d.probe();
      assert.strictEqual(typeof r.ok, 'boolean', `${d.id} probe did not return boolean ok`);
      assert.strictEqual(typeof r.detail, 'string', `${d.id} probe did not return string detail`);
    }
  });

  console.log('\n── Driver preflight — runPreflight() end-to-end ──');

  test('runPreflight returns a report with all 10 drivers', () => {
    const r = runPreflight();
    assert.strictEqual(r.totalDrivers, 10);
    assert.strictEqual(r.results.length, 10);
  });

  test('runPreflight results match the catalog order', () => {
    const r = runPreflight();
    for (let i = 0; i < 10; i++) {
      assert.strictEqual(r.results[i].id, DRIVERS[i].id);
    }
  });

  test('summary.readyIds + summary.missingIds == 10', () => {
    const r = runPreflight();
    assert.strictEqual(r.summary.readyIds.length + r.summary.missingIds.length, 10);
    assert.strictEqual(r.results.filter((x) => x.ok).length, r.summary.readyIds.length);
    assert.strictEqual(r.results.filter((x) => !x.ok).length, r.summary.missingIds.length);
  });

  test('counters total/ready/missing add up', () => {
    const r = runPreflight();
    assert.strictEqual(r.ready + r.missing, r.totalDrivers);
  });

  test('report has a numeric ts field', () => {
    const r = runPreflight();
    assert.strictEqual(typeof r.ts, 'number');
  });

  console.log('\n── Driver preflight — known-good probes ────────────');

  test('filesystem probe is always ok (in-process)', () => {
    const r = DRIVERS.find((d) => d.id === 'filesystem').probe();
    assert.strictEqual(r.ok, true);
    assert.ok(r.detail.includes('in-process'));
  });

  test('node probe reports the running Node version', () => {
    const r = DRIVERS.find((d) => d.id === 'node').probe();
    assert.strictEqual(r.ok, true);
    assert.ok(r.detail.includes(process.versions.node));
  });

  test('shell probe is always ok (cmd.exe or sh)', () => {
    const r = DRIVERS.find((d) => d.id === 'shell').probe();
    assert.strictEqual(r.ok, true);
  });

  test('mcp probe is always ok (in-process fallback)', () => {
    const r = DRIVERS.find((d) => d.id === 'mcp').probe();
    assert.strictEqual(r.ok, true);
  });

  test('websearch probe is always ok (Node https)', () => {
    const r = DRIVERS.find((d) => d.id === 'websearch').probe();
    assert.strictEqual(r.ok, true);
  });

  console.log('\n── Driver preflight — live binary checks ──────────');

  test('git probe: ok if git is on PATH (typical dev box)', () => {
    const r = DRIVERS.find((d) => d.id === 'git').probe();
    // Don't assert ok — git may be missing. Just assert shape.
    assert.strictEqual(typeof r.ok, 'boolean');
  });

  test('python probe: ok if any python 3.x is reachable', () => {
    const r = DRIVERS.find((d) => d.id === 'python').probe();
    assert.strictEqual(typeof r.ok, 'boolean');
  });

  test('ffmpeg probe: ok if BtbN install OR ffmpeg + ffprobe on PATH', () => {
    const r = DRIVERS.find((d) => d.id === 'ffmpeg').probe();
    assert.strictEqual(typeof r.ok, 'boolean');
  });

  test('unreal probe: ok if UE 5.8 at standard paths', () => {
    const r = DRIVERS.find((d) => d.id === 'unreal').probe();
    assert.strictEqual(typeof r.ok, 'boolean');
  });

  test('blender probe: ok if blender at standard paths OR on PATH', () => {
    const r = DRIVERS.find((d) => d.id === 'blender').probe();
    assert.strictEqual(typeof r.ok, 'boolean');
  });

  console.log('\n─────────────────────────────────────────────────────────');
  console.log(`Total: ${totalAssertions}   Passed: ${totalAssertions - failedAssertions}   Failed: ${failedAssertions}`);
  if (failedAssertions > 0) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f.name}\n    ${f.err.stack || f.err.message}`);
    process.exitCode = 1;
  } else {
    console.log('All tests pass.');
  }
}

main();
