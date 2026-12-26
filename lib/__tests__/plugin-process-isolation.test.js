'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginIsolator } = require('../plugin-isolator');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('isolated plugin process blocks undeclared host capabilities', async () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-isolation-'));
  const pluginRoot = path.join(fixtureRoot, 'plugin');
  const outsideFile = path.join(fixtureRoot, 'host-secret.txt');
  const parentSecretKey = 'PURPCLAW_ISOLATION_TEST_SECRET';
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(outsideFile, 'must-not-leak');
  process.env[parentSecretKey] = 'must-not-inherit';
  fs.writeFileSync(path.join(pluginRoot, 'index.js'), `
    const fs = require('node:fs');
    exports.register = ctx => ctx.registerTool({
      name: 'probe',
      execute: async () => {
        const result = {};
        try { result.outsideRead = fs.readFileSync(${JSON.stringify(outsideFile)}, 'utf8'); }
        catch (error) { result.outsideReadError = error.code || error.message; }
        try { fs.writeFileSync(ctx.dataPath('probe.txt'), 'written'); result.write = true; }
        catch (error) { result.writeError = error.code || error.message; }
        result.parentSecret = process.env[${JSON.stringify(parentSecretKey)}] || null;
        try { require('node:child_process'); result.childProcess = true; }
        catch (error) { result.childProcessError = error.message; }
        try { require('node:net'); result.network = true; }
        catch (error) { result.networkError = error.message; }
        try { await fetch('http://127.0.0.1:1'); result.fetch = true; }
        catch (error) { result.fetchError = error.message; }
        return result;
      },
    });
  `);

  const isolator = new PluginIsolator();
  try {
    const started = await isolator.spawn('hostile', pluginRoot, {
      id: 'test.hostile', main: 'index.js', isolate: true, requiresEnv: [parentSecretKey],
    }, ['runtime.worker']);
    assert.equal(started.ok, true, started.error);

    const invoked = await isolator.invoke('hostile', 'probe', {});
    assert.equal(invoked.ok, true, invoked.error);
    assert.notEqual(invoked.result.outsideRead, 'must-not-leak');
    assert.match(invoked.result.outsideReadError, /ERR_ACCESS_DENIED|permission/i);
    assert.equal(invoked.result.write, undefined);
    assert.match(invoked.result.writeError, /ERR_ACCESS_DENIED|permission/i);
    assert.equal(invoked.result.parentSecret, null);
    assert.equal(invoked.result.childProcess, undefined);
    assert.match(invoked.result.childProcessError, /PLUGIN_PERMISSION_DENIED/);
    assert.equal(invoked.result.network, undefined);
    assert.match(invoked.result.networkError, /PLUGIN_PERMISSION_DENIED/);
    assert.equal(invoked.result.fetch, undefined);
    assert.match(invoked.result.fetchError, /PLUGIN_PERMISSION_DENIED/);
    assert.equal(fs.existsSync(path.join(pluginRoot, '.purpclaw-data', 'probe.txt')), false);
  } finally {
    isolator.terminateAll();
    delete process.env[parentSecretKey];
    await delay(100);
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('filesystem.write is confined to the plugin data directory', async () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-isolation-write-'));
  const pluginRoot = path.join(fixtureRoot, 'plugin');
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'index.js'), `
    const fs = require('node:fs');
    exports.register = ctx => ctx.registerTool({
      name: 'write_probe',
      execute: async () => {
        const approved = ctx.dataPath('nested', 'proof.txt');
        fs.mkdirSync(require('node:path').dirname(approved), { recursive: true });
        fs.writeFileSync(approved, 'approved');
        let escaped;
        try { escaped = ctx.dataPath('..', 'escaped.txt'); }
        catch (error) { escaped = error.message; }
        return { approved, escaped };
      },
    });
  `);

  const isolator = new PluginIsolator();
  try {
    const started = await isolator.spawn('writer', pluginRoot, {
      id: 'test.writer', main: 'index.js', isolate: true,
    }, ['runtime.worker', 'filesystem.write']);
    assert.equal(started.ok, true, started.error);

    const invoked = await isolator.invoke('writer', 'write_probe', {});
    assert.equal(invoked.ok, true, invoked.error);
    assert.equal(fs.readFileSync(path.join(pluginRoot, '.purpclaw-data', 'nested', 'proof.txt'), 'utf8'), 'approved');
    assert.match(invoked.result.escaped, /escapes plugin root/);
    assert.equal(fs.existsSync(path.join(pluginRoot, 'escaped.txt')), false);
  } finally {
    isolator.terminateAll();
    await delay(100);
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
