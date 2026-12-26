'use strict';

/**
 * Context Spine — parity smoke tests
 * Validates that loadContext() and formatForPlanner() work on the canonical
 * task schema fields (projectId, repoPath, knownFiles, constraints, etc.)
 */

const { loadContext, formatForPlanner, DEFAULTS } = require('../context-spine');
const path = require('path');

const PURP_ROOT = path.resolve(__dirname, '..', '..');

function assert(condition, msg) {
  if (!condition) throw new Error(`FAIL: ${msg}`);
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error(`FAIL: ${msg}\n  expected: ${expected}\n  actual:   ${actual}`);
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${e.message}`);
    failed++;
  }
}

console.log('\n[context-spine] running smoke tests...\n');

// ── Test 1: empty task returns valid empty context ──────────────────────────
test('empty task returns valid structure', () => {
  const ctx = loadContext({});
  assert(ctx.sectionCount >= 0, 'sectionCount should be >= 0');
  assert(Array.isArray(ctx.sections), 'sections should be array');
  assert(Array.isArray(ctx.provenance), 'provenance should be array');
  assert(typeof ctx.totalBytes === 'number', 'totalBytes should be number');
  assert(typeof ctx.truncated === 'boolean', 'truncated should be boolean');
});

// ── Test 2: knownFiles resolves relative and absolute paths ─────────────────
test('knownFiles resolves absolute paths', () => {
  const packageJson = path.join(PURP_ROOT, 'package.json');
  if (!require('fs').existsSync(packageJson)) { console.log('    (package.json not found — skip)'); return; }
  const ctx = loadContext({ knownFiles: [packageJson] });
  const fileSection = ctx.sections.find(s => s.label.startsWith('file:'));
  assert(fileSection, 'should have a file section');
  assert(!fileSection.text.includes('not found'), 'should have actual content');
});

// ── Test 3: missing knownFiles produce not-found content in sections ────────
// Missing files get a section with a HTML comment indicating they weren't found.
test('missing knownFiles produce not-found comment in section content', () => {
  const ctx = loadContext({ knownFiles: ['/nonexistent/path/xyzzy.txt'] });
  const fileSection = ctx.sections.find(s => s.label === 'file:xyzzy.txt');
  assert(fileSection, 'should have a file section even for missing path');
  assert(fileSection.text.includes('not found'), 'content should indicate file not found');
});

// ── Test 4: repoPath defaults to repo root ──────────────────────────────────
test('repoPath defaults to repo root when not provided', () => {
  const ctx = loadContext({});
  assert(ctx.repoPath.length > 0, 'repoPath should be non-empty');
  assert(require('fs').existsSync(ctx.repoPath), 'repoPath should exist on disk');
});

// ── Test 5: constraints render as list ─────────────────────────────────────
test('constraints render correctly', () => {
  const ctx = loadContext({ constraints: ['no mocks', 'must lint'] });
  const section = ctx.sections.find(s => s.label === 'constraints');
  assert(section, 'should have constraints section');
  assert(section.text.includes('no mocks'), 'should include first constraint');
  assert(section.text.includes('must lint'), 'should include second constraint');
});

// ── Test 6: acceptanceCriteria render as numbered list ──────────────────────
test('acceptanceCriteria render as numbered list', () => {
  const ctx = loadContext({ acceptanceCriteria: ['build passes', 'tests green'] });
  const section = ctx.sections.find(s => s.label === 'acceptance_criteria');
  assert(section, 'should have acceptance_criteria section');
  assert(section.text.includes('1. build passes'), 'should number first criterion');
});

// ── Test 7: requiredOutputs render as list ──────────────────────────────────
test('requiredOutputs render correctly', () => {
  const ctx = loadContext({ requiredOutputs: ['CONTRACT.md', 'ARCHITECTURE.md'] });
  const section = ctx.sections.find(s => s.label === 'required_outputs');
  assert(section, 'should have required_outputs section');
});

// ── Test 8: git_status section present ──────────────────────────────────────
test('git_status section present', () => {
  const ctx = loadContext({});
  const gitSection = ctx.sections.find(s => s.label === 'git_status');
  assert(gitSection, 'should have git_status section');
  assert(gitSection.text.length > 0, 'git_status should have content');
});

// ── Test 9: formatForPlanner returns string ────────────────────────────────
test('formatForPlanner returns non-empty string when context has content', () => {
  const ctx = loadContext({ repoPath: PURP_ROOT });
  const formatted = formatForPlanner(ctx);
  assert(typeof formatted === 'string', 'should return string');
  assert(formatted.length > 0, 'should not be empty');
  assert(formatted.includes('[CONTEXT'), 'should include context header');
});

// ── Test 10: budget truncation fires ─────────────────────────────────────────
test('budget truncation removes low-priority sections when over limit', () => {
  const ctx = loadContext(
    { constraints: ['c1', 'c2', 'c3'], repoPath: PURP_ROOT },
    { maxBytesTotal: 500 }   // deliberately tiny budget
  );
  assert(ctx.truncated || ctx.overBudget, 'should be truncated or over budget');
});

// ── Test 11: canonical field names (projectId, repoPath) ────────────────────
test('canonical field projectId used as repoPath fallback', () => {
  // projectId should be accepted as a repo path
  const ctx = loadContext({ projectId: PURP_ROOT });
  assert(ctx.repoPath === PURP_ROOT, 'projectId should resolve to repoPath');
});

// ── Test 12: knownFiles with mixed relative/absolute paths ───────────────────
test('knownFiles with mixed relative and absolute paths', () => {
  const packageJson = path.join(PURP_ROOT, 'package.json');
  const ctx = loadContext({
    repoPath: PURP_ROOT,
    knownFiles: [
      packageJson,                              // absolute
      './package.json',                         // relative ./ (should exist)
      'AGENT.md',                               // bare relative (non-existent most likely)
    ]
  });
  const fileSections = ctx.sections.filter(s => s.label.startsWith('file:'));
  assert(fileSections.length >= 1, 'should have at least one resolved file');
});

// ── Summary ─────────────────────────────────────────────────────────────────
console.log(`\n[context-spine] ${passed} passed, ${failed} failed\n`);

if (failed > 0) {
  process.exit(1);
} else {
  console.log('All context-spine smoke tests passed.\n');
}
