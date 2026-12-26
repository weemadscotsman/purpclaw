'use strict';

/**
 * lib/verification.js — Post-task spec verification
 *
 * Loads a task spec before execution, captures output after, compares
 * the two and reports diffs. Wired into agent-loop post-execution.
 *
 * Spec format (YAML or JSON):
 *   spec:
 *     description: "What the task should accomplish"
 *     expected_outputs:
 *       - path: "output.json"
 *         type: "file_exists" | "file_contains" | "file_matches"
 *         pattern: "..."        # for file_contains/matches
 *         json_schema: {...}    # for file_matches (JSON validation)
 *       - path: "stdout"
 *         contains: "..."
 *       - path: "stderr"
 *         contains: "..."
 *     exit_code:
 *       equals: 0
 *       or: [0, 1]   # acceptable exit codes
 *     duration_max_seconds: 300
 *     memory_max_mb: 512
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const PURP_DIR  = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const SPEC_DIR  = path.join(PURP_DIR, 'specs');
const RESULT_DIR = path.join(PURP_DIR, 'verification-results');

if (!fs.existsSync(SPEC_DIR))  fs.mkdirSync(SPEC_DIR,  { recursive: true });
if (!fs.existsSync(RESULT_DIR)) fs.mkdirSync(RESULT_DIR, { recursive: true });

// ── Spec Loading ─────────────────────────────────────────────────────────────

/**
 * Load a spec by name or by file path.
 * Supports: YAML (.yaml/.yml), JSON (.json), or inline JSON string.
 */
function loadSpec(specId) {
  // Direct file path
  if (fs.existsSync(specId)) {
    const content = fs.readFileSync(specId, 'utf8');
    return parseSpecContent(content, specId);
  }
  // Inline JSON
  try { return JSON.parse(specId); } catch { /* not JSON */ }

  // Look in SPEC_DIR
  const yamlPath = path.join(SPEC_DIR, `${specId}.yaml`);
  const ymlPath  = path.join(SPEC_DIR, `${specId}.yml`);
  const jsonPath = path.join(SPEC_DIR, `${specId}.json`);

  for (const p of [yamlPath, ymlPath, jsonPath]) {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf8');
      return parseSpecContent(content, p);
    }
  }

  throw new Error(`Verification spec not found: ${specId}`);
}

function parseSpecContent(content, source) {
  const ext = path.extname(source).toLowerCase();
  if (ext === '.yaml' || ext === '.yml') {
    // Simple YAML parser (no external dep)
    return parseYAML(content);
  }
  return JSON.parse(content);
}

// Minimal YAML parser for spec format
function parseYAML(content) {
  const lines = content.split('\n');
  const result = {};
  let section = null;

  for (const raw of lines) {
    const line = raw.replace(/\t/g, '  ');
    // Skip comments and blank lines
    if (line.startsWith('#') || !line.trim()) continue;

    // Top-level key: value
    const topMatch = line.match(/^(\w+):\s*(.*)$/);
    if (topMatch) {
      const [, key, val] = topMatch;
      if (!val.trim() || val.trim() === '') {
        section = key;
        result[key] = result[key] || {};
      } else {
        result[key] = yamlValue(val);
      }
      continue;
    }

    // Nested under a section
    const indent = line.match(/^(\s+)/)?.[1]?.length || 0;
    if (indent >= 2 && section) {
      const nested = line.trim().match(/^(\w+):\s*(.*)$/);
      if (nested) {
        const [, k, v] = nested;
        if (!Array.isArray(result[section])) {
          if (!result[section][k]) result[section][k] = v.trim() || {};
          else result[section][k] = yamlValue(v);
        }
      }
    }
  }
  return result;
}

function yamlValue(v) {
  v = v.trim();
  if (v === 'true')  return true;
  if (v === 'false') return false;
  if (v === 'null')  return null;
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return parseFloat(v);
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  return v;
}

// ── Verification ─────────────────────────────────────────────────────────────

/**
 * Verify actual outputs against a loaded spec.
 * @param {object} spec  - loaded spec
 * @param {object} actual - { stdout, stderr, returncode, files: {path: content}, durationMs, memoryMb }
 * @returns {{ passed: boolean, checks: CheckResult[] }}
 */
function verify(spec, actual) {
  const checks = [];

  // Exit code check
  if (spec.exit_code) {
    const allowed = Array.isArray(spec.exit_code.or) ? spec.exit_code.or : [spec.exit_code.equals];
    checks.push({
      name: 'exit_code',
      passed: allowed.includes(actual.returncode),
      expected: spec.exit_code,
      actual: actual.returncode,
    });
  }

  // Duration check
  if (spec.duration_max_seconds) {
    const maxMs = spec.duration_max_seconds * 1000;
    checks.push({
      name: 'duration',
      passed: actual.durationMs <= maxMs,
      expected: `<= ${spec.duration_max_seconds}s`,
      actual: `${(actual.durationMs / 1000).toFixed(2)}s`,
    });
  }

  // Memory check
  if (spec.memory_max_mb) {
    checks.push({
      name: 'memory',
      passed: actual.memoryMb <= spec.memory_max_mb,
      expected: `<= ${spec.memory_max_mb}MB`,
      actual: `${actual.memoryMb}MB`,
    });
  }

  // Output checks
  if (spec.expected_outputs) {
    for (const out of spec.expected_outputs) {
      if (out.path === 'stdout') {
        checks.push(checkOutput('stdout', out, actual.stdout || ''));
      } else if (out.path === 'stderr') {
        checks.push(checkOutput('stderr', out, actual.stderr || ''));
      } else {
        checks.push(checkFile(out, actual.files || {}));
      }
    }
  }

  const passed = checks.every(c => c.passed);
  return { passed, checks };
}

function checkOutput(name, spec, content) {
  if (spec.contains) {
    const passed = content.includes(spec.contains);
    return { name, passed, expected: `contains "${spec.contains}"`, actual: passed ? 'found' : 'not found' };
  }
  if (spec.matches) {
    const re = new RegExp(spec.matches);
    const match = content.match(re);
    return { name, passed: !!match, expected: `matches ${spec.matches}`, actual: match ? match[0].slice(0, 60) : 'no match' };
  }
  return { name, passed: false, expected: JSON.stringify(spec), actual: 'unknown check type' };
}

function checkFile(spec, files) {
  const content = files[spec.path];
  if (!content && spec.type !== 'file_missing') {
    return { name: `file:${spec.path}`, passed: false, expected: spec.type, actual: 'file not found' };
  }

  switch (spec.type) {
    case 'file_exists':
      return { name: `file:${spec.path}`, passed: true, expected: 'file_exists', actual: 'exists' };
    case 'file_missing':
      return { name: `file:${spec.path}`, passed: !content, expected: 'file_missing', actual: content ? 'exists' : 'absent' };
    case 'file_contains':
      return { name: `file:${spec.path}`, passed: content?.includes(spec.pattern),
        expected: `contains "${spec.pattern}"`, actual: content ? 'found' : 'missing' };
    case 'file_matches':
      try {
        const re = new RegExp(spec.pattern);
        return { name: `file:${spec.path}`, passed: !!re.test(content || ''),
          expected: `matches ${spec.pattern}`, actual: 'regex matched' };
      } catch (e) {
        return { name: `file:${spec.path}`, passed: false, expected: `valid regex`, actual: e.message };
      }
    case 'json_schema':
      try {
        const parsed = JSON.parse(content);
        const errors = validateJSONSchema(parsed, spec.json_schema);
        return { name: `file:${spec.path}`, passed: errors.length === 0,
          expected: 'valid JSON', actual: errors.length ? errors.join('; ') : 'valid' };
      } catch (e) {
        return { name: `file:${spec.path}`, passed: false, expected: 'valid JSON', actual: e.message };
      }
    default:
      return { name: `file:${spec.path}`, passed: false, expected: spec.type, actual: 'unknown type' };
  }
}

// Minimal JSON Schema validator (Draft-07 subset)
function validateJSONSchema(instance, schema, path = '') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.type) {
    const t = typeof instance;
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!expected.includes(t) && !(t === 'integer' && expected.includes('number'))) {
      errors.push(`${path}: expected ${schema.type}, got ${t}`);
      return errors;
    }
  }
  if (schema.required && Array.isArray(instance)) {
    schema.required.forEach(k => {
      if (!(k in instance)) errors.push(`${path}: missing required key "${k}"`);
    });
  }
  if (schema.properties && typeof instance === 'object' && !Array.isArray(instance)) {
    for (const [k, sub] of Object.entries(schema.properties)) {
      errors.push(...validateJSONSchema(instance[k], sub, path ? `${path}.${k}` : k));
    }
  }
  if (typeof schema.minLength === 'number' && typeof instance === 'string' && instance.length < schema.minLength) {
    errors.push(`${path}: string length ${instance.length} < minLength ${schema.minLength}`);
  }
  if (typeof schema.maxLength === 'number' && typeof instance === 'string' && instance.length > schema.maxLength) {
    errors.push(`${path}: string length ${instance.length} > maxLength ${schema.maxLength}`);
  }
  if (typeof schema.minimum === 'number' && typeof instance === 'number' && instance < schema.minimum) {
    errors.push(`${path}: ${instance} < minimum ${schema.minimum}`);
  }
  if (typeof schema.maximum === 'number' && typeof instance === 'number' && instance > schema.maximum) {
    errors.push(`${path}: ${instance} > maximum ${schema.maximum}`);
  }
  if (schema.pattern && typeof instance === 'string') {
    try {
      if (!new RegExp(schema.pattern).test(instance)) {
        errors.push(`${path}: string does not match pattern ${schema.pattern}`);
      }
    } catch {}
  }
  return errors;
}

// ── Result Persistence ───────────────────────────────────────────────────────

/**
 * Save a verification result to disk.
 */
function saveResult(runId, specId, result) {
  const file = path.join(RESULT_DIR, `${runId}.json`);
  const record = {
    runId, specId,
    timestamp: new Date().toISOString(),
    passed: result.passed,
    checks: result.checks,
    summary: {
      total: result.checks.length,
      passed: result.checks.filter(c => c.passed).length,
      failed: result.checks.filter(c => !c.passed).length,
    },
  };
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  return file;
}

/**
 * List recent verification results.
 */
function listResults(limit = 20) {
  const files = fs.readdirSync(RESULT_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => ({
      file: f,
      mtime: fs.statSync(path.join(RESULT_DIR, f)).mtime,
    }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);

  return files.map(({ file, mtime }) => {
    const content = JSON.parse(fs.readFileSync(path.join(RESULT_DIR, file), 'utf8'));
    return { runId: content.runId, specId: content.specId, passed: content.passed,
      timestamp: content.timestamp, checks: content.summary };
  });
}

/**
 * Run a task and verify it against a spec.
 * @param {string} specId - spec name or path
 * @param {Function} taskFn - async () => actual result
 */
async function runWithVerification(specId, taskFn) {
  const spec = loadSpec(specId);
  const runId = `${specId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const startTime = Date.now();

  let actual;
  try {
    actual = await taskFn();
    actual.durationMs = Date.now() - startTime;
  } catch (err) {
    actual = {
      returncode: -1,
      stdout: '',
      stderr: err.message,
      files: {},
      durationMs: Date.now() - startTime,
      error: err.message,
    };
  }

  const result = verify(spec, actual);
  const resultFile = saveResult(runId, specId, result);
  return { specId, runId, result, resultFile, actual };
}

// ── CLI helpers ─────────────────────────────────────────────────────────────

function formatResult(result) {
  const lines = [];
  for (const check of result.checks) {
    const icon = check.passed ? '✅' : '❌';
    lines.push(`  ${icon} ${check.name}: ${check.expected} → ${check.actual}`);
  }
  const passed = result.checks.filter(c => c.passed).length;
  const total  = result.checks.length;
  lines.push(`\n  ${passed}/${total} checks passed`);
  return lines.join('\n');
}

module.exports = {
  loadSpec,
  verify,
  saveResult,
  listResults,
  runWithVerification,
  formatResult,
  SPEC_DIR,
  RESULT_DIR,
};
