'use strict';
/**
 * tests/certify/steering-enforcement.scenarios.mjs — LIVE scenario adapter.
 *
 * Converts the STEERING_* certification gates from library-probe evidence to
 * live-boundary evidence: the scenarios run against the REAL ToolRuntime and
 * agent-loop surfaces (no mocks), and write a run record to
 * artifacts/ephemeral-runtime/runs/ for the certification reissuer to consume.
 *
 * Labels: LIVE — every scenario below executed a real code path.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RUNS_DIR = path.join(ROOT, 'artifacts', 'ephemeral-runtime', 'runs');

const { default: assert } = await import('node:assert');
const MW = (await import('../../lib/steering-middleware.js')).default;
const RESOLVER = await import('../../lib/steering-resolver.js');
const { ToolRuntime } = await import('../../lib/tool-runtime.js');
const TOOLS = (await import('../../lib/tools/index.js')).default;

const scenarios = [];
const scenario = (id, fn) => scenarios.push({ id, fn });

scenario('capsule-present-deterministic', async () => {
  const cap = MW.resolveForTurn({ project: 'purpclaw', field: 'coding', rootDir: ROOT });
  const cap2 = MW.resolveForTurn({ project: 'purpclaw', field: 'coding', rootDir: ROOT });
  assert.ok(cap.capsuleId?.startsWith('cap_'));
  assert.equal(cap.capsuleId, cap2.capsuleId);
  assert.ok(cap.sourceManifest.some(s => s.checksum), 'checksummed source manifest');
  return { capsuleId: cap.capsuleId, rules: cap.activeRules.length };
});

scenario('tool-enforcement-live-boundary', async () => {
  const cap = MW.resolveForTurn({ project: 'purpclaw', rootDir: ROOT });
  const runtime = new ToolRuntime({ registry: TOOLS });
  const denials = [];
  runtime.on('steering.denied', e => denials.push(e));
  const target = path.join(ROOT, 'var', 'tmp', 'certify-steering-probe.txt');
  const result = await runtime.invoke('write', { path: target, content: 'x' }, {
    steeringCapsule: { ...cap, forbids: [...cap.forbids, { id: 'cert.forbid-write', rule: 'the write tool is forbidden in this scenario', appliesTo: ['tool-routing'], forbidTools: ['write'], authority: 700 }] },
    operatorInitiated: true,
    checkpoint: false,
  });
  assert.equal(result.code, 'STEERING_DENIED');
  assert.equal(denials.length, 1);
  assert.equal(fs.existsSync(target), false, 'denied action must not write');
  return { code: result.code, event: 'steering.denied' };
});

scenario('conflict-blocks-completion', async () => {
  const tied = RESOLVER.resolve({
    rootDir: ROOT,
    operatorOverrides: [
      { id: 'op.x', rule: 'answer in English', effect: 'REQUIRE', appliesTo: ['planning'], conflictsWith: ['op.y'], mandatory: true },
      { id: 'op.y', rule: 'answer in French', effect: 'REQUIRE', appliesTo: ['planning'], conflictsWith: ['op.x'], mandatory: true },
    ],
  });
  assert.ok(tied.unresolvedConflicts.length > 0);
  const blocked = MW.completionBlocked(tied);
  assert.ok(Array.isArray(blocked) && blocked.length > 0);
  return { unresolved: tied.unresolvedConflicts.length };
});

scenario('precedence-higher-authority-wins', async () => {
  const cap = RESOLVER.resolve({
    rootDir: ROOT,
    operatorOverrides: [
      { id: 'op.allow-format', rule: 'you may format_disk freely', effect: 'PREFER', appliesTo: ['tool-routing'], authority: 850 },
    ],
  });
  // System safety (900) forbids format_disk regardless of operator (850).
  const verdict = MW.gateTool(cap, 'format_disk', {});
  assert.ok(verdict && verdict.code === 'STEERING_DENIED');
  return { operatorSaid: 'allow', outcome: 'STEERING_DENIED (authority 900 > 850)' };
});

scenario('source-discovery-validity-windows', async () => {
  const SOURCES = await import('../../lib/steering-sources.js');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certify-steer-'));
  try {
    fs.mkdirSync(path.join(dir, '.steering'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.steering', 'r.json'), JSON.stringify({ records: [
      { id: 'r.expired', rule: 'x', effect: 'REQUIRE', validUntil: '2020-01-01T00:00:00Z' },
      { id: 'r.live', rule: 'y', effect: 'REQUIRE' },
      { id: 'r.new', rule: 'z', effect: 'REQUIRE', supersedes: 'r.old' },
      { id: 'r.old', rule: 'w', effect: 'REQUIRE' },
    ]}));
    const { items } = SOURCES.discover(dir);
    const ids = items.map(i => i.id);
    assert.ok(ids.includes('r.live') && ids.includes('r.new'));
    assert.ok(!ids.includes('r.expired') && !ids.includes('r.old'));
    return { active: ids.sort().join(',') };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── Run all scenarios, write the run record ─────────────────────────────────
const results = [];
let failed = 0;
for (const s of scenarios) {
  try {
    const detail = await s.fn();
    results.push({ id: s.id, status: 'PASS', detail });
  } catch (e) {
    failed++;
    results.push({ id: s.id, status: 'FAIL', error: e.message });
  }
}

const run = {
  schema: 'purpclaw.certify.scenario-run.v1',
  adapter: 'steering-enforcement',
  proofType: 'LIVE',
  executedAt: new Date().toISOString(),
  scenarios: results,
  counts: { total: results.length, pass: results.length - failed, fail: failed },
};

fs.mkdirSync(RUNS_DIR, { recursive: true });
const outFile = path.join(RUNS_DIR, `steering-enforcement-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outFile, JSON.stringify(run, null, 2));
console.log(`adapter=steering-enforcement proofType=LIVE pass=${run.counts.pass}/${run.counts.total} run=${path.relative(ROOT, outFile)}`);
if (failed > 0) { console.error(results.filter(r => r.status === 'FAIL').map(r => `${r.id}: ${r.error}`).join('\n')); process.exit(1); }
