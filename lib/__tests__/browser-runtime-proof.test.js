'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browser = require('../browser-session');

test('local browser proof fails closed on captured runtime errors', () => {
  const failure = browser.localRuntimeFailure({
    url: 'http://127.0.0.1:7780/toy.html',
    runtimeErrors: [{ type: 'pageerror', message: "toy-inline.js:116 Unexpected token ','" }],
  });
  assert.match(failure, /local page runtime error/i);
  assert.match(failure, /Unexpected token/);

  const fileFailure = browser.localRuntimeFailure({
    url: 'file:///E:/god%20folder/02_ACTIVE_PROJECTS/PURPCLAW/toy.html',
    runtimeErrors: [{ type: 'pageerror', message: 'ReferenceError: spawnBurst is not defined' }],
  });
  assert.match(fileFailure, /spawnBurst is not defined/);
});

test('remote console noise and error-free local pages do not manufacture failure', () => {
  assert.equal(browser.localRuntimeFailure({
    url: 'https://example.com', runtimeErrors: [{ message: 'remote console noise' }],
  }), null);
  assert.equal(browser.localRuntimeFailure({
    url: 'http://localhost:7780/toy.html', runtimeErrors: [],
  }), null);
});

test('browser targets resolve local artifacts before guessing a web host', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-browser-target-'));
  try {
    const artifact = path.join(root, 'toy.html');
    fs.writeFileSync(artifact, '<h1>toy</h1>');
    assert.equal(browser.resolveTarget('toy.html', root), require('node:url').pathToFileURL(artifact).href);
    assert.equal(browser.resolveTarget('file:///toy.html', root), require('node:url').pathToFileURL(artifact).href);
    assert.equal(browser.resolveTarget('https://example.com', root), 'https://example.com');
    assert.equal(browser.resolveTarget('example.com', root), 'https://example.com');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
