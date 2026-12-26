'use strict';
/**
 * lib/commands/parity.js — `purpclaw parity`
 *
 * Surface #1 of the M1 plan. Wraps the live parity test rig in
 * tools/parity/parity_check.py and exposes it as a real PURPCLAW command.
 *
 * Usage:
 *   purpclaw parity            # text report
 *   purpclaw parity --json     # JSON for CI
 *   purpclaw parity --md       # markdown
 *   purpclaw parity --row mcp  # one row only
 */

const path = require('path');
const { spawn } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'tools', 'parity', 'parity_check.py');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.env.PYTHON_BIN || 'python', [SCRIPT, ...(args || [])], {
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', (e) => {
      console.error(`parity failed to start: ${e.message}`);
      resolve(2);
    });
    child.on('exit', (code) => resolve(code == null ? 1 : code));
  });
}

module.exports = { name: 'parity', run: (args) => run(args) };
