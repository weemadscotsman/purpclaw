'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const TOOLS = require('../tools');
const PERMISSIONS = require('../permission-manager');
const ask = require('../commands/ask');
const omniCodeRegistry = require(path.join(__dirname, '../../purp mobile/assets/purpclaw-omnicode-0.3.0-purp.1/omnicode-mcp/dist/tool_registry.js'));

test('exact operator-invoked MCP read-only descriptor bypasses ask; unsafe or unknown descriptors do not', () => {
  const healthName = 'mcp__omnicode__health_check';
  const destructiveName = 'mcp__omnicode__reset_index';
  const unknownName = 'mcp__omnicode__write_repair_handoff';
  const healthTool = omniCodeRegistry.TOOL_DEFINITIONS.find(tool => tool.name === 'health_check');
  const handoffTool = omniCodeRegistry.TOOL_DEFINITIONS.find(tool => tool.name === 'write_repair_handoff');
  const healthWireDescriptor = omniCodeRegistry.toMcpTool(healthTool);
  const handoffWireDescriptor = omniCodeRegistry.toMcpTool(handoffTool);
  assert.deepEqual(healthWireDescriptor.annotations, { readOnlyHint: true, destructiveHint: false });
  assert.equal(handoffWireDescriptor.annotations, undefined, 'read-only permission labels alone do not imply MCP readOnlyHint');
  const descriptors = [
    { ...healthWireDescriptor, name: healthName, mcp: { server: 'omnicode', tool: 'health_check' } },
    { name: destructiveName, mcp: { server: 'omnicode', tool: 'reset_index' }, annotations: { readOnlyHint: true, destructiveHint: true } },
    { ...handoffWireDescriptor, name: unknownName, mcp: { server: 'omnicode', tool: 'write_repair_handoff' } },
  ];
  TOOLS.__registerMcpTools(descriptors, () => ({ ok: true }));
  try {
    const health = TOOLS.getDescriptor(healthName);
    assert.deepEqual(health.annotations, { readOnlyHint: true, destructiveHint: false });
    assert.deepEqual(TOOLS.list().find(tool => tool.name === healthName).mcp, health.mcp);
    const metadata = (descriptor, operatorInitiated = true) => ({
      mcp: descriptor.mcp,
      annotations: descriptor.annotations,
      operatorInitiated,
    });

    assert.equal(PERMISSIONS.evaluate('standard', healthName, metadata(health)).action, 'allow');
    assert.equal(PERMISSIONS.evaluate('standard', healthName, metadata(health, false)).action, 'ask');
    assert.equal(PERMISSIONS.evaluate('standard', destructiveName, metadata(descriptors[1])).action, 'ask');
    assert.equal(PERMISSIONS.evaluate('standard', unknownName, metadata(descriptors[2])).action, 'ask');
    assert.equal(PERMISSIONS.evaluate('standard', healthName, { ...metadata(health), mcp: { server: 'other', tool: 'health_check' } }).action, 'ask');
  } finally {
    TOOLS.__registerMcpTools([], null);
  }
});

test('CLI OmniCode banner reflects loaded connection state', () => {
  assert.equal(ask._formatOmniCodeStatus([{ name: 'omnicode', toolCount: 7 }]), 'connected (7 tools)');
  assert.equal(ask._formatOmniCodeStatus([{ name: 'filesystem', toolCount: 3 }]), 'not connected (1 other MCP server loaded)');
  assert.match(ask._formatOmniCodeStatus([]), /^not connected/);
});
