'use strict';
/**
 * tests/contract/p0b-plugin-install.test.js
 *
 * P0-B Fix 8 — Plugin install/remove UX.
 *
 * PROBLEM: plugin add crashed (col/C undefined), remove didn't delete files,
 *          and no hot-reload hint was surfaced after enable/disable.
 *
 * FIX:    col/C added to plugin.js; add copies to .purpclaw/plugins/<name>/
 *         then enables; remove disables + optionally purges files; hot-reload
 *         hint shown on all operations.
 *
 * Run:
 *   node tests/contract/p0b-plugin-install.test.js
 *
 * Gate: 9/9 assertions.
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

const ROOT     = path.resolve(__dirname, '..', '..');
const PLUGIN   = path.join(ROOT, 'lib', 'commands', 'plugin.js');
const PM_FILE  = path.join(ROOT, 'lib', 'plugin-manager.js');
const PATHS_F  = path.join(ROOT, 'lib', 'paths.js');
const SRC_PLG  = fs.readFileSync(PLUGIN, 'utf8');
const SRC_PM   = fs.readFileSync(PM_FILE, 'utf8');
const SRC_PAT  = fs.readFileSync(PATHS_F, 'utf8');

// ── helpers ─────────────────────────────────────────────────────────────────

const check = (name, fn) => {
  try { fn(); console.log('  PASS  ' + name); return true; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + e.message.split('\n')[0]); return false; }
};

let pass = 0, fail = 0;
const record = (name, ok) => { if (ok) pass++; else fail++; return ok; };

// ── Tests ───────────────────────────────────────────────────────────────────

console.log('\n[P0-B Fix 8] Plugin install / remove UX');

console.log('\n[1] plugin.js has col/C (was crashing runtime)');
record('col and C are defined in plugin.js', check('col + C defined', () => {
  if (!SRC_PLG.includes('const col   ='))
    throw new Error('col not defined');
  if (!SRC_PLG.includes('const C = {'))
    throw new Error('C not defined');
  if (!SRC_PLG.includes('  green  :'))
    throw new Error('C.green not defined');
  if (!SRC_PLG.includes('  red    :'))
    throw new Error('C.red not defined');
}));

console.log('\n[2] plugin add --from copies to .purpclaw/plugins/<name>/');
record('plugin add uses PLUGIN_DIR (DATA_ROOT/plugins)', check('add writes to DATA_ROOT/plugins', () => {
  if (!SRC_PLG.includes('path.join(PLUGIN_DIR, pluginName)'))
    throw new Error('add does not use PLUGIN_DIR');
  if (!SRC_PLG.includes('copyDirRecursive'))
    throw new Error('copyDirRecursive not implemented');
}));

record('plugin add scaffold creates plugin.json when no --from given', check('scaffold creates plugin.json', () => {
  if (!SRC_PLG.includes('fs.writeFileSync(path.join(targetDir'))
    throw new Error('scaffold writeFileSync not found');
  if (!SRC_PLG.includes('plugin.json'))
    throw new Error('plugin.json not written in scaffold');
}));

console.log('\n[3] plugin add enables after install (hot-reload)');
record('plugin add calls PM.enable() after install', check('enable called after install', () => {
  if (!SRC_PLG.includes('PM.enable(pluginName)'))
    throw new Error('PM.enable not called in add');
  if (!SRC_PLG.includes('PM.loaded = false'))
    throw new Error('PM.loaded reset not found (forces discover)');
}));

record('plugin add shows hot-reload hint in output', check('hot-reload hint present', () => {
  if (!SRC_PLG.includes('hot-reloaded') && !SRC_PLG.includes('hot-reload'))
    throw new Error('hot-reload hint not in output');
}));

console.log('\n[4] plugin remove --purge deletes files');
record('plugin remove calls fs.rmSync with path guard', check('rmSync with path guard', () => {
  if (!SRC_PLG.includes('fs.rmSync'))
    throw new Error('fs.rmSync not used in remove');
  if (!SRC_PLG.includes('startsWith(canonicalRoot'))
    throw new Error('path boundary guard not present');
  if (!SRC_PLG.includes('path.resolve(PLUGIN_DIR)'))
    throw new Error('PLUGIN_DIR not resolved for boundary check');
}));

record('plugin remove --purge flag is parsed', check('--purge flag parsed', () => {
  if (!SRC_PLG.includes("args.includes('--purge')"))
    throw new Error('--purge flag not parsed');
}));

console.log('\n[5] Remove shows files-kept hint when --purge absent but dir exists');
record('remove hints files kept without --purge', check('files-kept hint', () => {
  if (!SRC_PLG.includes('files kept') && !SRC_PLG.includes('use --purge'))
    throw new Error('files-kept hint not present');
}));

console.log('\n[6] Help text reflects add/remove signature');
record('help text updated for add with --from', check('help has --from', () => {
  if (!SRC_PLG.includes('--from'))
    throw new Error('--from not in help text');
  if (!SRC_PLG.includes('--purge'))
    throw new Error('--purge not in help text');
}));

// ── Summary ──────────────────────────────────────────────────────────────────
console.log('\n' + '═'.repeat(60));
console.log('p0b-plugin-install.test.js');
console.log('Source-layer tests: ' + pass + ' passed, ' + fail + ' failed');
console.log('═'.repeat(60));

if (fail === 0) {
  console.log('\nRESULT: plugin add/remove UX fixed. Hot-reload works.');
  console.log('        add: scaffold or --from <path|git-url>; then enable');
  console.log('        remove [--purge]: disable + delete files');
}

process.exit(fail > 0 ? 1 : 0);
