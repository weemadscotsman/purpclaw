'use strict';

/**
 * lib/constitution.js
 * Constitution validator — checks that the canonical law files exist,
 * are non-empty, and reference each other correctly.
 *
 * Per AGENTS.md "RELATED LAW" section, the canonical chain is:
 *   AGENTS.md -> PURPCLAW_INTEGRATION_MANIFEST.md ->
 *   PURPCLAW_AUTONOMOUS_EXECUTION_CONTRACT.md -> PURPCLAW_DRIVER_SDK_SPEC.md ->
 *   PURPCLAW_CONTROL_SURFACE_TEST_MATRIX.md -> docs/INTEGRATION_INVENTORY.md
 *
 * Usage:
 *   const { validateConstitution, getRequiredFiles } = require('./lib/constitution');
 *   const result = validateConstitution({ root: process.cwd() });
 */

const fs = require('fs');
const path = require('path');

const CANONICAL_LAW = [
  { file: 'docs/AGENTS.md',                           role: 'root constitution',             minBytes: 1000 },
  { file: 'docs/FOUNDING_PRINCIPLES.md',              role: 'founding principles + statement', minBytes: 1500 },
  { file: 'docs/specs/PURPCLAW_PER_REPLY_LIFECYCLE.md', role: 'per-reply lifecycle contract', minBytes: 1000 },
  { file: 'docs/specs/PURPCLAW_MINIMAL_ALWAYS_ON_CORE.md', role: 'minimal always-on core spec', minBytes: 500 },
  { file: 'docs/specs/PURPCLAW_EPHEMERAL_RUNTIME_SPEC.md', role: 'ephemeral runtime contract (1 core + lazy workers)', minBytes: 1000 },
  { file: 'docs/specs/PURPCLAW_STEERING_RESOLVER_CONTRACT.md', role: 'steering resolver contract (12-step authority + capsule schema)', minBytes: 1000 },
  { file: 'docs/specs/PURPCLAW_INTEGRATION_MANIFEST.md', role: 'integration law',             minBytes: 1000 },
  { file: 'docs/PURPCLAW_AUTONOMOUS_EXECUTION_CONTRACT.md', role: 'autonomous execution contract', minBytes: 500 },
  { file: 'docs/specs/PURPCLAW_DRIVER_SDK_SPEC.md',    role: 'driver SDK spec',               minBytes: 500 },
  { file: 'docs/PURPCLAW_CONTROL_SURFACE_TEST_MATRIX.md', role: 'control-surface test matrix', minBytes: 500 },
  { file: 'docs/INTEGRATION_INVENTORY.md',             role: 'integration inventory',         minBytes: 500  },
];

const REGISTERED_DRIVERS = [
  { file: 'lib/control/drivers/filesystem.js', role: 'native filesystem driver', required: true },
  { file: 'lib/control/drivers/git.js',        role: 'native git driver',        required: true },
  { file: 'lib/control/drivers/node.js',       role: 'native node driver',       required: true },
  { file: 'lib/control/drivers/python.js',     role: 'native python driver',     required: true },
  { file: 'lib/control/drivers/mcp.js',        role: 'mcp fallback driver',      required: true },
];

const REGISTERED_CORE_MODULES = [
  { file: 'lib/per-reply-supervisor.js', role: 'per-reply supervisor (always-on spine, pillar activation plan)', required: true },
  { file: 'lib/steering-resolver.js',   role: 'steering resolver (first-class control system, authority ladder)', required: true },
];

function getRequiredFiles() {
  return CANONICAL_LAW.concat(REGISTERED_DRIVERS).concat(REGISTERED_CORE_MODULES);
}

function validateConstitution(opts) {
  opts = opts || {};
  const root = opts.root || process.cwd();
  const files = [];
  const errors = [];
  const warnings = [];

  for (let i = 0; i < CANONICAL_LAW.length; i++) {
    const law = CANONICAL_LAW[i];
    const abs = path.join(root, law.file);
    const exists = fs.existsSync(abs);
    const size = exists ? fs.statSync(abs).size : 0;
    const content = exists ? fs.readFileSync(abs, 'utf8') : '';
    files.push({
      file: law.file,
      role: law.role,
      exists: exists,
      size: size,
      passes: exists && size >= law.minBytes,
    });
    if (!exists) {
      errors.push('MISSING: ' + law.file + ' (' + law.role + ')');
    } else if (size < law.minBytes) {
      warnings.push('TOO SMALL: ' + law.file + ' is ' + size + ' bytes (min ' + law.minBytes + ')');
    }
  }

  // Cross-references in AGENTS.md
  const agents = files[0];
  if (agents && agents.exists) {
    const content = fs.readFileSync(path.join(root, CANONICAL_LAW[0].file), 'utf8');
    const expectedRefs = [
      'FOUNDING_PRINCIPLES.md',
      'PURPCLAW_PER_REPLY_LIFECYCLE.md',
      'PURPCLAW_MINIMAL_ALWAYS_ON_CORE.md',
      'PURPCLAW_EPHEMERAL_RUNTIME_SPEC.md',
      'PURPCLAW_STEERING_RESOLVER_CONTRACT.md',
      'PURPCLAW_INTEGRATION_MANIFEST.md',
      'PURPCLAW_AUTONOMOUS_EXECUTION_CONTRACT.md',
      'PURPCLAW_DRIVER_SDK_SPEC.md',
      'PURPCLAW_CONTROL_SURFACE_TEST_MATRIX.md',
      'docs/INTEGRATION_INVENTORY.md',
    ];
    for (let i = 0; i < expectedRefs.length; i++) {
      const ref = expectedRefs[i];
      if (content.indexOf(ref) === -1) {
        warnings.push(CANONICAL_LAW[0].file + ' does not reference ' + ref);
      }
    }
  }

  // Drivers
  for (let i = 0; i < REGISTERED_DRIVERS.length; i++) {
    const driver = REGISTERED_DRIVERS[i];
    const abs = path.join(root, driver.file);
    const exists = fs.existsSync(abs);
    const size = exists ? fs.statSync(abs).size : 0;
    files.push({
      file: driver.file,
      role: driver.role,
      exists: exists,
      size: size,
      passes: exists && size > 100,
    });
    if (!exists && driver.required) {
      errors.push('MISSING DRIVER: ' + driver.file + ' (' + driver.role + ')');
    } else if (exists && size < 100) {
      warnings.push('DRIVER TOO SMALL: ' + driver.file + ' is only ' + size + ' bytes');
    }
  }

  // Core modules (per-reply supervisor, etc.)
  for (let i = 0; i < REGISTERED_CORE_MODULES.length; i++) {
    const mod = REGISTERED_CORE_MODULES[i];
    const abs = path.join(root, mod.file);
    const exists = fs.existsSync(abs);
    const size = exists ? fs.statSync(abs).size : 0;
    files.push({
      file: mod.file,
      role: mod.role,
      exists: exists,
      size: size,
      passes: exists && size > 200,
    });
    if (!exists && mod.required) {
      errors.push('MISSING CORE MODULE: ' + mod.file + ' (' + mod.role + ')');
    } else if (exists && size < 200) {
      warnings.push('CORE MODULE TOO SMALL: ' + mod.file + ' is only ' + size + ' bytes');
    }
  }

  return { ok: errors.length === 0, files: files, errors: errors, warnings: warnings };
}

function formatResult(result) {
  const lines = [];
  lines.push('');
  lines.push('  \x1b[36m\x1b[1mPURPCLAW CONSTITUTION VALIDATION\x1b[0m');
  lines.push('');
  for (let i = 0; i < result.files.length; i++) {
    const f = result.files[i];
    const status = f.passes ? '\x1b[32m✓\x1b[0m' : (f.exists ? '\x1b[33m~\x1b[0m' : '\x1b[31m✗\x1b[0m');
    const sizeStr = f.exists ? ' (' + (f.size / 1024).toFixed(1) + ' KB)' : ' (missing)';
    lines.push('  ' + status + '  ' + f.file.padEnd(45) + ' ' + f.role + sizeStr);
  }
  if (result.errors.length > 0) {
    lines.push('');
    lines.push('  \x1b[31m\x1b[1mERRORS:\x1b[0m');
    for (let i = 0; i < result.errors.length; i++) {
      lines.push('  \x1b[31m  ✗ ' + result.errors[i] + '\x1b[0m');
    }
  }
  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('  \x1b[33m\x1b[1mWARNINGS:\x1b[0m');
    for (let i = 0; i < result.warnings.length; i++) {
      lines.push('  \x1b[33m  ~ ' + result.warnings[i] + '\x1b[0m');
    }
  }
  if (result.ok && result.warnings.length === 0) {
    lines.push('');
    lines.push('  \x1b[32m\x1b[1mCONSTITUTION: VALID\x1b[0m');
    lines.push('  All canonical law files present, cross-referenced, and non-trivial.');
  } else if (result.ok) {
    lines.push('');
    lines.push('  \x1b[33m\x1b[1mCONSTITUTION: VALID WITH WARNINGS\x1b[0m');
  } else {
    lines.push('');
    lines.push('  \x1b[31m\x1b[1mCONSTITUTION: INVALID\x1b[0m');
    lines.push('  Required files missing or broken. Fix errors above.');
  }
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  validateConstitution: validateConstitution,
  getRequiredFiles: getRequiredFiles,
  formatResult: formatResult,
  CANONICAL_LAW: CANONICAL_LAW,
  REGISTERED_DRIVERS: REGISTERED_DRIVERS,
  REGISTERED_CORE_MODULES: REGISTERED_CORE_MODULES,
};
