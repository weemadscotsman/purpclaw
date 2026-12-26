'use strict';

/**
 * packages/__tests__/parity/run.js
 * Phase 10 item 17: Full end-to-end parity suite.
 * Run: node packages/__tests__/parity/run.js
 */

const path = require('path');
const fs   = require('fs');

const ROOT = path.resolve(__dirname, '..', '..', '..');

const C = { green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', reset: '\x1b[0m', bold: '\x1b[1m' };
const col = (c, s) => `${c}${s}${C.reset}`;

let passes = 0, failures = 0;
function pass(n)  { passes++;  console.log(`  ${col(C.green,'\u2713')} ${n}`); }
function fail(n, d) { failures++; console.log(`  ${col(C.red,'\u2717')} ${n}`); if(d) console.log(`    \u2192 ${d}`); }

function testPackagesLoad() {
  console.log(col(C.bold,'\n[T1] packages/'));
  const pkg = require('../../../packages');
  for (const n of ['task-schema','result-schema','context-spine','verification-core','memory-audit'])
    pkg.getShared(n) ? pass(`shared: ${n}`) : fail(`shared: ${n}`);
  for (const n of ['codex','claude','hermes','minimax'])
    pkg.getHarness(n) ? pass(`harness: ${n}`) : fail(`harness: ${n}`);
}

function testTaskSchema() {
  console.log(col(C.bold,'\n[T2] task-schema'));
  const ts = require('../../../packages/task-schema');
  try { const t = ts.validateTask({goal:'fix the bug'}); t&&t.goal==='fix the bug'?pass('goal-only accepted'):fail('goal-only'); }
  catch(e) { fail('goal-only', e.message.slice(0,80)); }
  try { ts.validateTask({}); fail('missing goal'); } catch { pass('rejects missing goal'); }
  try { const t=ts.normaliseTask('build auth'); t&&t.goal==='build auth'?pass('string normalises'):fail('string normalises'); } catch(e) { fail('string normalises',e.message.slice(0,80)); }
  try { const t=ts.validateTask({goal:'fix it now'}); t&&t.schema==='PURPCLAW_TASK_SCHEMA_v1'?pass('schema v1'):fail('schema v1'); } catch(e) { fail('schema v1',e.message.slice(0,80)); }
  ts.PURPOSE==='PURPCLAW_TASK_SCHEMA_v1'?pass('PURPOSE exported'):fail('PURPOSE', ts.PURPOSE);
  ts.isValidHarness('codex')===true&&!ts.isValidHarness('foo')?pass('isValidHarness'):fail('isValidHarness');
}

function testResultSchema() {
  console.log(col(C.bold,'\n[T3] result-schema'));
  const rs = require('../../../packages/result-schema');
  for (const s of ['passed','partial','blocked','failed','stopped'])
    rs.STATUSES.includes(s)?pass(`STATUSES: ${s}`):fail(`STATUSES: ${s}`);
  try {
    const r = rs.createResult({taskId:'tsk_t',goal:'test goal'},'codex');
    r&&r.taskId==='tsk_t'&&r.schema==='PURPCLAW_RESULT_SCHEMA_v1'?pass('createResult shape'):fail('createResult shape');
  } catch(e) { fail('createResult', e.message.slice(0,80)); }
  try { const r=rs.createResult({taskId:'tsk_p',goal:'p'},'claude'); rs.pass(r,'done'); r.status==='passed'?pass('pass()'):fail('pass()',r.status); } catch(e) { fail('pass()',e.message.slice(0,80)); }
  try { const r=rs.createResult({taskId:'tsk_f',goal:'f'},'hermes'); rs.fail(r,'err'); r.status==='failed'?pass('fail()'):fail('fail()',r.status); } catch(e) { fail('fail()',e.message.slice(0,80)); }
  try { const r=rs.createResult({taskId:'tsk_x',goal:'x'},'minimax'); rs.partial(r,'pt'); r.status==='partial'?pass('partial()'):fail('partial()',r.status); } catch(e) { fail('partial()',e.message.slice(0,80)); }
  try { const t={taskId:'tsk_v',goal:'v'}; const r=rs.validateResult(rs.createResult(t,'minimax')); r&&r.schema==='PURPCLAW_RESULT_SCHEMA_v1'?pass('validateResult'):fail('validateResult'); } catch(e) { fail('validateResult',e.message.slice(0,80)); }
}

function testContextSpine() {
  console.log(col(C.bold,'\n[T4] context-spine'));
  const cs = require('../../../packages/context-spine');
  try {
    const ctx = cs.assembleContext({taskId:'t',goal:'test',repoPath:ROOT},{root:ROOT,maxTokens:10000});
    ctx&&typeof ctx==='object'&&Array.isArray(ctx.items)?pass('assembleContext {items}'):fail('assembleContext');
  } catch(e) { fail('assembleContext', e.message.slice(0,80)); }
  try {
    const ctx = cs.assembleContext({taskId:'t',goal:'test',repoPath:ROOT},{root:ROOT,maxTokens:5000});
    const bad = (ctx.items||[]).filter(i=>!i.source);
    bad.length===0?pass('all items .source'):fail('all items .source', `${bad.length} missing`);
  } catch(e) { fail('source', e.message.slice(0,80)); }
  try {
    const ctx = cs.assembleContext({taskId:'t',goal:'test',repoPath:ROOT},{root:ROOT,maxTokens:5000});
    const md = cs.renderForLLM(ctx.items||[]);
    typeof md==='string'&&md.length>0?pass('renderForLLM'):fail('renderForLLM', `${typeof md} len=${md?md.length:'n/a'}`);
  } catch(e) { fail('renderForLLM', e.message.slice(0,80)); }
}

function testVerificationCore() {
  console.log(col(C.bold,'\n[T5] verification-core'));
  const vc = require('../../../packages/verification-core');
  try { const r=vc.runGates(ROOT,['syntax'],{}); typeof r==='object'&&typeof r.ok==='boolean'?pass('runGates'):fail('runGates'); } catch(e) { fail('runGates', e.message.slice(0,80)); }
  try { const g=vc.availableGates(); Array.isArray(g)&&g.includes('syntax')?pass('availableGates'):fail('availableGates'); } catch(e) { fail('availableGates', e.message.slice(0,80)); }
}

function testMemoryAudit() {
  console.log(col(C.bold,'\n[T6] memory-audit'));
  const ma = require('../../../packages/memory-audit');
  const testId = 'parity_' + Date.now();
  // Stores in .harness-audit/{id}.json
  const auditDir = path.join(ROOT, '.harness-audit');
  fs.mkdirSync(auditDir, {recursive:true});
  try {
    const rec = ma.startTask({taskId:testId, goal:'parity test', repoPath:ROOT}, 'codex');
    const taskFile = path.join(auditDir, rec.id + '.json');
    fs.existsSync(taskFile)?pass('startTask writes .json'):fail('startTask file', taskFile);
    ma.finishTask(rec.id, 'passed', 'parity done');
    const rec2 = JSON.parse(fs.readFileSync(taskFile,'utf8'));
    rec2.status==='passed'?pass('finishTask status'):fail('finishTask status', rec2.status);
  } catch(e) { fail('memory-audit', e.message.slice(0,100)); }
}

function testHarnessContracts() {
  console.log(col(C.bold,'\n[T7] Harness contracts'));
  const pkg = require('../../../packages');
  for (const n of ['codex','claude','hermes','minimax']) {
    const h = pkg.getHarness(n);
    if (!h) { fail(`harness ${n}`, 'null'); continue; }
    typeof h.HARNESS==='string'&&h.HARNESS===n?pass(`${n}: HARNESS="${n}"`):fail(`${n}: HARNESS="${n}"`, h.HARNESS);
    typeof h.run==='function'?pass(`${n}: run()`):fail(`${n}: run()`, typeof h.run);
  }
}

function testParityStatus() {
  console.log(col(C.bold,'\n[T8] parityStatus'));
  const pkg = require('../../../packages');
  const st = pkg.parityStatus();
  let ok=true;
  for (const g of ['gateA','gateB','gateC','gateD','gateE','gateF'])
    st[g]===true?pass(g+'=true'):(fail(g+'=true', st[g]+''), ok=false);
  if(ok) console.log('\n  '+col(C.green,'>>> All 6 gates PASSING <<<'));
}

function testRegistry() {
  console.log(col(C.bold,'\n[T9] Registry'));
  const pkg = require('../../../packages');
  for (const n of ['SHARED','HARNESSES','availableHarnesses','getHarness','hasHarness','getShared','parityStatus'])
    typeof pkg[n]!=='undefined'?pass(`exports.${n}`):fail(`exports.${n}`);
  pkg.availableHarnesses().length===4?pass('availableHarnesses=4'):fail('availableHarnesses=4', pkg.availableHarnesses().length);
}

console.log(col(C.bold+C.yellow,'\n\u2550\u2550\u2550\u2550\u2550  PURPCLAW HARNESS PARITY TEST SUITE  \u2550\u2550\u2550\u2550\u2550'));

testPackagesLoad();
testTaskSchema();
testResultSchema();
testContextSpine();
testVerificationCore();
testMemoryAudit();
testHarnessContracts();
testParityStatus();
testRegistry();

const bar = '\u2500'.repeat(50);
console.log(col(C.bold,`\n${bar}`));
console.log(`  ${col(C.green,passes)} passed  ${col(C.red,failures)} failed`);
console.log(col(C.bold,`${bar}`));

if (failures>0) { console.log(col(C.red,`\nPARITY SUITE: ${failures} FAILED`)); process.exit(1); }
else { console.log(col(C.green,'\nPARITY SUITE: ALL PASSED')); process.exit(0); }
