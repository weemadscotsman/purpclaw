#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1:'));
process.chdir(root);

const checks = [];

function run(name, cmd, args, required = true) {
  const started = Date.now();
  const r = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32'
  });
  const passed = r.status === 0;
  checks.push({
    name,
    passed,
    required,
    status: r.status,
    durationMs: Date.now() - started,
    stdout: (r.stdout || '').slice(-12000),
    stderr: (r.stderr || '').slice(-12000)
  });
  return passed;
}

function assertFile(name, path) {
  const passed = existsSync(resolve(root, path));
  checks.push({ name, passed, required: true, detail: path });
  return passed;
}

assertFile('AGENTS constitution', 'AGENTS.md');
assertFile('integration manifest', 'PURPCLAW_INTEGRATION_MANIFEST.md');
assertFile('autonomous execution contract', 'AUTONOMOUS_EXECUTION_CONTRACT.md');
assertFile('control surface registry', 'registry/control-surfaces.json');
assertFile('driver SDK', 'src/sdk/driver.ts');
assertFile('control router', 'src/router/control-router.ts');
assertFile('test matrix', 'tests/control-surface-matrix.json');

run('TypeScript typecheck', 'npm', ['run', 'typecheck']);
run('Vitest suite', 'npm', ['test']);

const testText = [
  'tests/router.test.ts',
  'tests/verification.test.ts',
  'tests/process-and-checkpoint.test.ts',
  'tests/provider-independence.test.ts',
  'tests/chaos.test.ts'
].filter(p => existsSync(resolve(root, p)))
 .map(p => readFileSync(resolve(root, p), 'utf8'))
 .join('\n');

function contentCheck(name, regex) {
  const passed = regex.test(testText);
  checks.push({ name, passed, required: true });
}

contentCheck('NATIVE_PRIORITY', /prefers native CLI over MCP/i);
contentCheck('MCP_FALLBACK_ONLY', /only healthy capable surface|fallback.*MCP|MCP.*only/i);
contentCheck('PROCESS_OWNERSHIP', /reuses one healthy owned process/i);
contentCheck('CHECKPOINT_RESUME', /preserves operation lineage/i);
contentCheck('VERIFICATION_INTEGRITY', /behavioural verification fails/i);
contentCheck('PROVIDER_INDEPENDENCE', /provider independence|transport does not change/i);
contentCheck('CHAOS_SURVIVAL', /chaos survival|survives a native crash/i);

const requiredFailures = checks.filter(c => c.required && !c.passed);
const report = {
  schema: 'purpclaw.control-certification.v1',
  generatedAt: new Date().toISOString(),
  passed: requiredFailures.length === 0,
  checks,
  verdicts: {
    CONTROL_ROUTER: checks.some(c => c.name === 'control router' && c.passed) || !requiredFailures.some(c => /router/i.test(c.name)) ? 'PASS' : 'FAIL',
    NATIVE_PRIORITY: checks.find(c => c.name === 'NATIVE_PRIORITY')?.passed ? 'PASS' : 'FAIL',
    MCP_FALLBACK_ONLY: checks.find(c => c.name === 'MCP_FALLBACK_ONLY')?.passed ? 'PASS' : 'FAIL',
    PROCESS_OWNERSHIP: checks.find(c => c.name === 'PROCESS_OWNERSHIP')?.passed ? 'PASS' : 'FAIL',
    CHECKPOINT_RESUME: checks.find(c => c.name === 'CHECKPOINT_RESUME')?.passed ? 'PASS' : 'FAIL',
    VERIFICATION_INTEGRITY: checks.find(c => c.name === 'VERIFICATION_INTEGRITY')?.passed ? 'PASS' : 'FAIL',
    PROVIDER_INDEPENDENCE: checks.find(c => c.name === 'PROVIDER_INDEPENDENCE')?.passed ? 'PASS' : 'FAIL',
    CHAOS_SURVIVAL: checks.find(c => c.name === 'CHAOS_SURVIVAL')?.passed ? 'PASS' : 'FAIL'
  }
};

report.verdicts.PURPCLAW_CONTROL_PLANE = report.passed ? 'CERTIFIED' : 'NOT_CERTIFIED';

const out = resolve(root, 'artifacts/control-certification.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(report, null, 2));

for (const c of checks) {
  console.log(`${c.passed ? 'PASS' : 'FAIL'}  ${c.name}`);
}
console.log('');
for (const [k, v] of Object.entries(report.verdicts)) {
  console.log(`${k}: ${v}`);
}
console.log(`\nReport: ${out}`);

process.exit(report.passed ? 0 : 1);
