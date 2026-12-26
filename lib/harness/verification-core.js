'use strict';

/**
 * PURPCLAW Verification Core — Stage 4
 * ====================================
 * Harness-agnostic, async verification layer.
 * Runs gates in parallel, produces structured evidence records.
 *
 * Gate types:
 *   syntax      — node --check on target files
 *   lint        — eslint / tslint on target files (best-effort)
 *   test        — npm test / pytest / cargo test
 *   build       — npm run build / etc.
 *   artifact    — file existence checks
 *   acceptance  — LLM-assisted acceptance criteria evaluation
 *
 * Input:  PurpClawTask + PURPCLAW_RESULT
 * Output: { ok, results[], summary, totalDurationMs }
 */

const { spawn } = require('child_process');
const fs   = require('fs');
const path = require('path');

const DEFAULTS = {
  timeoutMs:       120_000,
  maxOutputBytes:  8_000,
  maxAcceptanceTokens: 1024,
};

// ── Spawn helpers ─────────────────────────────────────────────────────────────

function runCommand(command, args, opts = {}) {
  return new Promise((resolve) => {
    const timeoutMs = opts.timeoutMs || DEFAULTS.timeoutMs;
    const start = Date.now();

    const child = spawn(command, args, {
      cwd:    opts.cwd || process.cwd(),
      shell:  false,
      windowsHide: true,
      env:    { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({
        ok: false,
        status: 'timeout',
        stdout,
        stderr,
        output: `[timeout after ${timeoutMs}ms] ${stdout}${stderr}`.slice(-DEFAULTS.maxOutputBytes),
        durationMs: Date.now() - start,
        timedOut: true,
      });
    }, timeoutMs);

    child.stdout.on('data', (d) => { if (stdout.length < DEFAULTS.maxOutputBytes) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < DEFAULTS.maxOutputBytes) stderr += d; });

    child.on('close', (code) => {
      clearTimeout(timer);
      const output = (stdout + (stderr ? `\n${stderr}` : '')).slice(-DEFAULTS.maxOutputBytes);
      resolve({
        ok: code === 0,
        status: code === 0 ? 'pass' : 'fail',
        exitCode: code,
        stdout,
        stderr,
        output,
        durationMs: Date.now() - start,
        timedOut: false,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        status: 'error',
        error: err.message,
        output: '',
        durationMs: Date.now() - start,
        timedOut: false,
      });
    });
  });
}

// ── Package script reader ────────────────────────────────────────────────────

function readPackageScripts(rootDir) {
  const pkgFile = path.join(rootDir, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    return { scripts: pkg.scripts || {}, hasScripts: true };
  } catch {
    return { scripts: {}, hasScripts: false };
  }
}

function readPyproject(rootDir) {
  const pyFile = path.join(rootDir, 'pyproject.toml');
  try {
    const content = fs.readFileSync(pyFile, 'utf8');
    return content.includes('[tool.pytest') || content.includes('test');
  } catch { return false; }
}

// ── Gate: syntax ─────────────────────────────────────────────────────────────

async function gateSyntax(repoPath, files = []) {
  if (files.length === 0) return { gate: 'syntax', ok: true, status: 'skipped', output: 'no files to check', durationMs: 0, evidence: [] };
  const targets = files.filter(f => /\.(js|mjs|cjs|ts|mts)$/.test(f)).slice(0, 20);
  if (targets.length === 0) return { gate: 'syntax', ok: true, status: 'skipped', output: 'no JS/TS files to check', durationMs: 0, evidence: [] };

  const results = await Promise.all(targets.map(f =>
    runCommand('node', ['--check', f], { cwd: repoPath, timeoutMs: 15_000 })
  ));

  const failed = results.filter(r => !r.ok);
  return {
    gate: 'syntax',
    ok: failed.length === 0,
    status: failed.length === 0 ? 'pass' : 'fail',
    output: failed.length === 0
      ? `syntax OK for ${targets.length} file(s)`
      : `syntax errors in ${failed.length} file(s):\n${failed.map(r => r.output).join('\n')}`,
    filesChecked: targets,
    filesFailed: failed.map(r => r.file),
    durationMs: results.reduce((s, r) => s + r.durationMs, 0),
    evidence: results.map(r => ({ file: r.file, ok: r.ok, output: r.output })),
  };
}

// ── Gate: lint ───────────────────────────────────────────────────────────────

async function gateLint(repoPath, files = []) {
  if (files.length === 0) {
    // Try eslint on whole repo
    const hasEslint = fs.existsSync(path.join(repoPath, '.eslintrc')) ||
                      fs.existsSync(path.join(repoPath, '.eslintrc.js')) ||
                      fs.existsSync(path.join(repoPath, 'eslint.config'));
    if (!hasEslint) return { gate: 'lint', ok: true, status: 'skipped', output: 'no lint config found', durationMs: 0, evidence: [] };
    const r = await runCommand('npx', ['eslint', '.', '--max-warnings=0'], { cwd: repoPath, timeoutMs: 60_000 });
    return { gate: 'lint', ok: r.ok, status: r.status, output: r.output, durationMs: r.durationMs, evidence: [] };
  }

  const targets = files.filter(f => /\.(js|ts|jsx|tsx|mjs)$/.test(f)).slice(0, 20);
  if (targets.length === 0) return { gate: 'lint', ok: true, status: 'skipped', output: 'no JS/TS files to lint', durationMs: 0, evidence: [] };

  // Run eslint on targets; if eslint not found, skip
  try {
    const r = await runCommand('npx', ['eslint', ...targets, '--max-warnings=0'], { cwd: repoPath, timeoutMs: 60_000 });
    return { gate: 'lint', ok: r.ok, status: r.status, output: r.output, durationMs: r.durationMs, evidence: [] };
  } catch {
    return { gate: 'lint', ok: true, status: 'skipped', output: 'eslint not available', durationMs: 0, evidence: [] };
  }
}

// ── Gate: test ───────────────────────────────────────────────────────────────

async function gateTest(repoPath) {
  const { scripts, hasScripts } = readPackageScripts(repoPath);
  if (scripts.test) {
    const r = await runCommand('npm', ['test'], { cwd: repoPath, timeoutMs: DEFAULTS.timeoutMs });
    return { gate: 'test', ok: r.ok, status: r.status, output: r.output, exitCode: r.exitCode, durationMs: r.durationMs, evidence: [] };
  }
  // Python
  if (readPyproject(repoPath)) {
    const r = await runCommand('python', ['-m', 'pytest', '--tb=short'], { cwd: repoPath, timeoutMs: DEFAULTS.timeoutMs });
    return { gate: 'test', ok: r.ok, status: r.status, output: r.output, exitCode: r.exitCode, durationMs: r.durationMs, evidence: [] };
  }
  return { gate: 'test', ok: true, status: 'skipped', output: 'no test script found', durationMs: 0, evidence: [] };
}

// ── Gate: build ──────────────────────────────────────────────────────────────

async function gateBuild(repoPath) {
  const { scripts } = readPackageScripts(repoPath);
  if (scripts.build) {
    const r = await runCommand('npm', ['run', 'build'], { cwd: repoPath, timeoutMs: DEFAULTS.timeoutMs });
    return { gate: 'build', ok: r.ok, status: r.status, output: r.output, exitCode: r.exitCode, durationMs: r.durationMs, evidence: [] };
  }
  if (scripts['build:prod']) {
    const r = await runCommand('npm', ['run', 'build:prod'], { cwd: repoPath, timeoutMs: DEFAULTS.timeoutMs });
    return { gate: 'build', ok: r.ok, status: r.status, output: r.output, exitCode: r.exitCode, durationMs: r.durationMs, evidence: [] };
  }
  return { gate: 'build', ok: true, status: 'skipped', output: 'no build script found', durationMs: 0, evidence: [] };
}

// ── Gate: artifact ──────────────────────────────────────────────────────────

async function gateArtifact(requiredOutputs = []) {
  if (!requiredOutputs || requiredOutputs.length === 0) {
    return { gate: 'artifact', ok: true, status: 'skipped', output: 'no artifacts specified', results: [], durationMs: 0 };
  }
  const start = Date.now();
  const results = requiredOutputs.map(artifact => {
    // Allow glob patterns or exact paths
    const exists = fs.existsSync(artifact);
    return { artifact, exists, type: fs.existsSync(artifact) ? (fs.statSync(artifact).isDirectory() ? 'dir' : 'file') : 'missing' };
  });
  const failed = results.filter(r => !r.exists);
  return {
    gate: 'artifact',
    ok: failed.length === 0,
    status: failed.length === 0 ? 'pass' : 'fail',
    output: failed.length === 0
      ? `all ${results.length} artifact(s) exist`
      : `missing artifacts: ${failed.map(r => r.artifact).join(', ')}`,
    results,
    durationMs: Date.now() - start,
  };
}

// ── Gate: acceptance criteria ───────────────────────────────────────────────

async function gateAcceptance(task, result, llmClient = null) {
  const criteria = task.acceptanceCriteria || [];
  if (criteria.length === 0) {
    return { gate: 'acceptance', ok: true, status: 'skipped', output: 'no acceptance criteria', criteriaResults: [], durationMs: 0 };
  }

  const start = Date.now();
  // Build a compact summary of what was done
  const done = [
    result.summary || '',
    result.filesChanged?.length ? `Files changed: ${result.filesChanged.join(', ')}` : '',
    result.commandsRun?.length ? `Commands run: ${result.commandsRun.map(c => typeof c === 'string' ? c : c.command).join(', ')}` : '',
  ].filter(Boolean).join('\n');

  // Evaluate each criterion as a simple keyword-in-content check (no LLM required)
  // In harness parity Stage 6+, this upgrades to LLM-assisted evaluation.
  const criteriaResults = criteria.map((criterion, i) => {
    const lower = done.toLowerCase();
    // Split on whitespace and hyphens to handle "context-spine" matching "context spine"
    const keywords = criterion.toLowerCase()
      .split(/[\s-]+/)
      .filter(w => w.length > 2);
    const matched = keywords.filter(kw => lower.includes(kw));
    const score = keywords.length > 0 ? matched.length / keywords.length : 0;
    return {
      index: i,
      criterion,
      score,
      matchedKeywords: matched,
      assessed: 'keyword-heuristic',
      pass: score >= 0.3,  // at least 30% of keywords appear in the output
    };
  });

  const passCount = criteriaResults.filter(r => r.pass).length;
  return {
    gate: 'acceptance',
    ok: passCount === criteria.length,
    status: passCount === criteria.length ? 'pass' : passCount > 0 ? 'partial' : 'fail',
    output: `${passCount}/${criteria.length} acceptance criteria met`,
    criteriaResults,
    durationMs: Date.now() - start,
  };
}

// ── Main verify() ────────────────────────────────────────────────────────────

/**
 * Run all applicable verification gates in parallel.
 *
 * @param {Object} task   — PurpClawTask
 * @param {Object} result — PURPCLAW_RESULT
 * @param {Object} opts   — { timeoutMs, filesToCheck[], llmClient }
 * @returns {Object}      — { ok, results[], summary, totalDurationMs }
 */
async function verify(task, result, opts = {}) {
  const repoPath = task.repoPath || process.cwd();
  const files = opts.filesToCheck || result.filesChanged || [];

  const start = Date.now();

  // All gates run in parallel
  const [syntax, lint, test, build, artifact, acceptance] = await Promise.all([
    gateSyntax(repoPath, files).catch(e => ({ gate: 'syntax', ok: false, status: 'error', output: String(e.message), durationMs: 0 })),
    gateLint(repoPath, files).catch(e => ({ gate: 'lint', ok: false, status: 'error', output: String(e.message), durationMs: 0 })),
    gateTest(repoPath).catch(e => ({ gate: 'test', ok: false, status: 'error', output: String(e.message), durationMs: 0 })),
    gateBuild(repoPath).catch(e => ({ gate: 'build', ok: false, status: 'error', output: String(e.message), durationMs: 0 })),
    gateArtifact(task.requiredOutputs).catch(e => ({ gate: 'artifact', ok: false, status: 'error', output: String(e.message), durationMs: 0 })),
    gateAcceptance(task, result, opts.llmClient).catch(e => ({ gate: 'acceptance', ok: false, status: 'error', output: String(e.message), durationMs: 0 })),
  ]);

  const results = [syntax, lint, test, build, artifact, acceptance].filter(r => r.status !== 'skipped');
  const failed = results.filter(r => !r.ok);
  const totalDurationMs = Date.now() - start;

  return {
    ok: failed.length === 0,
    results,
    failedGates: failed.map(r => r.gate),
    passedGates: results.filter(r => r.ok).map(r => r.gate),
    skippedGates: [syntax, lint, test, build, artifact, acceptance].filter(r => r.status === 'skipped').map(r => r.gate),
    summary: failed.length === 0
      ? `All verification gates passed (${results.length}/${results.length})`
      : `${failed.length} gate(s) failed: ${failed.map(r => r.gate).join(', ')}`,
    totalDurationMs,
  };
}

// ── Smoke test ───────────────────────────────────────────────────────────────

if (require.main === module) {
  (async () => {
    const task = {
      repoPath: process.cwd(),
      acceptanceCriteria: ['parity tests pass', 'context spine loads'],
      requiredOutputs: ['lib/harness/context-spine.js', 'lib/harness/verification-core.js'],
    };
    const result = {
      summary: 'Built context-spine and verification-core modules',
      filesChanged: ['lib/harness/context-spine.js', 'lib/harness/verification-core.js'],
      commandsRun: [],
    };

    console.log('Running verification smoke test...');
    const report = await verify(task, result);
    console.log(`\nVerification result: ${report.ok ? 'PASSED' : 'FAILED'}`);
    console.log(`Duration: ${report.totalDurationMs}ms`);
    console.log(`Passed: ${report.passedGates.join(', ') || 'none'}`);
    console.log(`Failed: ${report.failedGates.join(', ') || 'none'}`);
    console.log(`Skipped: ${report.skippedGates.join(', ') || 'none'}`);
    if (!report.ok) {
      for (const r of report.results.filter(r => !r.ok)) {
        console.log(`\n[${r.gate}] ${r.output}`);
      }
    }
  })();
}

module.exports = { verify, gateSyntax, gateLint, gateTest, gateBuild, gateArtifact, gateAcceptance };
