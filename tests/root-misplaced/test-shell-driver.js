'use strict';
/**
 * test-shell-driver.js
 * ═════════════════════
 * Tests the shell driver against the REAL OS shell (cmd.exe on
 * Windows). No shims, no stubs — actual child_process invocations.
 *
 * Tests:
 *   - identify / capabilities / health against real cmd.exe
 *   - execute shell.run with echo, dir (real output captured)
 *   - execute shell.which resolves a real binary path
 *   - preflight + execute: allowlist blocks unauthorized commands
 *   - preflight + execute: blocklist blocks dangerous patterns
 *   - execute shell.run-script invokes a real .bat file
 *   - execute shell.audit records real audit entries
 *   - verify / snapshot / shutdown
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ShellDriver = require('../../lib/control/drivers/shell.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch(e => { fail++; console.log(`  ✗ ${name}\n    ${e.message}`); });
}

function makeTmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purpclaw-shell-${label}-`));
}

(async () => {
  console.log(`\n  ── shell driver (real cmd.exe on ${process.platform}) ─────\n`);

  const driver = new ShellDriver({ workingDir: os.tmpdir() });

  // ── contract ─────────────────────────────────────────────────────
  await test('identify: returns stable id, application, surface, platform', async () => {
    const id = await driver.identify();
    assert.strictEqual(id.driverId, 'shell_native');
    assert.strictEqual(id.application, 'shell');
    assert.ok(id.surface);
    assert.ok(id.platform);
    assert.ok(id.detectedAt);
  });

  await test('capabilities: lists exactly 5 capabilities with correct ids', async () => {
    const c = await driver.capabilities();
    const ids = c.capabilities.map(x => x.id);
    assert.deepStrictEqual(ids.sort(), [
      'shell.audit',
      'shell.list-cmds',
      'shell.run',
      'shell.run-script',
      'shell.which',
    ]);
  });

  await test('capabilities: shell.run is mutating, which/audit are not', async () => {
    const c = await driver.capabilities();
    const run = c.capabilities.find(x => x.id === 'shell.run');
    const which = c.capabilities.find(x => x.id === 'shell.which');
    const audit = c.capabilities.find(x => x.id === 'shell.audit');
    assert.strictEqual(run.mutating, true);
    assert.strictEqual(which.mutating, false);
    assert.strictEqual(audit.mutating, false);
  });

  // ── health ───────────────────────────────────────────────────────
  await test('health: HEALTHY against real cmd.exe, allowed count > 0', async () => {
    const h = await driver.health();
    assert.strictEqual(h.status, 'HEALTHY', JSON.stringify(h.problems));
    assert.strictEqual(h.applicationFound, true);
    assert.ok(h.allowedCommands > 0);
    assert.ok(h.blockedPatterns > 0);
  });

  await test('health: BROKEN when shellBin path is invalid', async () => {
    const badBin = process.platform === 'win32' ? 'C:\\nope\\bad-shell.exe' : '/nope/bad/sh';
    const bad = new ShellDriver({ shellBin: badBin });
    const h = await bad.health();
    assert.strictEqual(h.status, 'BROKEN');
  });

  // ── execute: real OS calls ───────────────────────────────────────
  await test('execute shell.run: real echo returns SHELL_TEST_OK', async () => {
    const r = await driver.execute({
      capability: 'shell.run',
      args: { command: process.platform === 'win32' ? 'echo SHELL_TEST_OK' : 'echo SHELL_TEST_OK' },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error || r.stderr);
    assert.ok(/SHELL_TEST_OK/.test(r.stdout), `stdout: ${r.stdout}`);
    assert.strictEqual(r.exitCode, 0);
  });

  await test('execute shell.run: real where command resolves a binary', async () => {
    const r = await driver.execute({
      capability: 'shell.run',
      args: { command: 'where node' },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.ok(/node/i.test(r.stdout), `expected node in stdout, got: ${r.stdout}`);
  });

  await test('execute shell.which: resolves a real binary path', async () => {
    const r = await driver.execute({
      capability: 'shell.which',
      args: { command: process.platform === 'win32' ? 'where' : 'command' },
    });
    // where is in allowlist; on Windows, `where where` returns C:\Windows\System32\where.exe
    assert.strictEqual(r.status, 'SUCCESS');
    assert.ok(r.resolved, 'should resolve to a path');
    assert.ok(/where/i.test(r.resolved), `path: ${r.resolved}`);
  });

  await test('execute shell.list-cmds: returns full allowlist', async () => {
    const r = await driver.execute({ capability: 'shell.list-cmds', args: {} });
    assert.strictEqual(r.status, 'SUCCESS');
    assert.ok(Array.isArray(r.allowedCommands));
    assert.ok(r.allowedCommands.length > 0);
    assert.ok(r.allowedCommands.includes('node'));
  });

  // ── safety gates ─────────────────────────────────────────────────
  await test('preflight: non-allowlisted command → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'shell.run',
      args: { command: 'some-unauthorized-tool --flag' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /allowlist/i.test(i)));
  });

  await test('preflight: dangerous pattern → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'shell.run',
      args: { command: 'rm -rf /something' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /dangerous pattern/i.test(i)));
  });

  await test('execute shell.run: rm -rf / blocked → FAILURE', async () => {
    const r = await driver.execute({
      capability: 'shell.run',
      args: { command: 'rm -rf /' },
    });
    // preflight would block it but the driver also short-circuits in _executeRun
    // via the blocklist; either way it must not execute
    assert.strictEqual(r.status, 'FAILURE');
  });

  // ── run-script ───────────────────────────────────────────────────
  await test('execute shell.run-script: runs a real .bat file', async () => {
    const tmp = makeTmpDir('script');
    const scriptPath = path.join(tmp, 'hello.bat');
    const isWin = process.platform === 'win32';
    if (isWin) {
      fs.writeFileSync(scriptPath, '@echo off\r\necho SCRIPT_RAN_OK\r\n');
    } else {
      fs.writeFileSync(scriptPath, '#!/bin/sh\necho SCRIPT_RAN_OK\n');
      fs.chmodSync(scriptPath, 0o755);
    }
    const r = await driver.execute({
      capability: 'shell.run-script',
      args: { script: scriptPath },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error || r.stderr);
    assert.ok(/SCRIPT_RAN_OK/.test(r.stdout), `stdout: ${r.stdout}`);
  });

  await test('preflight: shell.run-script with missing file → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'shell.run-script',
      args: { script: 'C:\\nope\\does-not-exist.bat' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /does not exist/i.test(i)));
  });

  // ── audit trail ──────────────────────────────────────────────────
  await test('execute shell.audit: records real audit entries with hashes', async () => {
    // Run something to ensure audit has at least one entry
    await driver.execute({ capability: 'shell.run', args: { command: 'echo AUDIT_PROBE' } });
    const r = await driver.execute({ capability: 'shell.audit', args: {} });
    assert.strictEqual(r.status, 'SUCCESS');
    assert.ok(r.entries.length > 0, 'audit log should have entries');
    const first = r.entries[0];
    assert.ok(first.hash, 'each entry has a hash');
    assert.match(first.hash, /^[a-f0-9]{16}$/);
    assert.ok(typeof first.exitCode === 'number');
    assert.ok(first.durationMs >= 0);
  });

  // ── verify / snapshot / shutdown ─────────────────────────────────
  await test('verify: SUCCESS result passes', async () => {
    const r = await driver.execute({ capability: 'shell.run', args: { command: 'echo X' } });
    const v = await driver.verify({ capability: 'shell.run' }, r);
    assert.strictEqual(v.passed, true);
  });

  await test('verify: FAILURE result fails', async () => {
    const fake = { status: 'FAILURE', error: 'simulated' };
    const v = await driver.verify({ capability: 'shell.run' }, fake);
    assert.strictEqual(v.passed, false);
    assert.match(v.reason, /simulated/);
  });

  await test('snapshot: restorable=false, stateless driver', async () => {
    const s = await driver.snapshot();
    assert.strictEqual(s.driverId, 'shell_native');
    assert.strictEqual(s.restorable, false);
  });

  await test('shutdown: returns shutdown=true with audit count', async () => {
    const s = await driver.shutdown();
    assert.strictEqual(s.shutdown, true);
    assert.ok(s.auditEntriesAtShutdown >= 0);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch(e => { console.error('SUITE CRASH:', e); process.exit(2); });
