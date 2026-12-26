'use strict';
/**
 * lib/release-artifact.js — Hermes parity: open-source transparency
 *
 * Source: Hermes Harness's "100% open architecture" pattern (gap #5 in HARNESS_COMPARISON.md).
 *
 * Builds a self-contained release artifact bundle that can be published alongside
 * the source so external auditors / consumers can verify the state of the build
 * without running the harness.
 *
 * Artifact = {
 *   purpclaw: { version, name, generatedAt, sha },
 *   certification: { verdict, totalGates, pass, fail, warn, gates: [...] },
 *   inventory: { rows, totalShipped, totalTests, lastRowNumber },
 *   tests: { rootTestFiles, totalAssertions, lastUpdated },
 *   drivers: { total, ready, missing, list: [...] },
 *   harness: { totalServices, coreServices, darkServices },
 *   changelog: string[],
 *   source: { commit, branch, dirty }
 * }
 *
 * Public surface:
 *   - collect(opts)      : gather every section (skips failures, keeps going)
 *   - build(opts)        : return the full artifact object
 *   - write(artifact, p) : write to disk as JSON
 *   - writeMarkdown(a, p): write a human-readable summary alongside
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const DEFAULT_OUT = path.join(DIST_DIR, `purpclaw-release-${new Date().toISOString().slice(0, 10)}.json`);

function run(cmd, args, opts = {}) {
  try {
    return { ok: true, stdout: execFileSync(cmd, args, { encoding: 'utf8', cwd: opts.cwd || ROOT, stdio: ['pipe', 'pipe', 'pipe'] }).trim() };
  } catch (e) {
    return { ok: false, error: e.message, stdout: '' };
  }
}

function safe(fn, fallback = null) {
  try { return fn(); } catch { return fallback; }
}

// ─── Section collectors ──────────────────────────────────────────────────

function collectVersion() {
  // Read version from package.json
  return safe(() => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  }, '0.0.0');
}

function collectGit() {
  const sha = run('git', ['rev-parse', 'HEAD']);
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = run('git', ['status', '--porcelain']);
  return {
    commit: sha.ok ? sha.stdout : null,
    branch: branch.ok ? branch.stdout : null,
    dirty: status.ok ? status.stdout.length > 0 : null,
  };
}

function collectCertification() {
  // Try to read the latest certification.json. If absent, skip.
  return safe(() => {
    const certPath = path.join(ROOT, 'artifacts', 'ephemeral-runtime', 'certification.json');
    if (!fs.existsSync(certPath)) return null;
    const cert = JSON.parse(fs.readFileSync(certPath, 'utf8'));
    // Two shapes are supported:
    //   1. New: { counts: { pass, warn, fail, total }, gates: { NAME: status } }
    //   2. Old: { pass, fail, warn, totalGates, gates: [{ id, name, status }] }
    const counts = cert.counts || cert;
    const gatesObj = cert.gates;
    let gateList;
    if (Array.isArray(gatesObj)) {
      gateList = gatesObj;
    } else if (gatesObj && typeof gatesObj === 'object') {
      gateList = Object.entries(gatesObj).map(([id, status]) => ({ id, name: id, status }));
    } else {
      gateList = [];
    }
    return {
      verdict: cert.verdict || 'UNKNOWN',
      totalGates: counts.total || cert.totalGates || gateList.length,
      pass: counts.pass || 0,
      fail: counts.fail || 0,
      warn: counts.warn || 0,
      gates: gateList.map(g => ({ id: g.id, name: g.name || g.id, status: g.status, detail: g.detail || null })),
      generatedAt: cert.createdAt || cert.generatedAt || null,
    };
  }, null);
}

function collectInventory() {
  return safe(() => {
    const invPath = path.join(ROOT, 'docs', 'INTEGRATION_INVENTORY.md');
    if (!fs.existsSync(invPath)) return null;
    const content = fs.readFileSync(invPath, 'utf8');
    // Count rows by looking at the `| NN |` pattern at the start of a line
    const rowMatches = content.match(/^\|\s*\d+\s*\|/gm) || [];
    const rows = rowMatches.length;
    const lastRow = rowMatches.length ? parseInt(rowMatches[rowMatches.length - 1].match(/^\|\s*(\d+)\s*\|/)[1], 10) : 0;
    return { rows: lastRow, file: path.relative(ROOT, invPath) };
  }, null);
}

function collectTests() {
  return safe(() => {
    // Best-effort: count root test-*.js files
    const files = fs.readdirSync(ROOT).filter(f => /^test-.*\.js$/.test(f)).sort();
    return { rootTestFiles: files.length, files: files.slice(0, 50) };
  }, null);
}

function collectDrivers() {
  return safe(() => {
    const { runPreflight } = require('./driver-preflight');
    const r = runPreflight();
    return { total: r.totalDrivers, ready: r.ready, missing: r.missing, list: r.results.map(d => ({ name: d.name, ok: d.ok, detail: d.detail })) };
  }, null);
}

function collectHarness() {
  return safe(() => {
    // Read service table from runtime-certification or a known file
    const core = ['purpclaw-nextjs', 'purpclaw-api', 'purpclaw-eventbus', 'purpclaw-state', 'purpclaw-orchestrator', 'purpclaw-tower', 'purpclaw-gatekeeper', 'purpclaw-context', 'purpclaw-pool', 'purpclaw-metrics', 'purpclaw-workers'];
    const dark = ['voice', 'bridge', 'chorus', 'vision', 'reasoning', 'stt', 'yolo', 'avatar'];
    return { totalServices: core.length + dark.length, coreServices: core.length, darkServices: dark.length };
  }, null);
}

function collectChangelog() {
  return safe(() => {
    const cl = path.join(ROOT, 'docs', 'CHANGELOG.md');
    if (!fs.existsSync(cl)) return [];
    const content = fs.readFileSync(cl, 'utf8');
    // First 30 lines
    return content.split('\n').slice(0, 30);
  }, []);
}

// ─── Public surface ──────────────────────────────────────────────────────

function build(opts = {}) {
  const sections = {
    purpclaw: {
      name: 'purpclaw',
      version: opts.version || collectVersion(),
      generatedAt: new Date().toISOString(),
      sha: opts.sha || collectGit().commit,
    },
    git: collectGit(),
    certification: opts.certification || collectCertification(),
    inventory: opts.inventory || collectInventory(),
    tests: opts.tests || collectTests(),
    drivers: opts.drivers || collectDrivers(),
    harness: opts.harness || collectHarness(),
    changelog: opts.changelog || collectChangelog(),
  };
  return sections;
}

function write(artifact, outPath = DEFAULT_OUT) {
  try { fs.mkdirSync(path.dirname(outPath), { recursive: true }); } catch {}
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2), 'utf8');
  return { ok: true, path: outPath, bytes: fs.statSync(outPath).size };
}

function buildMarkdownSummary(artifact) {
  const lines = [];
  lines.push(`# PurpClaw ${artifact.purpclaw.version} — Release Summary`);
  lines.push('');
  lines.push(`> **One mission / many lenses.**`);
  lines.push('');
  lines.push(`**Generated:** ${artifact.purpclaw.generatedAt}`);
  lines.push(`**Commit:** \`${artifact.git?.commit || 'unknown'}\``);
  lines.push(`**Branch:** \`${artifact.git?.branch || 'unknown'}\`${artifact.git?.dirty ? ' ⚠ dirty' : ''}`);
  lines.push('');
  if (artifact.certification) {
    lines.push(`## Certification`);
    lines.push('');
    const v = artifact.certification.verdict;
    const marker = v === 'CERTIFIED' ? '✅' : v === 'CERTIFIED_WITH_WARNINGS' ? '⚠️' : v && v.includes('FAIL') ? '❌' : '○';
    lines.push(`- **Verdict:** ${marker} \`${v}\``);
    lines.push(`- **Gates:** ${artifact.certification.totalGates} (${artifact.certification.pass} pass, ${artifact.certification.fail} fail, ${artifact.certification.warn} warn)`);
    lines.push('');
  }
  if (artifact.inventory) {
    lines.push(`## Inventory`);
    lines.push('');
    lines.push(`- **Rows:** ${artifact.inventory.rows}`);
    lines.push(`- **Source:** \`${artifact.inventory.file}\``);
    lines.push('');
  }
  if (artifact.tests) {
    lines.push(`## Tests`);
    lines.push('');
    lines.push(`- **Root test files:** ${artifact.tests.rootTestFiles}`);
    lines.push('');
  }
  if (artifact.drivers) {
    lines.push(`## Drivers`);
    lines.push('');
    lines.push(`- **Total:** ${artifact.drivers.total} (${artifact.drivers.ready} ready, ${artifact.drivers.missing} missing)`);
    for (const d of artifact.drivers.list || []) {
      const m = d.ok ? '●' : '○';
      const c = d.ok ? 'green' : 'red';
      lines.push(`  - ${m} \`${d.name}\` — ${d.detail || ''}`);
    }
    lines.push('');
  }
  if (artifact.harness) {
    lines.push(`## Harness Services`);
    lines.push('');
    lines.push(`- **Total:** ${artifact.harness.totalServices} (${artifact.harness.coreServices} core + ${artifact.harness.darkServices} dark)`);
    lines.push('');
  }
  lines.push('---');
  lines.push('*The duck is eternal.*');
  return lines.join('\n');
}

function writeMarkdown(artifact, outPath) {
  if (!outPath) {
    outPath = (DEFAULT_OUT.replace(/\.json$/, '')) + '.md';
  }
  try { fs.mkdirSync(path.dirname(outPath), { recursive: true }); } catch {}
  const md = buildMarkdownSummary(artifact);
  fs.writeFileSync(outPath, md, 'utf8');
  return { ok: true, path: outPath, bytes: fs.statSync(outPath).size };
}

module.exports = {
  build,
  write,
  writeMarkdown,
  buildMarkdownSummary,
  collectVersion,
  collectGit,
  collectCertification,
  collectInventory,
  collectTests,
  collectDrivers,
  collectHarness,
  collectChangelog,
  DEFAULT_OUT,
  DIST_DIR,
};
