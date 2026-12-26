'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAll } = require('../tools-pc');

function registeredTools() {
  const tools = new Map();
  registerAll({ register(tool) { tools.set(tool.name, tool); } });
  return tools;
}

test('resolution uses the native display observer and returns structured state', async () => {
  const tool = registeredTools().get('resolution');
  assert.ok(tool, 'resolution tool must be registered');
  assert.doesNotMatch(tool.execute.toString(), /wmic/i);

  if (process.platform !== 'win32') return;
  const result = await tool.execute({});
  assert.equal(result.ok, true, result.error);
  const state = JSON.parse(result.content);
  assert.equal(state.source, 'windows_pc_native');
  assert.ok(Number(state.count) >= 1);
  assert.ok(Number(state.primary.width) > 0);
  assert.ok(Number(state.primary.height) > 0);
  assert.ok(Array.isArray(state.screens));
});

test('volume reads the native Core Audio state instead of a placeholder', async () => {
  const tool = registeredTools().get('volume');
  assert.ok(tool, 'volume tool must be registered');

  if (process.platform !== 'win32') return;
  const result = await tool.execute({});
  assert.equal(result.ok, true, result.error);
  assert.doesNotMatch(result.content, /use OS/i);
  const state = JSON.parse(result.content);
  assert.equal(state.source, 'windows_pc_native');
  assert.ok(Number.isFinite(Number(state.level)));
  assert.ok(Number(state.level) >= 0 && Number(state.level) <= 100);
  assert.equal(typeof state.muted, 'boolean');
});

test('volume changes use native execution and behavioural verification', async () => {
  if (process.platform !== 'win32') return;
  const tool = registeredTools().get('volume');
  const driver = require('../control/drivers/windows-pc');
  const originalExecute = driver.execute;
  const originalVerify = driver.verify;
  let operation;

  try {
    driver.execute = async requested => {
      operation = requested;
      return { status: 'SUCCESS', data: { level: requested.args.level } };
    };
    driver.verify = async () => ({ passed: true, observed: { level: 37, muted: false } });

    const result = await tool.execute({ level: 37 });
    assert.equal(result.ok, true);
    assert.equal(operation.capability, 'audio.set_volume');
    assert.equal(operation.args.level, 37);
    assert.deepEqual(JSON.parse(result.content), {
      requested: 37,
      observed: { level: 37, muted: false },
      verified: true,
      source: 'windows_pc_native',
    });
  } finally {
    driver.execute = originalExecute;
    driver.verify = originalVerify;
  }
});
