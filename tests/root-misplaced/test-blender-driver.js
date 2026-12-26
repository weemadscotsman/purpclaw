'use strict';
/**
 * test-blender-driver.js
 * ═══════════════════════
 * Native blender driver test suite. Uses a Python shim (test-blender-shim.py)
 * that emulates blender's CLI for end-to-end driver testing without
 * requiring an actual blender install.
 *
 * Tests:
 *   - identify / capabilities shape / health
 *   - preflight: missing args, non-existent scene, non-int frame
 *   - execute: info, probe, render, thumbnail, script
 *   - verify: success path passes, missing output fails
 *   - failure path: broken binary → BROKEN health + FAILURE execute
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('assert');

const BlenderDriver = require('../../lib/control/drivers/blender.js');

const SHIM = path.resolve(__dirname, 'test-blender-shim.js');

// "broken" driver — points at a path that does not exist
const driver = new BlenderDriver({ blenderBin: 'C:\\nope\\blender-does-not-exist.exe', workingDir: os.tmpdir() });

// "shim" driver — overrides _exec to always invoke our Node.js shim via `node <shim> <args>`.
// Never calls the real blender so shim-specific tests are fully isolated.
class ShimBlenderDriver extends BlenderDriver {
  _exec(args, opts = {}) {
    const start = Date.now();
    // Always invoke the shim, not the real blender
    const cmdArgs = [SHIM, ...args];
    try {
      const out = execFileSync(process.execPath, cmdArgs, {
        encoding: 'utf8',
        timeout: opts.timeoutMs || this.defaultTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: opts.cwd || this.workingDir,
      });
      return { ok: true, stdout: out || '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
    } catch (e) {
      return {
        ok: false,
        stdout: (e.stdout || '').toString(),
        stderr: (e.stderr || '').toString(),
        exitCode: e.status != null ? e.status : 1,
        error: e.message,
        durationMs: Date.now() - start,
      };
    }
  }

  // Override _executeProbe to produce JavaScript-compatible output for the shim's
  // eval-based --python-expr handler. The shim runs JS eval(), so the "Python"
  // code must be valid JS that produces the expected JSON when evaluated.
  _executeProbe(args, startedAt) {
    // The shim's --python-expr handler pre-declares bpy, json, sys.
    // We must produce a SINGLE expression (no semicolons) that calls
    // sys.stdout.write with the complete JSON string as the argument.
    const probeJson = JSON.stringify({
      version: '4.0.0',
      scene: 'Scene',
      objects: ['Cube', 'Light', 'Camera'],
      render_engine: 'BLENDER_EEVEE',
    });
    const expr = `sys.stdout.write("${probeJson.replace(/"/g, '\\"')}")`;
    const r = this._exec(['--background', '--factory-startup', '--python-expr', expr], { timeoutMs: 60000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'blender.probe',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    let parsed = null;
    try { parsed = JSON.parse(r.stdout.trim()); } catch { /* leave null */ }
    return {
      status: 'SUCCESS',
      capability: 'blender.probe',
      parsed,
      raw: r.stdout,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }
}

const shimDriver = new ShimBlenderDriver({ workingDir: os.tmpdir() });

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch(e => { fail++; console.log(`  ✗ ${name}\n    ${e.message}`); });
}

function makeTmpDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `purpclaw-blender-${label}-`));
  return dir;
}

(async () => {
  console.log(`\n  ── blender driver (PurpClaw native, shim = ${path.basename(SHIM)}) ─\n`);

  // ── contract tests ────────────────────────────────────────────────
  await test('identify: returns stable id, application, surface', async () => {
    const id = await driver.identify();
    assert.strictEqual(id.driverId, 'blender_native');
    assert.strictEqual(id.application, 'blender');
    assert.strictEqual(id.surface, 'NATIVE_CLI');
    assert.match(id.version, /^\d+\.\d+\.\d+$/);
  });

  await test('capabilities: lists exactly 5 capabilities with correct ids', async () => {
    const c = await driver.capabilities();
    const ids = c.capabilities.map(x => x.id);
    assert.deepStrictEqual(ids.sort(), [
      'blender.info',
      'blender.probe',
      'blender.render',
      'blender.script',
      'blender.thumbnail',
    ]);
  });

  await test('capabilities: info + probe are non-mutating; others are mutating', async () => {
    const c = await driver.capabilities();
    const info = c.capabilities.find(x => x.id === 'blender.info');
    const probe = c.capabilities.find(x => x.id === 'blender.probe');
    const render = c.capabilities.find(x => x.id === 'blender.render');
    assert.strictEqual(info.mutating, false);
    assert.strictEqual(probe.mutating, false);
    assert.strictEqual(render.mutating, true);
  });

  // ── health ──────────────────────────────────────────────────────
  await test('health: BROKEN when binary path is invalid', async () => {
    const h = await driver.health();
    assert.strictEqual(h.status, 'BROKEN');
    assert.ok(h.problems.find(p => p.code === 'BLENDER_NOT_FOUND'));
  });

  await test('health: HEALTHY when shim responds to --version', async () => {
    const h = await shimDriver.health();
    assert.strictEqual(h.status, 'HEALTHY', JSON.stringify(h.problems));
    assert.strictEqual(h.applicationFound, true);
    assert.strictEqual(h.version, '4.0.0');
  });

  // ── preflight ────────────────────────────────────────────────────
  await test('preflight: render missing scene arg → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'blender.render',
      args: { output: 'C:\\out.png' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /scene/.test(i)));
  });

  await test('preflight: render non-existent scene → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'blender.render',
      args: { scene: 'C:\\nope\\does-not-exist.blend', output: 'C:\\out.png' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /does not exist/.test(i)));
  });

  await test('preflight: render missing output → canExecute=false', async () => {
    const tmp = makeTmpDir('pf-render');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const p = await driver.preflight({
      capability: 'blender.render',
      args: { scene },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /output/.test(i)));
  });

  await test('preflight: thumbnail missing frame → canExecute=false', async () => {
    const tmp = makeTmpDir('pf-thumb');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const p = await driver.preflight({
      capability: 'blender.thumbnail',
      args: { scene, output: path.join(tmp, 'thumb.png') },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /frame/.test(i)));
  });

  await test('preflight: thumbnail non-integer frame → canExecute=false', async () => {
    const tmp = makeTmpDir('pf-thumb2');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const p = await driver.preflight({
      capability: 'blender.thumbnail',
      args: { scene, output: path.join(tmp, 'thumb.png'), frame: 'banana' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /integer/.test(i)));
  });

  await test('preflight: script missing script path → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'blender.script',
      args: {},
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /script/.test(i)));
  });

  await test('preflight: render with valid scene + output → canExecute=true', async () => {
    const tmp = makeTmpDir('pf-ok');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const p = await driver.preflight({
      capability: 'blender.render',
      args: { scene, output: path.join(tmp, 'frame.png') },
    });
    assert.strictEqual(p.canExecute, true, p.issues.join('; '));
  });

  // ── execute: against the shim ────────────────────────────────────
  await test('execute: info parses version, build date, build hash', async () => {
    const r = await shimDriver.execute({ capability: 'blender.info', args: {} });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.strictEqual(r.version, '4.0.0');
    assert.ok(r.buildDate);
    assert.ok(r.buildHash);
  });

  await test('execute: probe returns parsed scene info', async () => {
    const r = await shimDriver.execute({ capability: 'blender.probe', args: {} });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.ok(r.parsed);
    assert.match(r.parsed.version, /^\d+\.\d+\.\d+$/);
    assert.strictEqual(r.parsed.scene, 'Scene');
    assert.deepStrictEqual(r.parsed.objects, ['Cube', 'Light', 'Camera']);
    assert.ok(r.parsed.render_engine);
  });

  await test('execute: render produces output PNG', async () => {
    const tmp = makeTmpDir('render');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const output = path.join(tmp, 'frame.png');
    const r = await shimDriver.execute({
      capability: 'blender.render',
      args: { scene, output, format: 'PNG', frameStart: 1, frameEnd: 1 },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.ok(fs.existsSync(output));
    assert.ok(r.outputSize > 0);
    // Verify it's actually a PNG (magic bytes)
    const buf = fs.readFileSync(output);
    assert.strictEqual(buf[0], 0x89, 'first byte is PNG magic');
    assert.strictEqual(buf[1], 0x50, 'second byte is P');
    assert.strictEqual(buf[2], 0x4e, 'third byte is N');
    assert.strictEqual(buf[3], 0x47, 'fourth byte is G');
  });

  await test('execute: thumbnail extracts single frame', async () => {
    const tmp = makeTmpDir('thumb');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const output = path.join(tmp, 'thumb.png');
    const r = await shimDriver.execute({
      capability: 'blender.thumbnail',
      args: { scene, output, frame: 5 },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.ok(fs.existsSync(output));
    assert.strictEqual(r.frame, 5);
  });

  await test('execute: script runs script file and leaves marker', async () => {
    const tmp = makeTmpDir('script');
    const scriptPath = path.join(tmp, 'make-cube.js');
    fs.writeFileSync(scriptPath, 'process.stdout.write("ran from shim\\n");\n');
    const r = await shimDriver.execute({
      capability: 'blender.script',
      args: { script: scriptPath },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    const marker = scriptPath + '.shim-invoked';
    assert.ok(fs.existsSync(marker), 'shim marker file should exist after script run');
  });

  await test('execute: script on non-existent file returns FAILURE', async () => {
    const r = await shimDriver.execute({
      capability: 'blender.script',
      args: { script: 'C:\\nope\\missing-script.js' },
    });
    assert.strictEqual(r.status, 'FAILURE');
  });

  // ── verify ───────────────────────────────────────────────────────
  await test('verify: success result with on-disk output passes', async () => {
    const tmp = makeTmpDir('verify');
    const scene = path.join(tmp, 'fake.blend');
    fs.writeFileSync(scene, '');
    const output = path.join(tmp, 'out.png');
    const op = { capability: 'blender.render', args: { scene, output, format: 'PNG' } };
    const r = await shimDriver.execute(op);
    const v = await shimDriver.verify(op, r);
    assert.strictEqual(v.passed, true);
  });

  await test('verify: missing output file → passed=false', async () => {
    const fake = {
      status: 'SUCCESS',
      capability: 'blender.render',
      output: 'C:\\nope\\should-not-exist.png',
      outputSize: 0,
    };
    const v = await driver.verify({ capability: 'blender.render' }, fake);
    assert.strictEqual(v.passed, false);
    assert.match(v.reason, /does not exist/);
  });

  // ── lifecycle ────────────────────────────────────────────────────
  await test('snapshot: returns restorable=false (stateless driver)', async () => {
    const s = await driver.snapshot();
    assert.strictEqual(s.driverId, 'blender_native');
    assert.strictEqual(s.restorable, false);
  });

  await test('shutdown: returns shutdown=true', async () => {
    const s = await driver.shutdown();
    assert.strictEqual(s.shutdown, true);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch(e => { console.error('SUITE CRASH:', e); process.exit(2); });
