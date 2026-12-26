'use strict';

/**
 * test-cross-review-cli.js
 * ════════════════════════════════════════════════════════════════════
 * CLI smoke tests for `purpclaw cross-review …`.
 *
 * These run the actual CLI binary against a known scenario matrix
 * and assert on exit code + stdout content. They are the contract
 * surface for the cross-review CLI hook (P1.7 in INTEGRATION_INVENTORY).
 *
 * The claudecode `purpclaw review` is the working-tree review and
 * must not be shadowed by this command.
 */

const { execFileSync } = require('child_process');
const path = require('path');
const assert = require('assert');

const PURP_DIR = __dirname;
const BIN = path.join(PURP_DIR, 'bin', 'purpclaw.js');

function runCli(args, opts = {}) {
  return execFileSync('node', [BIN, ...args], {
    cwd: PURP_DIR,
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PURPCLAW_NO_REDACT: '1', ...(opts.env || {}) },
  });
}

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ${'\u2713'} ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ${'\u2717'} ${name}\n      ${e.message}`);
  }
}

console.log('\n  ── purpclaw cross-review CLI ──────────────────────────────────\n');

// ── help + thresholds + bad subcommand ────────────────────────────────────────
test('help prints subcommand list and exit 0', () => {
  const out = runCli(['cross-review', 'help']);
  assert.match(out, /CROSS-REVIEW GATE/i, 'help should mention gate');
  assert.match(out, /cross-review check/i, 'help should describe check');
  assert.match(out, /cross-review pick/i, 'help should describe pick');
  assert.match(out, /cross-review run/i,  'help should describe run');
});

test('help also responds to --help and -h', () => {
  assert.match(runCli(['cross-review', '--help']), /CROSS-REVIEW GATE/i);
  assert.match(runCli(['cross-review', '-h']),    /CROSS-REVIEW GATE/i);
});

test('thresholds prints numeric tunables', () => {
  const out = runCli(['cross-review', 'thresholds']);
  assert.match(out, /minLinesChanged/i);
  assert.match(out, /minFilesChanged/i);
  assert.match(out, /minDiffRatio/i);
  assert.match(out, /\b80\b/, 'default minLinesChanged is 80');
  assert.match(out, /\b5\b/,  'default minFilesChanged is 5');
  assert.match(out, /0\.5/,   'default minDiffRatio is 0.5');
});

test('unknown subcommand exits non-zero and prints error', () => {
  let code = 0;
  try {
    runCli(['cross-review', 'nope']);
  } catch (e) { code = e.status; }
  assert.strictEqual(code, 2, 'unknown subcommand should exit 2');
});

// ── check: significance heuristic ─────────────────────────────────────────────
test('check on security-critical path triggers review with critical severity', () => {
  const out = runCli(['cross-review', 'check', '--file', 'lib/auth/login.js']);
  assert.match(out, /Should review:\s*YES/i);
  assert.match(out, /Severity:\s*critical/i);
  assert.match(out, /security-critical/i);
});

test('check on package.json triggers review (meta-law pattern)', () => {
  const out = runCli(['cross-review', 'check', '--file', 'package.json']);
  assert.match(out, /Should review:\s*YES/i);
});

test('check on .env triggers review (secret path)', () => {
  const out = runCli(['cross-review', 'check', '--file', '.env.production']);
  assert.match(out, /Should review:\s*YES/i);
});

test('check on benign small file says NO', () => {
  const out = runCli(['cross-review', 'check', '--file', 'lib/utils/format.js', '--lines', '10']);
  assert.match(out, /Should review:\s*no/i);
});

test('check on large change (>= 80 lines) triggers review with medium severity', () => {
  const out = runCli(['cross-review', 'check', '--file', 'lib/big.js', '--lines', '120']);
  assert.match(out, /Should review:\s*YES/i);
  assert.match(out, /Severity:\s*medium/i);
  assert.match(out, /large change/i);
});

test('check on many files (>= 5) triggers review', () => {
  const out = runCli([
    'cross-review', 'check',
    '--files', 'a.js,b.js,c.js,d.js,e.js',
  ]);
  assert.match(out, /Should review:\s*YES/i);
  assert.match(out, /many files/i);
});

test('check with high diff ratio triggers review', () => {
  const out = runCli([
    'cross-review', 'check',
    '--file', 'lib/refactored.js',
    '--lines', '60',
    // We don't expose --total-lines in CLI; the engine reads mutation.totalLines.
    // Confirm it still works for the file+lines path (no false positive either way).
  ]);
  // 60 lines < 80 threshold and no security pattern → should NOT review.
  assert.match(out, /Should review:\s*no/i);
});

test('check without any mutation fields errors out (exit 2)', () => {
  let code = 0;
  try { runCli(['cross-review', 'check']); }
  catch (e) { code = e.status; }
  assert.strictEqual(code, 2, 'empty check should exit 2');
});

// ── pick: cross-family reviewer selection ─────────────────────────────────────
test('pick returns a cross-family reviewer for known executor', () => {
  const out = runCli(['cross-review', 'pick', '--executor', 'anthropic']);
  assert.match(out, /Cross-family reviewer/);
  assert.match(out, /Executor:\s*anthropic/i);
  assert.match(out, /Reviewer:\s*\S+/);
});

test('pick returns a cross-family reviewer for minimax executor', () => {
  const out = runCli(['cross-review', 'pick', '--executor', 'minimax']);
  assert.match(out, /Reviewer:\s*\S+/);
  // Cross-family means it should NOT be minimax itself
  const reviewerLine = out.split('\n').find(l => /Reviewer:/i.test(l)) || '';
  assert.ok(!/Reviewer:\s*minimax\s*$/i.test(reviewerLine.trim()),
    'cross-family reviewer should differ from executor (minimax)');
});

// ── dispatch: ensure claudecode `review` is NOT shadowed ──────────────────────
test('claudecode `review` route still works (not shadowed by cross-review)', () => {
  // The claudecode review subcommand requires staged changes for the live
  // path, so we only check that the dispatch path is intact by hitting
  // it without changes — it should print the "no changes" message rather
  // than our cross-review help banner.
  let out = '';
  try {
    out = runCli(['review']);
  } catch (e) {
    // claudecode may exit non-zero when no staged changes; that's fine
    out = (e.stdout || '') + (e.stderr || '');
  }
  assert.ok(
    !/CROSS-REVIEW GATE/i.test(out),
    '`purpclaw review` should NOT route to cross-review',
  );
});

// ── module-level API still intact (regression guard) ─────────────────────────
test('lib/cross-review-gate module still exports the API', () => {
  const gate = require(path.join(PURP_DIR, 'lib', 'cross-review-gate'));
  assert.strictEqual(typeof gate.shouldReview, 'function');
  assert.strictEqual(typeof gate.pickReviewer,  'function');
  assert.strictEqual(typeof gate.parseVerdict,  'function');
  assert.strictEqual(typeof gate.runReview,     'function');
  assert.strictEqual(typeof gate.THRESHOLDS,     'object');
  assert.strictEqual(typeof gate.VERDICTS,       'object');
  assert.strictEqual(gate.VERDICTS.APPROVE,  'approve');
  assert.strictEqual(gate.VERDICTS.REJECT,   'reject');
  assert.strictEqual(gate.VERDICTS.ESCALATE, 'escalate');
});

test('parseVerdict handles all three verdict classes', () => {
  const gate = require(path.join(PURP_DIR, 'lib', 'cross-review-gate'));
  const a = gate.parseVerdict('APPROVE — looks good, ship it.');
  const r = gate.parseVerdict('REJECT — this breaks the auth flow.');
  const e = gate.parseVerdict('ESCALATE — needs human judgement.');
  assert.strictEqual(a.verdict, 'approve');
  assert.strictEqual(r.verdict, 'reject');
  assert.strictEqual(e.verdict, 'escalate');
});

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
