'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-portable-state-'));
process.env.PURPCLAW_STATE_DIR = stateRoot;

const PATHS = require('../paths');
const { PluginManager } = require('../plugin-manager');
const marketplace = require('../marketplace');

test('plugins and marketplace use the canonical portable state root', () => {
  const manager = new PluginManager();
  try {
    assert.equal(PATHS.DATA_ROOT, path.resolve(stateRoot));
    assert.equal(manager.userDir, path.join(PATHS.DATA_ROOT, 'plugins'));
    assert.equal(manager.projectDir, path.join(PATHS.DATA_ROOT, 'project-plugins'));
    assert.equal(manager.configFile, path.join(PATHS.DATA_ROOT, 'plugins.json'));
    assert.equal(marketplace.MARKETPLACE_DIR, path.join(PATHS.DATA_ROOT, 'marketplace'));

    assert.equal(marketplace.addPackage('portable-test', stateRoot, 'skill', 'local').ok, true);
    assert.equal(marketplace.addSource('https://example.invalid/purpclaw-index').ok, true);
    assert.equal(fs.existsSync(path.join(PATHS.DATA_ROOT, 'marketplace', 'manifest.toml')), true);
    assert.equal(fs.existsSync(path.join(PATHS.DATA_ROOT, 'marketplace', 'sources.toml')), true);
    assert.equal(marketplace.listInstalled()[0].name, 'portable-test');
    assert.deepEqual(marketplace.listSources(), ['https://example.invalid/purpclaw-index']);
    assert.equal(marketplace.addPackage('../escape', stateRoot, 'skill', 'local').ok, false);
    assert.equal(marketplace.removePackage('..', { removeFiles: true }).ok, false);
    assert.equal(marketplace.updatePackage('nested/name').ok, false);
    assert.equal(fs.existsSync(stateRoot), true);
  } finally {
    manager.unloadAll();
    fs.rmSync(stateRoot, { recursive: true, force: true });
  }
});
