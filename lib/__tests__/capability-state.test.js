'use strict';
/**
 * lib/__tests__/capability-state.test.js — capability-state v2 resolver TVG.
 *
 * Permanent regression for the FULL SYSTEM advertised≠callable bug (2026-08-27):
 * a lease-less turn rendered "filesystem.write NOT CALLABLE — NOT_INSTALLED
 * (no registered slash command)" while the real registry held 203 tools
 * including `write`. The model refused to fabricate work (correct) for the
 * wrong reason (broken truth). This battery pins Eddie's four-state law:
 *
 *   CALLABLE / ACCESS_DENIED / APPROVAL_REQUIRED / UNAVAILABLE
 *   installed = registry truth (existence), never per-turn exposure.
 *   Slash commands are interfaces, never capability existence.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const CS = require('../capability-state');

test.after(() => { CS._setRegistryProbeForTest(null); });

const REG = ['read', 'write', 'edit', 'shell', 'grep', 'find', 'code-search', 'web-fetch', 'curl', 'git', 'local_image_generate'];
const ADV = REG.map(n => ({ type: 'function', function: { name: n } }));

// ── The screenshot bug, pinned ──────────────────────────────────────────
test('REGRESSION 1: installed `write` + NO lease is ACCESS_DENIED, never NOT_INSTALLED', () => {
  CS._setRegistryProbeForTest(REG);
  const st = CS.buildCapabilityState({ tools: [], hasExecutionLease: false, route: 'WORK' });
  const fw = st.find(c => c.capabilityId === 'filesystem.write');
  assert.equal(fw.installed, true, 'write exists in registry → installed must be true');
  assert.equal(fw.state, 'ACCESS_DENIED');
  assert.equal(fw.reasonUnavailable, 'NO_EXECUTION_LEASE');
  assert.notEqual(fw.state, 'UNAVAILABLE');
});

test('REGRESSION 2: CHAT route names CHAT_ROUTE_NO_EXECUTION_LEASE', () => {
  CS._setRegistryProbeForTest(REG);
  const st = CS.buildCapabilityState({ tools: [], hasExecutionLease: false, route: 'CHAT' });
  const fr = st.find(c => c.capabilityId === 'filesystem.read');
  assert.equal(fr.state, 'ACCESS_DENIED');
  assert.equal(fr.reasonUnavailable, 'CHAT_ROUTE_NO_EXECUTION_LEASE');
});

test('REGRESSION 3: rendered block never claims NOT_INSTALLED for installed caps and never mentions slash-command absence', () => {
  CS._setRegistryProbeForTest(REG);
  const block = CS.renderCapabilityBlock(
    CS.buildCapabilityState({ tools: [], hasExecutionLease: false, route: 'WORK' })
  );
  assert.ok(!block.includes('no registered slash command'), 'slash-command coupling must be gone from capability lines');
  const fwLine = block.split('\n').find(l => l.startsWith('- filesystem.write'));
  assert.ok(fwLine.includes('ACCESS_DENIED'), fwLine);
  assert.ok(fwLine.includes('installed: write'), 'line must carry installed truth');
  assert.ok(!fwLine.includes('NOT_INSTALLED'));
});

// ── Four-state law ──────────────────────────────────────────────────────
test('STATE 4: registry + lease + advertised → CALLABLE', () => {
  CS._setRegistryProbeForTest(REG);
  const st = CS.buildCapabilityState({ tools: ADV, hasExecutionLease: true, route: 'WORK' });
  for (const id of ['filesystem.write', 'filesystem.read', 'shell.execute']) {
    const c = st.find(x => x.capabilityId === id);
    assert.equal(c.state, 'CALLABLE', id);
    assert.equal(c.callableThisTurn, true);
    assert.equal(c.reasonUnavailable, null);
    assert.equal(c.advertisedThisTurn, true);
  }
});

test('STATE 5: capability absent from registry → UNAVAILABLE / NOT_INSTALLED', () => {
  CS._setRegistryProbeForTest(['read', 'shell']);   // no write, no git, no browser
  const st = CS.buildCapabilityState({ tools: ADV, hasExecutionLease: true, route: 'WORK' });
  const fw = st.find(c => c.capabilityId === 'filesystem.write');
  assert.equal(fw.state, 'UNAVAILABLE');
  assert.equal(fw.reasonUnavailable, 'NOT_INSTALLED');
  assert.equal(fw.installed, false);
});

test('STATE 6: lease with PENDING_APPROVAL action → APPROVAL_REQUIRED', () => {
  CS._setRegistryProbeForTest(REG);
  const st = CS.buildCapabilityState({ tools: ADV, hasExecutionLease: true, route: 'WORK', leaseAction: 'PENDING_APPROVAL' });
  const fw = st.find(c => c.capabilityId === 'filesystem.write');
  assert.equal(fw.state, 'APPROVAL_REQUIRED');
  assert.equal(fw.reasonUnavailable, 'OPERATOR_APPROVAL_PENDING');
});

test('STATE 7: lease + installed but binding-narrowed (not advertised) → ACCESS_DENIED / NOT_ADVERTISED_THIS_TURN', () => {
  CS._setRegistryProbeForTest(REG);
  const st = CS.buildCapabilityState({ tools: [], hasExecutionLease: true, route: 'WORK' });
  const fw = st.find(c => c.capabilityId === 'filesystem.write');
  assert.equal(fw.state, 'ACCESS_DENIED');
  assert.equal(fw.reasonUnavailable, 'NOT_ADVERTISED_THIS_TURN');
  assert.equal(fw.installed, true, 'existence truth survives narrowing');
});

test('LAW 8: exactly one resolver state per capability; vocabulary closed', () => {
  CS._setRegistryProbeForTest(REG);
  const st = CS.buildCapabilityState({ tools: ADV, hasExecutionLease: false, route: 'CHAT' });
  assert.equal(st.length, CS.CATALOG_LENGTH);
  for (const c of st) {
    assert.ok(CS.RESOLVER_STATES.includes(c.state), `${c.capabilityId} state ${c.state} not in vocabulary`);
    assert.equal(c.callableThisTurn, c.state === 'CALLABLE', 'back-compat field must mirror state');
  }
});

// ── Real-registry integration (Eddie live case) ─────────────────────────
test('INTEGRATION 9: real lib/tools registry — filesystem.write installed even with zero advertised tools', () => {
  CS._setRegistryProbeForTest(null);   // consult the real registry
  const st = CS.buildCapabilityState({ tools: [], hasExecutionLease: false, route: 'WORK' });
  const fw = st.find(c => c.capabilityId === 'filesystem.write');
  assert.equal(fw.installed, true, 'real registry contains `write` — installed must be true');
  assert.equal(fw.state, 'ACCESS_DENIED');
});

test('INTEGRATION 10: real registry + lease + getAgentTools-style advertising → filesystem.write CALLABLE', () => {
  CS._setRegistryProbeForTest(null);
  const TOOLS = require('../tools');
  const adv = TOOLS.list().map(t => ({ type: 'function', function: { name: t.name } }));
  const st = CS.buildCapabilityState({ tools: adv, hasExecutionLease: true, route: 'WORK' });
  for (const id of ['filesystem.write', 'filesystem.read', 'shell.execute', 'filesystem.search']) {
    assert.equal(st.find(c => c.capabilityId === id).state, 'CALLABLE', id);
  }
});

// ── Renderer truth laws ─────────────────────────────────────────────────
test('RENDER 11: CALLABLE line carries installed truth; UNAVAILABLE line says not installed', () => {
  CS._setRegistryProbeForTest(REG);
  const block = CS.renderCapabilityBlock(
    CS.buildCapabilityState({ tools: ADV, hasExecutionLease: true, route: 'WORK' })
  );
  const fwLine = block.split('\n').find(l => l.startsWith('- filesystem.write'));
  assert.ok(fwLine.includes('CALLABLE') && fwLine.includes('installed: write'), fwLine);

  CS._setRegistryProbeForTest(['read']);
  const block2 = CS.renderCapabilityBlock(
    CS.buildCapabilityState({ tools: ADV, hasExecutionLease: true, route: 'WORK' })
  );
  const fwLine2 = block2.split('\n').find(l => l.startsWith('- filesystem.write'));
  assert.ok(fwLine2.includes('UNAVAILABLE') && fwLine2.includes('not installed'), fwLine2);
});

test('RENDER 12: lease-less ACCESS_DENIED lines teach the operator gesture, not doom', () => {
  CS._setRegistryProbeForTest(REG);
  const block = CS.renderCapabilityBlock(
    CS.buildCapabilityState({ tools: [], hasExecutionLease: false, route: 'CHAT' })
  );
  assert.ok(block.includes('WORK/execute gesture'), 'must explain how authority is obtained');
  assert.ok(block.includes('Never claim a capability is missing when it is listed installed'));
});
