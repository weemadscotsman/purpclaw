'use strict';
/**
 * lib/commands/automate.js — `purpclaw automate ...`
 *
 * Thin Node shim that shells out to the `atbs` Python CLI in tools/atbs/.
 * Gives PURPCLAW a single entry point for the ATBS skill: file ops, data
 * conversion, web scraping, Excel, email, images, scheduling, and the
 * `demo folder-report` headline.
 *
 * Usage (from PURPCLAW root):
 *   purpclaw automate files scan "E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW"
 *   purpclaw automate demo folder-report --root "..." --out "..."
 *   purpclaw automate templates
 *   purpclaw automate help
 *
 * Anything not handled here is forwarded as `atbs <args>` to the engine.
 */

const path = require('path');
const { spawn } = require('child_process');

const ATBS_PY = path.join(__dirname, '..', '..', 'tools', 'atbs', 'atbs.py');

function runAtbs(args) {
  return new Promise((resolve) => {
    const child = spawn(process.env.PYTHON_BIN || 'python', [ATBS_PY, ...args], {
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', (e) => {
      console.error(`atbs failed to start: ${e.message}`);
      resolve(2);
    });
    child.on('exit', (code) => resolve(code == null ? 1 : code));
  });
}

function run(args) {
  if (!args || args.length === 0) {
    return runAtbs(['--help']);
  }
  return runAtbs(args);
}

module.exports = { name: 'automate', run };
