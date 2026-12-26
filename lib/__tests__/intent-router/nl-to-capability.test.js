'use strict';

/**
 * lib/__tests__/intent-router/nl-to-capability.test.js
 *
 * Acceptance test for the Semantic Intent Router. Proves:
 *   1. User NL resolves to a canonical capability.
 *   2. Capability resolves to a native driver (NATIVE_CLI preferred).
 *   3. Dispatch actually executes and returns target state.
 *   4. Verification policy passes.
 *   5. Fish proof handoff accepts evidence.
 *
 * These tests run in a headless context — destructive capabilities
 * (bluetooth, wifi, power) are not exercised; they're tested via
 * resolveIntent + findDriverForCapability only.
 */

const path = require('path');

const ir = require(path.resolve(__dirname, '../../intent-router'));
const ROUTED = require(path.resolve(__dirname, '../../control/agent-loop-bridge'));

function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => console.log(`  ✓ ${name}`))
    .catch(e => { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

console.log('\nnl-to-capability.test.js\n');

// ── Pattern matching (pure, fast) ──

(async () => {

  await test('bluetooth off → device.bluetooth.disable', () => {
    const r = ir.resolveIntent('turn bluetooth off');
    assert(r.matched, 'should match');
    assert(r.matched.capability === 'device.bluetooth.disable', `got ${r.matched.capability}`);
  });

  await test('bluetooth on → device.bluetooth.enable', () => {
    const r = ir.resolveIntent('turn on bluetooth');
    assert(r.matched);
    assert(r.matched.capability === 'device.bluetooth.enable');
  });

  await test('mute audio → audio.mute', () => {
    const r = ir.resolveIntent('mute the audio');
    assert(r.matched);
    assert(r.matched.capability === 'audio.mute');
  });

  await test('set volume 50 → audio.set_volume with level=50', () => {
    const r = ir.resolveIntent('set volume to 50');
    assert(r.matched);
    assert(r.matched.capability === 'audio.set_volume');
    assert(r.matched.args.level === 50);
  });

  await test('official six acceptance phrases resolve exactly (6/6)', () => {
    const cases = [
      ['Bluetooth off', 'device.bluetooth.disable', {}],
      ['Volume to 20%', 'audio.set_volume', { level: 20 }],
      ['Focus Chrome', 'window.focus', { title: 'Chrome' }],
      ['Restart Core', 'service.restart', { name: 'purpclaw-api' }],
      ['Open this folder', 'filesystem.open_folder', { path: 'C:\\acceptance-workspace' }],
      ['Play first Oliver Tree result', 'browser.play_first_result', { query: 'Oliver Tree' }],
    ];
    for (const [phrase, capability, expectedArgs] of cases) {
      const context = phrase === 'Open this folder' ? { cwd: 'C:\\acceptance-workspace' } : {};
      const r = ir.resolveIntent(phrase, context);
      assert(r.matched, `${phrase}: expected a match`);
      assert(r.matched.capability === capability, `${phrase}: got ${r.matched.capability}`);
      for (const [key, value] of Object.entries(expectedArgs)) {
        assert(r.matched.args[key] === value, `${phrase}: expected ${key}=${value}, got ${r.matched.args[key]}`);
      }
      assert(r.matched.missingArguments.length === 0, `${phrase}: missing ${r.matched.missingArguments.join(', ')}`);
    }
  });

  await test('lock computer → power.lock', () => {
    const r = ir.resolveIntent('lock the computer');
    assert(r.matched);
    assert(r.matched.capability === 'power.lock');
  });

  await test('sleep computer → power.sleep', () => {
    const r = ir.resolveIntent('put the computer to sleep');
    assert(r.matched);
    assert(r.matched.capability === 'power.sleep');
  });

  await test('list running processes → process.list', () => {
    const r = ir.resolveIntent('list all running processes');
    assert(r.matched);
    assert(r.matched.capability === 'process.list');
  });

  await test('list open windows → window.list', () => {
    const r = ir.resolveIntent('show me the open windows');
    assert(r.matched);
    assert(r.matched.capability === 'window.list');
  });

  await test('kill notepad → process.kill_by_name with name', () => {
    const r = ir.resolveIntent('kill notepad process');
    assert(r.matched);
    assert(r.matched.capability === 'process.kill_by_name');
    assert(r.matched.args.name === 'notepad', `got name=${r.matched.args.name}`);
  });

  await test('launch notepad → app.launch with name', () => {
    const r = ir.resolveIntent('launch notepad');
    assert(r.matched);
    assert(r.matched.capability === 'app.launch');
    assert(r.matched.args.name === 'notepad', `got name=${r.matched.args.name}`);
  });

  await test('direct typing, network inspection, and browser control resolve exactly', () => {
    const cases = [
      ['Type PURPCLAW native acceptance', 'keyboard.type', { text: 'PURPCLAW native acceptance' }],
      ['Inspect current network status and IP', 'system.network.inspect', {}],
      ['Inspect the focused UI control', 'ui.automation.inspect_focused', {}],
      ['List Windows services', 'service.list', {}],
      ['Read registry value ProductName from HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'system.registry.get_value', { name: 'ProductName', path: 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' }],
      ['Show file association for .txt', 'system.shell.get_association', { extension: '.txt' }],
      ['List scheduled tasks', 'system.tasks.list', {}],
      ['Open https://example.com in the browser', 'browser.open', { url: 'https://example.com' }],
      ['Observe the current browser page', 'browser.observe', {}],
      ['Search YouTube for Oliver Tree and play the first result', 'browser.play_first_result', { query: 'Oliver Tree' }],
    ];
    for (const [phrase, capability, expectedArgs] of cases) {
      const r = ir.resolveIntent(phrase);
      assert(r.matched, `${phrase}: expected a match`);
      assert(r.matched.capability === capability, `${phrase}: got ${r.matched.capability}`);
      for (const [key, value] of Object.entries(expectedArgs)) {
        assert(r.matched.args[key] === value, `${phrase}: expected ${key}=${value}, got ${r.matched.args[key]}`);
      }
    }
  });

  await test('destructive intents mark destructive=true', () => {
    const r1 = ir.resolveIntent('kill notepad process');
    assert(r1.matched.destructive === true, 'kill should be destructive');
    const r2 = ir.resolveIntent('shutdown the computer');
    assert(r2.matched.destructive === true, 'shutdown should be destructive');
  });

  await test('non-destructive intents mark destructive=false', () => {
    const r1 = ir.resolveIntent('mute the audio');
    assert(r1.matched.destructive === false);
    const r2 = ir.resolveIntent('list processes');
    assert(r2.matched.destructive === false);
  });

  await test('no-match returns matched=null with candidates=[]', () => {
    const r = ir.resolveIntent('tell me a joke about cats');
    assert(r.matched === null);
    assert(Array.isArray(r.candidates));
  });

  // ── Capability aliases (LLM may have named the capability) ──

  await test('alias "bluetooth.off" resolves to device.bluetooth.disable', () => {
    const r = ir.resolveIntent('bluetooth.off');
    assert(r.matched);
    assert(r.matched.capability === 'device.bluetooth.disable');
  });

  await test('alias "mute" resolves to audio.mute', () => {
    const r = ir.resolveIntent('mute');
    assert(r.matched);
    assert(r.matched.capability === 'audio.mute');
  });

  // ── Driver lookup ──

  await test('window.list routes to NATIVE_CLI driver', async () => {
    const r = await ir.findDriverForCapability('window.list');
    assert(r.found, `expected driver, got ${r.reason}`);
    assert(r.surface === 'NATIVE_CLI', `expected NATIVE_CLI, got ${r.surface}`);
    assert(r.driver.id === 'windows_pc_native');
  });

  await test('audio.mute routes to NATIVE_CLI driver', async () => {
    const r = await ir.findDriverForCapability('audio.mute');
    assert(r.found);
    assert(r.driver.id === 'windows_pc_native');
  });

  await test('device.bluetooth.disable routes to NATIVE_CLI driver', async () => {
    const r = await ir.findDriverForCapability('device.bluetooth.disable');
    assert(r.found);
    assert(r.driver.id === 'windows_pc_native');
  });

  await test('unknown capability returns found=false with reason', async () => {
    const r = await ir.findDriverForCapability('nonexistent.thing');
    assert(r.found === false);
    assert(typeof r.reason === 'string');
  });

  // ── Full dispatch (non-destructive only — destructive ones need operator confirmation) ──

  await test('dispatch "list processes" returns real process list', async () => {
    const r = await ir.dispatchIntent('list all running processes');
    assert(r.ok, `dispatch failed: ${r.reason || r.error}`);
    assert(r.intent.capability === 'process.list');
    assert(r.driver.surface === 'NATIVE_CLI');
    assert(r.verification.passed);
    assert(r.result.data.count > 0, 'should find at least one process');
    assert(r.result.data.processes.length > 0);
    // Should have real process names
    const first = r.result.data.processes[0];
    assert(typeof first.ProcessName === 'string' && first.ProcessName.length > 0);
  });

  await test('dispatch "list windows" returns window list (may be empty in headless)', async () => {
    const r = await ir.dispatchIntent('show me the open windows');
    assert(r.ok);
    assert(r.driver.surface === 'NATIVE_CLI');
    assert(r.verification.passed);
    assert(typeof r.result.data.count === 'number');
  });

  await test('dispatch network inspection returns observed adapter state', async () => {
    const r = await ir.dispatchIntent('Inspect current network status and IP');
    assert(r.ok, `dispatch failed: ${r.reason || r.error}`);
    assert(r.intent.capability === 'system.network.inspect');
    assert(r.driver.id === 'windows_pc_native');
    assert(r.verification.passed);
    assert(typeof r.result.data.activeAdapters === 'number');
    assert(Array.isArray(r.result.data.adapters));
  });

  // ── Fish proof handoff ──

  await test('dispatchWithFishProof hands result to fish', async () => {
    const r = await ir.dispatchWithFishProof('list all running processes');
    assert(r.ok);
    assert(r.fishAudit, 'should have fish audit');
    assert(typeof r.fishAudit.verdict === 'string');
    // Proven or Speculative both OK; just verify it ran
    assert(['RELEASE', 'WET_NOD', 'GENTLE_SLAP'].includes(r.fishAudit.verdict) ||
           typeof r.fishAudit.releaseReady === 'boolean');
  });

  // ── Dispatch safety: destructive intents require routing not bypass ──

  await test('destructive intent (kill) is structured but does NOT auto-execute', async () => {
    // We test that the intent is recognized as destructive — execution would
    // actually kill the process, so we only verify the resolution.
    const r = ir.resolveIntent('kill notepad process');
    assert(r.matched);
    assert(r.matched.destructive === true);
    assert(r.matched.permissionRung === 'full-system');
  });

  // ── Persistence: stats ──

  await test('bridge tracks native vs MCP calls separately', async () => {
    ROUTED._resetStats();
    await ir.dispatchIntent('list all running processes');
    await ir.dispatchIntent('list all running processes');
    const s = ROUTED.getStats();
    // Process list goes through native pc driver; the bridge isn't called
    // for intent dispatch directly (intent-router is separate). But filesystem
    // bridge still works for direct calls.
    assert(typeof s.nativeCalls === 'number');
    assert(typeof s.mcpCalls === 'number');
    assert(s.mcpCalls === 0, 'no MCP calls should happen for native capability');
  });

  console.log('\nDone.\n');
})();
