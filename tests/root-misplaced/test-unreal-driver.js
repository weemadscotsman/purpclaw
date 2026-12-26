'use strict';
/**
 * test-unreal-driver.js
 * ═════════════════════════
 * Tests the unreal driver against the REAL UE 5.8 install at
 * D:\Epic Games\UE_5.8\. Uses a copy of the TP_Blank template
 * to avoid mutating the engine install.
 *
 * Tests:
 *   - identify / capabilities / health against real engine path
 *   - execute unreal.info reads Build.version + runs real Python
 *   - execute unreal.project-info parses a real .uproject
 *   - execute unreal.editor-status queries tasklist for real editor process
 *   - execute unreal.python runs real code via UE's bundled Python
 *   - preflight gates (missing project, missing script, missing target/...)
 *   - verify / snapshot / shutdown
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const UnrealDriver = require('../../lib/control/drivers/unreal.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch(e => { fail++; console.log(`  ✗ ${name}\n    ${e.message}`); });
}

// Copy a real UE template to a writable location for tests that need a .uproject
function copyTemplate() {
  const src = 'D:\\Epic Games\\UE_5.8\\Templates\\TP_Blank\\TP_Blank.uproject';
  if (!fs.existsSync(src)) {
    throw new Error(`Template not found: ${src} — UE 5.8 must be installed`);
  }
  const dst = path.resolve(__dirname, 'proof', 'TP_Blank_test.uproject');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return dst;
}

(async () => {
  console.log('\n  ── unreal driver (real UE 5.8 install) ─────────────────\n');

  // ── contract ─────────────────────────────────────────────────────
  await test('identify: returns stable id, engine path, project path', async () => {
    const d = new UnrealDriver();
    const id = await d.identify();
    assert.strictEqual(id.driverId, 'unreal_native');
    assert.strictEqual(id.application, 'unreal');
    assert.match(id.version, /^\d+\.\d+\.\d+$/);
    assert.ok(id.enginePath.includes('UE_5.8'));
    assert.ok(id.detectedAt);
  });

  await test('capabilities: lists 7 capabilities with correct ids', async () => {
    const d = new UnrealDriver();
    const c = await d.capabilities();
    const ids = c.capabilities.map(x => x.id);
    assert.deepStrictEqual(ids.sort(), [
      'unreal.build',
      'unreal.cook',
      'unreal.editor-status',
      'unreal.info',
      'unreal.project-info',
      'unreal.python',
      'unreal.run-uat',
    ]);
  });

  await test('capabilities: info + editor-status non-mutating; build/cook destructive', async () => {
    const d = new UnrealDriver();
    const c = await d.capabilities();
    const info = c.capabilities.find(x => x.id === 'unreal.info');
    const editor = c.capabilities.find(x => x.id === 'unreal.editor-status');
    const build = c.capabilities.find(x => x.id === 'unreal.build');
    const cook = c.capabilities.find(x => x.id === 'unreal.cook');
    assert.strictEqual(info.mutating, false);
    assert.strictEqual(editor.mutating, false);
    assert.strictEqual(build.mutating, true);
    assert.deepStrictEqual(build.destructiveActions, ['run']);
    assert.strictEqual(cook.mutating, true);
    assert.deepStrictEqual(cook.destructiveActions, ['run']);
  });

  // ── health ───────────────────────────────────────────────────────
  await test('health: HEALTHY when UE 5.8 is installed, version parsed from Build.version', async () => {
    const d = new UnrealDriver();
    const h = await d.health();
    assert.strictEqual(h.status, 'HEALTHY', JSON.stringify(h.problems));
    assert.strictEqual(h.applicationFound, true);
    assert.match(h.version, /^\d+\.\d+\.\d+$/);
    assert.strictEqual(h.capabilityCount, 7);
  });

  await test('health: BROKEN when engine path is invalid', async () => {
    const d = new UnrealDriver({ enginePath: 'C:\\nope\\bad-engine' });
    const h = await d.health();
    assert.strictEqual(h.status, 'BROKEN');
    assert.ok(h.problems.length > 0);
  });

  // ── execute: real UE 5.8 ─────────────────────────────────────────
  await test('execute unreal.info: returns engine version + real Python path', async () => {
    const d = new UnrealDriver();
    const r = await d.execute({ capability: 'unreal.info', args: {} });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.match(r.engineVersion, /^\d+\.\d+\.\d+$/);
    assert.ok(r.python.includes('python'), `python: ${r.python}`);
    assert.ok(r.editorBinary.endsWith('UnrealEditor.exe'));
  });

  await test('execute unreal.project-info: parses a real .uproject', async () => {
    const project = copyTemplate();
    const d = new UnrealDriver();
    const r = await d.execute({ capability: 'unreal.project-info', args: { project } });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.ok(r.parsed);
    assert.ok(r.parsed.Modules || r.parsed.plugins || r.parsed.Plugins,
      'uproject JSON should have Modules / Plugins fields');
  });

  await test('execute unreal.editor-status: returns tasklist result', async () => {
    const d = new UnrealDriver();
    const r = await d.execute({ capability: 'unreal.editor-status', args: {} });
    assert.strictEqual(r.status, 'SUCCESS');
    assert.strictEqual(typeof r.running, 'boolean');
    assert.ok(r.processCount >= 0);
    // The editor may or may not be running — both are valid outcomes.
  });

  await test('execute unreal.python: runs real Python via UE bundled interpreter', async () => {
    const project = copyTemplate();
    const d = new UnrealDriver();
    const r = await d.execute({
      capability: 'unreal.python',
      args: {
        project,
        code: 'import sys, json; print("UE_PYTHON_OK " + sys.version.split()[0] + " " + sys.executable)',
      },
    });
    assert.strictEqual(r.status, 'SUCCESS', r.error || r.stderr);
    assert.ok(/UE_PYTHON_OK/.test(r.stdout), `stdout: ${r.stdout}`);
    // Confirm the executable is UE's bundled Python, not system Python
    assert.ok(/UE_5\.8.*python/i.test(r.stdout) || /Engine.*python/i.test(r.stdout),
      `expected UE bundled python in stdout: ${r.stdout}`);
  });

  await test('execute unreal.python: script file path works', async () => {
    const project = copyTemplate();
    const scriptPath = path.resolve(__dirname, 'proof', 'ue-test-script.py');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, 'import sys; print("SCRIPT_FILE_OK " + sys.executable)\n');
    const d = new UnrealDriver();
    const r = await d.execute({ capability: 'unreal.python', args: { project, script: scriptPath } });
    assert.strictEqual(r.status, 'SUCCESS', r.error || r.stderr);
    assert.ok(/SCRIPT_FILE_OK/.test(r.stdout), `stdout: ${r.stdout}`);
  });

  // ── preflight ────────────────────────────────────────────────────
  await test('preflight: project-info missing project → canExecute=false', async () => {
    const d = new UnrealDriver();
    const p = await d.preflight({ capability: 'unreal.project-info', args: {} });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /project/i.test(i)));
  });

  await test('preflight: build missing target/platform/configuration → 3 issues', async () => {
    const d = new UnrealDriver();
    const p = await d.preflight({ capability: 'unreal.build', args: { project: 'D:\\Epic Games\\UE_5.8\\Templates\\TP_Blank\\TP_Blank.uproject' } });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /target/i.test(i)));
    assert.ok(p.issues.some(i => /platform/i.test(i)));
    assert.ok(p.issues.some(i => /configuration/i.test(i)));
  });

  await test('preflight: cook missing platform → canExecute=false', async () => {
    const d = new UnrealDriver();
    const p = await d.preflight({ capability: 'unreal.cook', args: { project: 'D:\\Epic Games\\UE_5.8\\Templates\\TP_Blank\\TP_Blank.uproject' } });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /platform/i.test(i)));
  });

  await test('preflight: project-info non-existent file → canExecute=false', async () => {
    const d = new UnrealDriver();
    const p = await d.preflight({
      capability: 'unreal.project-info',
      args: { project: 'C:\\nope\\does-not-exist.uproject' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /does not exist/i.test(i)));
  });

  // ── failure path ──────────────────────────────────────────────────
  await test('execute unreal.project-info on non-existent file returns FAILURE', async () => {
    const d = new UnrealDriver();
    const r = await d.execute({
      capability: 'unreal.project-info',
      args: { project: 'C:\\nope\\missing.uproject' },
    });
    assert.strictEqual(r.status, 'FAILURE');
  });

  // ── verify / snapshot / shutdown ─────────────────────────────────
  await test('verify: SUCCESS result passes', async () => {
    const d = new UnrealDriver();
    const r = await d.execute({ capability: 'unreal.info', args: {} });
    const v = await d.verify({ capability: 'unreal.info' }, r);
    assert.strictEqual(v.passed, true);
  });

  await test('snapshot: restorable=false (stateless driver)', async () => {
    const d = new UnrealDriver();
    const s = await d.snapshot();
    assert.strictEqual(s.driverId, 'unreal_native');
    assert.strictEqual(s.restorable, false);
  });

  await test('shutdown: returns shutdown=true', async () => {
    const d = new UnrealDriver();
    const s = await d.shutdown();
    assert.strictEqual(s.shutdown, true);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch(e => { console.error('SUITE CRASH:', e); process.exit(2); });
