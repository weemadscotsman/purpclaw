'use strict';
// thinking-filter unit tests — split-tag, mismatched-close, reasoning isolation
const assert = require('assert');
const { createThinkingFilter } = require('../lib/thinking-filter');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS', name); pass++; }
  catch (e) { console.log('FAIL', name, '—', e.message); fail++; }
}

test('visible text passes through untouched', () => {
  const f = createThinkingFilter();
  const r1 = f.push('Hello ');
  const r2 = f.push('world');
  assert.strictEqual(r1.visible + r2.visible + f.flush(), 'Hello world');
});

test('<think>...</think> fully suppressed across split chunks', () => {
  const f = createThinkingFilter();
  let reasoning = 0; const g = createThinkingFilter(n => { reasoning += n || 0; });
  // use g for reasoning counting variant
  const parts = ['<thi', 'nk>secret chain</thi', 'nk>visible answer'];
  let out = '';
  for (const p of parts) out += f.push(p).visible;
  out += f.flush();
  assert.strictEqual(out, 'visible answer');
});

test('<thinking> closes only with </thinking>', () => {
  const f = createThinkingFilter();
  let out = '';
  out += f.push('<thinking>a</think>b</thinking>VISIBLE').visible;
  out += f.flush();
  assert.strictEqual(out, 'VISIBLE', 'cross-tag close must NOT exit thinking');
});

test('reasoning_content never emitted, counted separately', () => {
  const f = createThinkingFilter();
  let out = '';
  out += f.push('ok').visible;
  f.countReasoning(5000);
  out += f.flush();
  assert.strictEqual(out, 'ok');
  assert.strictEqual(f.counts.reasoningLength, 5000);
  assert.ok(f.counts.visibleContentLength === 2);
});

test('legitimate generic tags survive', () => {
  const f = createThinkingFilter();
  let out = '';
  out += f.push('use <div class="x"> and <think>no</think> done').visible;
  out += f.flush();
  assert.ok(out.includes('<div class="x">'));
  assert.ok(!out.includes('no'));
});

test('unterminated think at stream end: nothing leaks, flush safe', () => {
  const f = createThinkingFilter();
  let out = '';
  out += f.push('start <think>hidden forever').visible;
  out += f.flush();
  assert.strictEqual(out, 'start ');
  assert.ok(!out.includes('hidden'));
});

test('split tag held then released as visible', () => {
  const f = createThinkingFilter();
  let out = '';
  out += f.push('a < b and c > d').visible;   // '<' not a known open — must survive
  out += f.push('').visible;
  out += f.flush();
  assert.ok(out.includes('a < b'));
});

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
