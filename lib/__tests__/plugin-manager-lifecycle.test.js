'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager, validateManifest } = require('../plugin-manager');
const tools = require('../tools');
const providers = require('../provider-registry');

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

test('manifest permission vocabulary fails closed', () => {
  const invalid = validateManifest({ id: 'bad', type: 'plugin', permissions: ['make.me.root'] }, 'bad');
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join(' '), /unknown permission: make\.me\.root/);
  const valid = validateManifest({ id: 'good', type: 'plugin', permissions: ['filesystem.read', 'network'] }, 'good');
  assert.equal(valid.ok, true);
  const envState = require('../plugin-permissions').state({
    id: 'env-plugin', isolate: true, requiresEnv: ['API_TOKEN'], permissions: [],
  }, ['runtime.worker']);
  assert.deepEqual(envState.requested, ['runtime.worker', 'environment.read', 'secrets.read']);
  assert.deepEqual(envState.missing, ['environment.read', 'secrets.read']);
});

test('canonical plugin id controls immediate activation and complete deactivation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-plugin-'));
  const userDir = path.join(root, 'plugins');
  const pluginDir = path.join(userDir, 'folder-slug');
  const configFile = path.join(root, 'plugins.json');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({
    id: 'test.canonical-id',
    name: 'Pretty Plugin',
    version: '1.0.0',
    main: 'index.js',
    permissions: ['network'],
  }));
  fs.writeFileSync(path.join(pluginDir, 'index.js'), `
    exports.register = (ctx) => {
      ctx.registerTool({ name: 'test_plugin_tool', description: 'test', inputSchema: {}, execute: async () => ({ ok: true }) });
      ctx.registerHook('test:event', async () => ({ ok: true }));
      ctx.registerCommand('test-command', async () => ({ ok: true }));
      ctx.registerCliCommand('test-cli', async () => ({ ok: true }));
      ctx.registerSkill({ name: 'test-skill', description: 'test' });
      ctx.registerProvider('test-plugin-provider', { baseUrl: 'http://127.0.0.1', defaultModel: 'test', local: true });
    };
  `);

  const manager = new PluginManager({ userDir, configFile });
  try {
    const installed = manager.load();
    assert.equal(installed.length, 1);
    assert.equal(installed[0].id, 'test.canonical-id');
    assert.equal(installed[0].name, 'Pretty Plugin');
    assert.equal(installed[0].status, 'DISABLED');
    assert.deepEqual(installed[0].requestedPermissions, ['runtime.inline', 'network']);
    assert.deepEqual(installed[0].missingPermissions, ['runtime.inline', 'network']);

    const blocked = manager.enable('test.canonical-id');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'PLUGIN_PERMISSION_REQUIRED');
    assert.equal(tools.has('test_plugin_tool'), false);

    assert.equal(manager.grant('test.canonical-id', ['secrets.read']).ok, false);
    const grant = manager.grant('test.canonical-id', 'all');
    assert.equal(grant.ok, true);
    assert.deepEqual(grant.permission.granted, ['runtime.inline', 'network']);

    const enabled = manager.enable('test.canonical-id');
    assert.equal(enabled.ok, true);
    assert.equal(enabled.status, 'ENABLED');
    assert.equal(tools.has('test_plugin_tool'), true);
    assert.equal(manager.handlers('test:event').length, 1);
    assert.equal(manager.commandCatalog().length, 1);
    assert.equal(manager.pluginRegistry().length, 2); // canonical + conflict-free short alias
    assert.equal(providers.getProvider('test-plugin-provider').source, 'plugin');
    assert.deepEqual(manager.config(), {
      enabled: ['test.canonical-id'], disabled: [], grants: { 'test.canonical-id': ['runtime.inline', 'network'] },
    });

    const revoked = manager.revoke('test.canonical-id', ['runtime.inline']);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.status, 'NOT_CONFIGURED');
    assert.equal(tools.has('test_plugin_tool'), false);
    assert.deepEqual(manager.list()[0].missingPermissions, ['runtime.inline']);

    const regranted = manager.grant('test.canonical-id', ['runtime.inline']);
    assert.equal(regranted.ok, true);
    assert.equal(regranted.status, 'ENABLED');
    assert.equal(tools.has('test_plugin_tool'), true);

    const disabled = manager.disable('Pretty Plugin');
    assert.equal(disabled.ok, true);
    assert.equal(disabled.id, 'test.canonical-id');
    assert.equal(disabled.status, 'DISABLED');
    assert.equal(tools.has('test_plugin_tool'), false);
    assert.equal(manager.handlers('test:event').length, 0);
    assert.equal(manager.commandCatalog().length, 0);
    assert.equal(manager.pluginRegistry().length, 0);
    assert.equal(providers.getProvider('test-plugin-provider'), null);
    assert.deepEqual(manager.config(), {
      enabled: [], disabled: ['test.canonical-id'], grants: { 'test.canonical-id': ['network', 'runtime.inline'] },
    });

    assert.equal(manager.enable('missing-plugin').ok, false);

    const reenabled = manager.enable('folder-slug');
    assert.equal(reenabled.ok, true);
    assert.equal(tools.has('test_plugin_tool'), true);
    manager.unloadAll();
    assert.equal(tools.has('test_plugin_tool'), false);
    assert.equal(providers.getProvider('test-plugin-provider'), null);
  } finally {
    manager.unloadAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isolated plugin tools are proxied into the canonical registry and revoked immediately', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-isolated-manager-'));
  const userDir = path.join(root, 'plugins');
  const pluginDir = path.join(userDir, 'isolated-plugin');
  const configFile = path.join(root, 'plugins.json');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({
    id: 'test.isolated-manager',
    name: 'Isolated Manager Test',
    version: '1.0.0',
    main: 'index.js',
    isolate: true,
    permissions: [],
  }));
  fs.writeFileSync(path.join(pluginDir, 'index.js'), `
    exports.register = ctx => ctx.registerTool({
      name: 'isolated_registry_probe',
      description: 'Proves isolated registry dispatch',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
      execute: async args => ({ ok: true, echoed: args.value, pid: process.pid }),
    });
  `);

  const manager = new PluginManager({ userDir, configFile });
  try {
    const installed = manager.load();
    assert.equal(installed[0].status, 'DISABLED');
    assert.deepEqual(installed[0].requestedPermissions, ['runtime.worker']);
    assert.equal(manager.grant('test.isolated-manager', 'all').ok, true);

    const enabling = manager.enable('test.isolated-manager');
    assert.equal(enabling.ok, true);
    assert.equal(await waitFor(() => manager.list()[0].status === 'ENABLED'), true);
    assert.equal(tools.has('isolated_registry_probe'), true);

    const invoked = await tools.invoke('isolated_registry_probe', { value: 'round-trip' });
    assert.equal(invoked.ok, true);
    assert.equal(invoked.echoed, 'round-trip');
    assert.notEqual(invoked.pid, process.pid);

    const revoked = manager.revoke('test.isolated-manager', ['runtime.worker']);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.status, 'NOT_CONFIGURED');
    assert.equal(tools.has('isolated_registry_probe'), false);
  } finally {
    manager.unloadAll();
    await new Promise(resolve => setTimeout(resolve, 100));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
