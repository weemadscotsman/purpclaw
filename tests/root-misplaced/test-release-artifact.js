#!/usr/bin/env node
'use strict';
/**
 * test-release-artifact.js — Hermes open-source transparency end-to-end tests
 *
 * Covers:
 *  - build() returns an artifact with all 8 sections
 *  - collectVersion reads package.json
 *  - collectGit reads real git binary
 *  - collectCertification reads artifacts/ephemeral-runtime/certification.json if present
 *  - collectInventory reads docs/INTEGRATION_INVENTORY.md
 *  - collectTests counts root test-*.js files
 *  - collectDrivers uses real preflight
 *  - collectHarness returns core + dark count
 *  - write() persists to disk
 *  - writeMarkdown() persists a human-readable summary
 *  - CLI: build, show
 *
 * Receipts:
 *  - Real artifact on disk with real git sha + branch
 *  - Real certification data if available
 *  - Real driver preflight data
 *  - Real inventory row count
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

let passed = 0, failed = 0, total = 0;
function t(name, fn) { return async function () { total++; try { await fn(); console.log(`  PASS  ${name}`); passed++; } catch (e) { console.log(`  FAIL  ${name}\n    ${e.stack || e.message}`); failed++; } }; }
async function run() { for (const test of Array.from(arguments)) await test(); }

const release = require('../../lib/release-artifact');
const cmdRelease = require('../../lib/commands/release');

async function captureStdout(fn) {
  const orig = console.log;
  let buf = '';
  console.log = (...args) => { buf += args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n'; };
  try { await fn(); } finally { console.log = orig; }
  return buf;
}

const ROOT = path.resolve(__dirname);

// ─── 1. Section collectors ──────────────────────────────────────────────

const version = t('collectVersion reads package.json', async () => {
  const v = release.collectVersion();
  assert.match(v, /^\d+\.\d+\.\d+/, `version: ${v}`);
});

const git = t('collectGit reads real git binary', async () => {
  const g = release.collectGit();
  assert.ok(g.commit, `commit: ${g.commit}`);
  assert.ok(g.branch, `branch: ${g.branch}`);
  assert.match(g.commit, /^[0-9a-f]{40}$/, `commit is sha: ${g.commit}`);
});

const cert = t('collectCertification reads cert if present (skips if absent)', async () => {
  const c = release.collectCertification();
  if (c === null) {
    console.log('    (no certification.json — skip is acceptable)');
    return;
  }
  assert.ok(c.verdict, `verdict: ${c.verdict}`);
  assert.ok(typeof c.totalGates === 'number', 'totalGates');
  assert.ok(typeof c.pass === 'number', 'pass');
});

const inventory = t('collectInventory reads INTEGRATION_INVENTORY.md', async () => {
  const inv = release.collectInventory();
  assert.ok(inv, 'inventory object present');
  assert.ok(inv.rows >= 40, `at least 40 rows: ${inv.rows}`);
  assert.ok(inv.file.includes('INTEGRATION_INVENTORY'), `file: ${inv.file}`);
});

const tests = t('collectTests counts root test-*.js files', async () => {
  const t2 = release.collectTests();
  assert.ok(t2.rootTestFiles >= 30, `at least 30 root test files: ${t2.rootTestFiles}`);
});

const drivers = t('collectDrivers uses real preflight', async () => {
  const d = release.collectDrivers();
  assert.ok(d.total >= 5, `at least 5 drivers: ${d.total}`);
  assert.ok(d.ready >= 5, `at least 5 ready: ${d.ready}`);
});

const harness = t('collectHarness returns core + dark count', async () => {
  const h = release.collectHarness();
  assert.strictEqual(h.totalServices, h.coreServices + h.darkServices);
  assert.ok(h.coreServices >= 5, `core: ${h.coreServices}`);
  assert.ok(h.darkServices >= 1, `dark: ${h.darkServices}`);
});

const changelog = t('collectChangelog reads changelog if present', async () => {
  const c = release.collectChangelog();
  assert.ok(Array.isArray(c), 'changelog is array');
  // Even if empty, the structure is right
});

// ─── 2. build() ────────────────────────────────────────────────────────

const build_returns_artifact = t('build() returns artifact with all sections', async () => {
  const a = release.build();
  assert.ok(a.purpclaw, 'purpclaw section');
  assert.ok(a.git, 'git section');
  assert.ok('certification' in a, 'certification key present (null if absent)');
  assert.ok(a.inventory, 'inventory section');
  assert.ok(a.tests, 'tests section');
  assert.ok(a.drivers, 'drivers section');
  assert.ok(a.harness, 'harness section');
  assert.ok(Array.isArray(a.changelog), 'changelog array');
  assert.ok(a.purpclaw.version, `version: ${a.purpclaw.version}`);
  assert.ok(a.purpclaw.generatedAt, 'generatedAt present');
});

const build_uses_overrides = t('build() honors opts overrides', async () => {
  const a = release.build({
    version: '9.9.9',
    sha: 'abc123def456',
    certification: { verdict: 'CERTIFIED', totalGates: 31, pass: 31, fail: 0, warn: 0, gates: [] },
  });
  assert.strictEqual(a.purpclaw.version, '9.9.9');
  assert.strictEqual(a.purpclaw.sha, 'abc123def456');
  assert.strictEqual(a.certification.verdict, 'CERTIFIED');
});

// ─── 3. write() and writeMarkdown() ─────────────────────────────────────

const write_json = t('write() persists artifact to disk', async () => {
  const tmp = path.join(os.tmpdir(), `purpclaw-release-test-${Date.now()}.json`);
  const a = release.build();
  const r = release.write(a, tmp);
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(tmp), 'file on disk');
  const back = JSON.parse(fs.readFileSync(tmp, 'utf8'));
  assert.strictEqual(back.purpclaw.version, a.purpclaw.version, 'round-trip');
  fs.unlinkSync(tmp);
});

const write_markdown = t('writeMarkdown() persists a human summary', async () => {
  const tmp = path.join(os.tmpdir(), `purpclaw-release-test-${Date.now()}.md`);
  const a = release.build();
  const r = release.writeMarkdown(a, tmp);
  assert.strictEqual(r.ok, true);
  const md = fs.readFileSync(tmp, 'utf8');
  assert.ok(md.includes('# PurpClaw'), 'has title');
  assert.ok(md.includes('## Certification') || md.includes('(no certification.json'), 'has cert section');
  fs.unlinkSync(tmp);
});

const build_markdown_summary = t('buildMarkdownSummary produces clean text', async () => {
  const a = release.build();
  const md = release.buildMarkdownSummary(a);
  assert.ok(md.includes('PurpClaw'), 'has title');
  assert.ok(typeof md === 'string', 'is string');
});

// ─── 4. CLI ────────────────────────────────────────────────────────────

const cli_help = t('CLI help lists subcommands', async () => {
  const out = await captureStdout(() => cmdRelease.run(['help']));
  assert.ok(out.includes('build'), 'build in help');
  assert.ok(out.includes('show'), 'show in help');
  assert.ok(out.includes('open-source'), 'parity in help');
});

const cli_build = t('CLI build produces a real artifact on disk', async () => {
  const out = await captureStdout(() => cmdRelease.run(['build', '--out', path.join(os.tmpdir(), `release-test-${Date.now()}.json`)]));
  assert.ok(out.includes('PURPCLAW'), 'PURPCLAW wordmark in output');
  assert.ok(out.includes('JSON:'), 'JSON output line');
  assert.ok(out.includes('Markdown:'), 'Markdown output line');
  assert.ok(out.includes('duck'), 'duck closing present');
  // Verify the file actually exists
  const m = out.match(/JSON:\s+(.+\.json)/);
  if (m) {
    const f = m[1].trim();
    assert.ok(fs.existsSync(f), `file exists: ${f}`);
    fs.unlinkSync(f);
    fs.unlinkSync(f.replace('.json', '.md'));
  }
});

const cli_build_default = t('CLI build uses default output path when no --out', async () => {
  const out = await captureStdout(() => cmdRelease.run(['build']));
  assert.ok(out.includes('JSON:'), 'JSON output line');
  const m = out.match(/JSON:\s+(.+\.json)/);
  if (m) {
    const f = m[1].trim();
    assert.ok(fs.existsSync(f), `default file exists: ${f}`);
    // Don't delete — leave for inspection
  }
});

// ─── Run ──────────────────────────────────────────────────────────────

(async () => {
  console.log('\ntest-release-artifact.js — Hermes open-source transparency end-to-end\n');
  await run(
    version,
    git,
    cert,
    inventory,
    tests,
    drivers,
    harness,
    changelog,
    build_returns_artifact,
    build_uses_overrides,
    write_json,
    write_markdown,
    build_markdown_summary,
    cli_help,
    cli_build,
    cli_build_default,
  );
  console.log(`\n${passed} passed, ${failed} failed, ${total} total\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
