'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDynamicSkillResult: normalize } = require('../dynamic-skill-result');

test('structured skill failures retain failure semantics and data', () => {
  for (const value of [{ ok: false }, { isError: true }, { success: false },
    { ok: true, error: 'write failed' }, { ok: 'true' }, { isError: 'false' }]) {
    const result = normalize(value);
    assert.equal(result.ok, false);
    assert.equal(result.isError, true);
    assert.ok(result.error);
  }
  assert.equal(normalize({ ok: false, artifact: 'x' }).artifact, 'x');
});

test('empty handler returns cannot become successful tool receipts', () => {
  for (const value of [undefined, null, '', '  ']) assert.equal(normalize(value).ok, false);
});

test('text and structured successes stay usable without object coercion', () => {
  assert.equal(normalize('hello').content[0].text, 'hello');
  const content = [{ type: 'text', text: 'measured result' }];
  assert.deepEqual(normalize({ content }).content, content);
  assert.equal(normalize({ content }).ok, true);
  assert.equal(normalize({ result: 42 }).content[0].text, '{"result":42}');
});
