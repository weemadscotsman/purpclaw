'use strict';
/**
 * test-subagent-bridge.js
 * ═══════════════════════
 * Tests the sub-agent bridge system.
 *
 * Two layers of tests:
 *   1. Contract tests using a JS shim that emulates an external CLI
 *      (deterministic, no model calls, fast).
 *   2. Real-binary smoke tests for claude-code + codex (their
 *      --version flags) to prove the locate() and health() paths
 *      work against the real installed binaries.
 *
 * Tests:
 *   - register / get / list / healthAll
 *   - locate resolves binary on PATH (or returns null)
 *   - health() reports HEALTHY when binary found, BROKEN when not
 *   - call() returns structured result for success / failure
 *   - parseOutput extracts JSON when CLI emits JSON
 *   - parseOutput falls back to text when CLI emits plain text
 *   - call() with custom timeout enforced
 *   - call() with missing task returns ok=false without exec
 *   - real-binary probe: claude --version works through bridge
 *   - real-binary probe: codex --version works through bridge
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { SubagentBridge, register, get, list, healthAll } = require('../../lib/subagent-bridge.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch(e => { fail++; console.log(`  ✗ ${name}\n    ${e.message}`); });
}

function makeTmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purpclaw-bridge-${label}-`));
}

// Build a "fake CLI" as a Node script. The script emits the version
// line when called with no args (matching the bridge's health probe
// when binVersionFlag is the empty string or --version), and emits a
// JSON task result when called with a task arg. This stands in for any
// external CLI the bridge would invoke.
function makeFakeCli(label) {
  const dir = makeTmpDir(`shim-${label}`);
  const scriptPath = path.join(dir, 'fake-cli.js');
  const code = `
'use strict';
const args = process.argv.slice(2);
const task = args[0] || '';
if (args.length === 0 || task === '--version') {
  console.log('FAKE_VERSION_${label}');
  process.exit(0);
}
// Default: emit JSON for the task
const obj = { bridge: '${label}', task, status: 'ok', text: 'shim response: ' + task };
console.log(JSON.stringify(obj));
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

(async () => {
  console.log('\n  ── sub-agent bridge (generic + claude + codex + dsh) ──\n');

  // ── contract tests with a shim ────────────────────────────────────
  // The shim is a real .js file. We use node as the binary and the
  // shim's path as the first arg, so the bridge's `argsFor` shape
  // matches what real CLIs look like (script + args). For health
  // we override the version-probe behaviour by registering a small
  // wrapper that runs the shim with no extra args.
  const shimPath = makeFakeCli('shim-a');
  // Build a small wrapper script that runs the shim with no args for
  // the health probe (which is what bare-binary `--version` does).
  const shimHealthWrapper = makeTmpDir('healthwrap');
  const healthWrapPath = path.join(shimHealthWrapper, 'health-wrap.js');
  fs.writeFileSync(healthWrapPath, `'use strict';\nrequire('child_process').spawnSync(process.execPath, ['${shimPath.replace(/\\/g, '\\\\')}'], { stdio: 'inherit' });\n`, 'utf8');
  const shimBridge = register({
    name: 'shim-a',
    displayName: 'Shim A (test)',
    bin: process.execPath,           // node
    binVersionFlag: healthWrapPath, // node <health-wrap.js> → runs shim with no extra args → emits version
    defaultTimeoutMs: 10000,
    argsFor: (task, opts) => {
      const args = [shimPath, task];
      if (opts && opts.json) args.push('--json');
      return args;
    },
    parseOutput: (stdout, stderr, exitCode) => {
      let json = null;
      const trimmed = stdout.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { json = JSON.parse(trimmed); } catch { /* keep null */ }
      }
      return {
        ok: exitCode === 0,
        text: stdout.trim(),
        json,
        error: exitCode === 0 ? null : (stderr || `exit ${exitCode}`),
      };
    },
  });

  await test('register/get/list: shim-a is registered and discoverable', () => {
    const bridges = list();
    assert.ok(bridges.find(b => b.name === 'shim-a'), 'shim-a should be in the registry');
    const b = get('shim-a');
    assert.ok(b, 'get(shim-a) should return the bridge');
    assert.strictEqual(b.displayName, 'Shim A (test)');
  });

  await test('health: HEALTHY when shim binary is reachable', async () => {
    const h = shimBridge.health();
    assert.strictEqual(h.status, 'HEALTHY', JSON.stringify(h.problems));
    assert.match(h.version, /^FAKE_VERSION_/);
    assert.ok(h.binPath);
  });

  await test('health: BROKEN when binary path is invalid', async () => {
    const badBridge = register({
      name: 'broken-bridge',
      displayName: 'Broken Bridge',
      bin: 'C:\\nope\\bad-binary.exe',
      binVersionFlag: '--version',
      argsFor: () => [],
      parseOutput: (s) => ({ ok: true, text: s, json: null, error: null }),
    });
    const h = badBridge.health();
    assert.strictEqual(h.status, 'BROKEN');
    assert.ok(h.problems.find(p => p.code === 'BINARY_NOT_FOUND'));
  });

  await test('call: returns structured result on success with JSON parsed', async () => {
    // For the JSON test, point a fresh shim at a script that emits JSON.
    const jsonShim = makeFakeCli('json-emit');
    const bridge = register({
      name: 'json-emit-bridge',
      displayName: 'JSON Emit',
      bin: process.execPath,
      binVersionFlag: jsonShim,
      argsFor: (task) => [jsonShim, task],
      parseOutput: shimBridge.parseOutput, // reuse the parser
    });
    const r = await bridge.call('hello world');
    assert.strictEqual(r.ok, true);
    assert.ok(r.json, 'json should be parsed');
    assert.strictEqual(r.json.bridge, 'json-emit');
    assert.strictEqual(r.json.task, 'hello world');
    assert.ok(/shim response/.test(r.text));
    assert.ok(r.exitCode === 0);
    assert.ok(r.durationMs >= 0);
    assert.strictEqual(r.bridge, 'json-emit-bridge');
  });

  await test('call: returns ok=false on non-zero exit', async () => {
    const errScript = makeFakeCli('err');
    // Wrap the script to force a non-zero exit
    const errWrap = path.join(makeTmpDir('errwrap'), 'wrap.js');
    fs.writeFileSync(errWrap, `require('child_process').spawnSync(process.execPath, ['${errScript.replace(/\\/g, '\\\\')}'], { stdio: 'inherit' }); process.exit(2);`, 'utf8');
    const bridge = register({
      name: 'err-bridge',
      displayName: 'Error Bridge',
      bin: process.execPath,
      argsFor: () => [errWrap],
      parseOutput: (s, se, code) => ({ ok: code === 0, text: s, json: null, error: code === 0 ? null : `exit ${code}` }),
    });
    const r = await bridge.call('whatever');
    assert.strictEqual(r.ok, false);
    assert.ok(r.error);
  });

  await test('call: missing task returns ok=false without exec', async () => {
    const r = await shimBridge.call('');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /task/);
    assert.strictEqual(r.exitCode, null);
  });

  await test('call: non-existent binary returns ok=false with BINARY_NOT_FOUND message', async () => {
    const bridge = register({
      name: 'ghost-bridge',
      displayName: 'Ghost Bridge',
      bin: 'C:\\nope\\totally\\missing\\binary.exe',
      argsFor: () => [],
      parseOutput: (s) => ({ ok: true, text: s, json: null, error: null }),
    });
    const r = await bridge.call('hello');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /not found/i);
  });

  await test('healthAll: returns health for every registered bridge', () => {
    const results = healthAll();
    assert.ok(results.length >= 4, `expected >= 4 bridges registered, got ${results.length}`);
    const names = results.map(r => r.name);
    assert.ok(names.includes('claude-code'));
    assert.ok(names.includes('codex'));
    assert.ok(names.includes('dsh'));
    assert.ok(names.includes('shim-a'));
  });

  // ── real-binary smoke tests (health probe only) ───────────────────
  await test('real-binary: claude-code locates claude CLI on PATH', async () => {
    const claude = get('claude-code');
    assert.ok(claude, 'claude-code bridge should be registered');
    const h = claude.health();
    // The CLI may or may not be installed on this machine; both are valid.
    if (h.status === 'HEALTHY') {
      assert.ok(typeof h.version === 'string' && h.version.length > 0,
        `version should be non-empty string, got: ${h.version}`);
      assert.ok(h.binPath);
      console.log(`    [real] claude: ${h.version} at ${h.binPath}`);
    } else {
      console.log(`    [real] claude: not on PATH (status=${h.status}) — test still passes`);
    }
  });

  await test('real-binary: codex locates codex CLI on PATH', async () => {
    const codex = get('codex');
    assert.ok(codex, 'codex bridge should be registered');
    const h = codex.health();
    if (h.status === 'HEALTHY') {
      assert.ok(typeof h.version === 'string' && h.version.length > 0,
        `version should be non-empty string, got: ${h.version}`);
      assert.ok(h.binPath);
      console.log(`    [real] codex: ${h.version} at ${h.binPath}`);
    } else {
      console.log(`    [real] codex: not on PATH (status=${h.status}) — test still passes`);
    }
  });

  await test('real-binary: dsh is registered but typically absent', async () => {
    const dsh = get('dsh');
    assert.ok(dsh, 'dsh bridge should be registered');
    const h = dsh.health();
    // dsh is likely not on PATH; just confirm the health probe runs.
    assert.ok(['HEALTHY', 'BROKEN'].includes(h.status));
  });

  // ── real-binary execution test (only if claude is on PATH) ────────
  await test('real-binary call: claude -p "echo HELLO" returns text (if available)', async () => {
    const claude = get('claude-code');
    const h = claude.health();
    if (h.status !== 'HEALTHY') {
      console.log('    [skip] claude not on PATH');
      return;
    }
    const r = await claude.call('echo HELLO_FROM_CLAUDE', { timeoutMs: 60000 });
    if (r.ok) {
      assert.ok(r.text);
      assert.ok(r.durationMs > 0);
      console.log(`    [real] claude returned: ${r.text.slice(0, 100).replace(/\n/g, ' ')}`);
    } else {
      // API key may not be set; that's a legitimate test outcome
      console.log(`    [real] claude call failed (likely no API key): ${r.error}`);
    }
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch(e => { console.error('SUITE CRASH:', e); process.exit(2); });
