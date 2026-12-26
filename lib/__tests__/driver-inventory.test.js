'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const generator = require(path.join(ROOT, 'tools', 'scripts', 'generate-driver-inventory'));

(async () => {
  const { inventory, coverage } = await generator.generate();
  assert(inventory.summary.discoveredModules >= 11, `expected >=11 driver modules, got ${inventory.summary.discoveredModules}`);
  assert.equal(inventory.summary.brokenLoads, 0, 'every driver module must load');
  assert.equal(inventory.summary.conformant, inventory.summary.discoveredModules, 'every driver must expose the canonical eight-method contract');
  assert(inventory.drivers.some(driver => driver.registeredId === 'windows_pc_native'));
  assert(inventory.drivers.some(driver => driver.classification === 'CANONICAL_FALLBACK'));
  assert(inventory.duplicateGroups.length >= 4, 'known duplicate concepts must remain explicitly classified');
  assert.equal(coverage.summary.total, 15);
  assert.equal(coverage.summary.unclassified, 0, 'every Windows domain must be verified or explicitly classified');
  assert(coverage.domains.some(row => row.domain === 'browser' && row.status === 'VERIFIED' && row.adapter === 'lib/browser-session.js'));
  assert(fs.existsSync(path.join(ROOT, 'registry', 'driver-inventory.json')));
  assert(fs.existsSync(path.join(ROOT, 'registry', 'windows-domain-coverage.json')));
  console.log('driver inventory/domain coverage: PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
