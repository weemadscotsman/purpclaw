'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tools = require('../tools');

test('write and edit receipts distinguish state changes from no-ops', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-tool-receipts-'));
  const file = path.join(dir, 'artifact.txt');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const firstWrite = await tools.invoke('write', { path: file, content: 'before' });
  assert.equal(firstWrite.ok, true);
  assert.equal(firstWrite.stateChanged, true);
  assert.equal(firstWrite.noOp, false);
  assert.notEqual(firstWrite.beforeHash, firstWrite.afterHash);

  const duplicateWrite = await tools.invoke('write', { path: file, content: 'before' });
  assert.equal(duplicateWrite.ok, true);
  assert.equal(duplicateWrite.stateChanged, false);
  assert.equal(duplicateWrite.noOp, true);
  assert.equal(duplicateWrite.beforeHash, duplicateWrite.afterHash);

  const noOpEdit = await tools.invoke('edit', {
    path: file, find: 'before', replace: 'before',
  });
  assert.equal(noOpEdit.ok, true);
  assert.equal(noOpEdit.stateChanged, false);
  assert.equal(noOpEdit.noOp, true);
  assert.equal(noOpEdit.beforeHash, noOpEdit.afterHash);

  const realEdit = await tools.invoke('edit', {
    path: file, find: 'before', replace: 'after',
  });
  assert.equal(realEdit.ok, true);
  assert.equal(realEdit.stateChanged, true);
  assert.equal(realEdit.noOp, false);
  assert.notEqual(realEdit.beforeHash, realEdit.afterHash);
  assert.equal(fs.readFileSync(file, 'utf8'), 'after');

  fs.writeFileSync(file, Array.from({ length: 250 }, (_, i) => `line-${i}`).join('\n'), 'utf8');
  const truncatedRead = await tools.invoke('read', { path: file, limit: 2 });
  const fullHash = require('crypto').createHash('sha256').update(fs.readFileSync(file, 'utf8')).digest('hex');
  assert.equal(truncatedRead.ok, true);
  assert.equal(truncatedRead.content, 'line-0\nline-1');
  assert.equal(truncatedRead.contentHash, fullHash);

  const missingFind = await tools.invoke('edit', {
    path: file, find: 'not-present', replace: 'never-written',
  });
  assert.equal(missingFind.ok, false);
  assert.match(missingFind.error, /find string not found/i);
  assert.equal(fs.readFileSync(file, 'utf8'), Array.from({ length: 250 }, (_, i) => `line-${i}`).join('\n'));
});
