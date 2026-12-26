'use strict';
/**
 * lib/commands/release.js — Hermes parity: open-source transparency
 *
 * Subcommands:
 *   help                : usage
 *   build [--out PATH]  : build the release artifact, write to dist/
 *   show                : print the latest release artifact (if any)
 */
const fs = require('fs');
const path = require('path');
const release = require('../release-artifact');

function help() {
  return [
    'purpclaw release — Hermes parity: open-source transparency',
    '',
    'Usage:',
    '  purpclaw release help',
    '  purpclaw release build [--out <path>]',
    '  purpclaw release show',
    '',
    'The release artifact bundles:',
    '  - purpclaw version + git sha + branch + dirty state',
    '  - certification.json (verdict, gates, pass/fail/warn counts)',
    '  - inventory snapshot (rows shipped, source file)',
    '  - test counts (root test files)',
    '  - driver preflight (real binary detection)',
    '  - harness service table (core + dark)',
    '  - changelog excerpt',
    '',
    'Output: dist/purpclaw-release-<date>.json (and .md)',
  ].join('\n');
}

async function build(args) {
  const i = args.indexOf('--out');
  const outPath = i !== -1 && args[i + 1] ? args[i + 1] : release.DEFAULT_OUT;
  const mdPath = outPath.replace(/\.json$/, '') + '.md';
  const brand = require('../branding');
  const artifact = release.build();
  const jsonResult = release.write(artifact, outPath);
  const mdResult = release.writeMarkdown(artifact, mdPath);
  // Pretty banner (rendered AFTER build so we have the real version/sha/branch)
  console.log(brand.releaseBanner({
    version: artifact.purpclaw.version,
    sha: artifact.git?.commit || '',
    branch: artifact.git?.branch || '',
    dirty: !!artifact.git?.dirty,
    generatedAt: artifact.purpclaw.generatedAt,
  }));
  // Status banner
  if (artifact.certification) {
    console.log(brand.certVerdict({
      verdict: artifact.certification.verdict,
      pass: artifact.certification.pass,
      fail: artifact.certification.fail,
      warn: artifact.certification.warn || 0,
      total: artifact.certification.totalGates,
    }));
  }
  // Detail table
  const rows = [
    ['version', artifact.purpclaw.version],
    ['sha', artifact.git?.commit?.slice(0, 7) || 'unknown'],
    ['branch', (artifact.git?.branch || 'unknown') + (artifact.git?.dirty ? ' (dirty)' : '')],
    ['inventory', artifact.inventory ? `${artifact.inventory.rows} rows` : 'n/a'],
    ['tests', artifact.tests ? `${artifact.tests.rootTestFiles} root test files` : 'n/a'],
    ['drivers', artifact.drivers ? `${artifact.drivers.ready}/${artifact.drivers.total} ready` : 'n/a'],
  ];
  console.log(brand.table(['field', 'value'], rows));
  console.log(brand.paint.gray(`  JSON:     ${jsonResult.path} (${jsonResult.bytes} bytes)`));
  console.log(brand.paint.gray(`  Markdown: ${mdResult.path} (${mdResult.bytes} bytes)`));
  console.log('');
  console.log(brand.paint.dim(`  ${brand.duckClosing()}`));
}

function show(_args) {
  if (!fs.existsSync(release.DIST_DIR)) {
    console.log('No dist/ yet. Run "purpclaw release build" first.');
    return;
  }
  const files = fs.readdirSync(release.DIST_DIR).filter(f => f.startsWith('purpclaw-release-') && f.endsWith('.json')).sort();
  if (!files.length) {
    console.log('No release artifacts in dist/. Run "purpclaw release build" first.');
    return;
  }
  const latest = files[files.length - 1];
  const full = path.join(release.DIST_DIR, latest);
  const content = JSON.parse(fs.readFileSync(full, 'utf8'));
  console.log(`LATEST: ${latest}`);
  console.log(JSON.stringify(content, null, 2).slice(0, 2000) + (JSON.stringify(content, null, 2).length > 2000 ? '\n... (truncated)' : ''));
}

async function run(args, ctx = {}) {
  const sub = (args[0] || 'help').toLowerCase();
  try {
    if (sub === 'help' || sub === '--help' || sub === '-h') return console.log(help());
    if (sub === 'build' || sub === 'make') return await build(args.slice(1));
    if (sub === 'show' || sub === 'list' || sub === 'ls') return show(args.slice(1));
    console.log(`unknown subcommand: ${sub}\n\n${help()}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    return 1;
  }
}

module.exports = { run, help };
