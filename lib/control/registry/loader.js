'use strict';

/**
 * lib/control/registry/loader.js
 * ══════════════════════════════════════════════════════
 * Driver loader — finds and instantiates driver modules by surface name.
 *
 * Lookup order:
 *   1. lib/control/drivers/<surface>/index.js   (preferred — subdirectory)
 *   2. lib/control/drivers/<surface>.js          (legacy — flat)
 *   3. ./drivers/<surface>/<...>                 (if driversDir override)
 *
 * Drivers may export:
 *   - an instance         (most common)
 *   - a class             (loader calls `new`)
 *   - a plain object      (loader uses as-is)
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md: drivers must implement the
 * PurpClawDriver contract — see lib/control/sdk/driver.js.
 */

const fs = require('fs');
const path = require('path');

const PURP_DIR = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_DRIVERS_DIR = path.join(__dirname, '..', 'drivers');

function loadDriver(surface, opts = {}) {
  const driversDir = opts.driversDir || DEFAULT_DRIVERS_DIR;

  const candidates = [
    path.join(driversDir, surface, 'index.js'),
    path.join(driversDir, surface, `${surface}.js`),
    path.join(driversDir, `${surface}.js`),
  ];

  let lastErr = null;
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const mod = require(p);
        return instantiate(mod, surface, p);
      } catch (e) {
        lastErr = e;
      }
    }
  }
  const err = new Error(`No driver module found for surface: ${surface} (looked in ${driversDir})`);
  err.code = 'DRIVER_NOT_FOUND';
  if (lastErr) err.cause = lastErr;
  throw err;
}

function instantiate(mod, surface, sourcePath) {
  if (!mod) {
    throw new Error(`Driver module ${sourcePath} exported nothing`);
  }
  // Class
  if (typeof mod === 'function') {
    try {
      return new mod();
    } catch (e) {
      throw new Error(`Driver class ${surface} failed to construct: ${e.message}`);
    }
  }
  // Instance / plain object
  if (typeof mod === 'object') {
    return mod;
  }
  throw new Error(`Driver module ${surface} must export an instance, object, or class; got ${typeof mod}`);
}

function listKnownDrivers(driversDir = DEFAULT_DRIVERS_DIR) {
  if (!fs.existsSync(driversDir)) return [];
  const result = [];
  for (const entry of fs.readdirSync(driversDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (fs.existsSync(path.join(driversDir, entry.name, 'index.js'))) {
        result.push(entry.name);
      }
    } else if (entry.name.endsWith('.js')) {
      result.push(entry.name.replace(/\.js$/, ''));
    }
  }
  return [...new Set(result)].sort();
}

module.exports = { loadDriver, instantiate, listKnownDrivers };
