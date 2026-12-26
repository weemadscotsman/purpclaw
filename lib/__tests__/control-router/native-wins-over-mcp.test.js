'use strict';

/**
 * lib/__tests__/control-router/native-wins-over-mcp.test.js
 *
 * Acceptance test for the Control Router: when both native and MCP drivers
 * claim a capability, the native driver wins. This is the architectural rule
 * from PURPCLAW_LIVE_REPO_INTEGRATION_AUDIT.md and Ted's design note:
 *   "MCP is not the default transport."
 *   "MCP receives zero calls when native handles the capability."
 */

const path = require('path');
const fs   = require('fs');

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

const TEST_FILE = path.resolve(__dirname, '_router_native_wins.txt');

console.log('\nnative-wins-over-mcp.test.js\n');

(async () => {

  await test('bridge exports tryRoutedDispatch', () => {
    assert(typeof ROUTED.tryRoutedDispatch === 'function');
  });

  await test('read maps to filesystem.read capability', () => {
    const cap = ROUTED.toolNameToCapability('read');
    assert(cap === 'filesystem.read', `expected filesystem.read, got ${cap}`);
  });

  await test('filesystem.read uses NATIVE_CLI driver (not MCP)', async () => {
    ROUTED._resetStats();
    const r = await ROUTED.tryRoutedDispatch('read', { path: __filename, limit: 5 });
    assert(r !== null, 'router should claim this capability');
    assert(r.ok === true, `expected ok:true, got ${JSON.stringify(r)}`);
    assert(r.surface === 'NATIVE_CLI', `expected NATIVE_CLI, got ${r.surface}`);
    assert(r.driverId === 'filesystem_native', `expected filesystem_native, got ${r.driverId}`);
    const stats = ROUTED.getStats();
    assert(stats.nativeCalls >= 1, `expected nativeCalls >= 1, got ${stats.nativeCalls}`);
    assert(stats.mcpCalls === 0, `expected mcpCalls = 0, got ${stats.mcpCalls}`);
  });

  await test('filesystem.write also routes to NATIVE_CLI (mutating OK)', async () => {
    ROUTED._resetStats();
    try { fs.unlinkSync(TEST_FILE); } catch {}
    const r = await ROUTED.tryRoutedDispatch('write', { path: TEST_FILE, content: 'router test' }, { access: 'agent-actions' });
    assert(r !== null, 'router should claim write');
    assert(r.surface === 'NATIVE_CLI', `expected NATIVE_CLI, got ${r.surface}`);
    assert(fs.existsSync(TEST_FILE), 'file should exist after write');
    try { fs.unlinkSync(TEST_FILE); } catch {}
  });

  await test('unknown tool name returns null (falls through to legacy TOOLS.invoke)', async () => {
    const r = await ROUTED.tryRoutedDispatch('some_never_seen_tool_xyz', {});
    assert(r === null, `expected null for unclaimed capability, got ${JSON.stringify(r)}`);
  });

  await test('mcp__ prefixed tools map to mcp.* capability (still falls through to MCP)', () => {
    const cap = ROUTED.toolNameToCapability('mcp__omnicode__search_symbols');
    assert(cap === 'mcp.omnicode.search_symbols', `got ${cap}`);
  });

  await test('event bus integration does not throw when eventbus is down', async () => {
    // Disable eventbus for this test
    const prev = process.env.PURPCLAW_EVENTBUS;
    process.env.PURPCLAW_EVENTBUS = 'off';
    try {
      const r = await ROUTED.tryRoutedDispatch('read', { path: __filename, limit: 3 });
      assert(r && r.ok, 'should still succeed without eventbus');
    } finally {
      process.env.PURPCLAW_EVENTBUS = prev || '';
    }
  });

  console.log('\nDone.\n');
})();
