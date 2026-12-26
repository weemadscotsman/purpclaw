'use strict';
/**
 * lib/__tests__/nosignups-drive.test.js — driveTool TVG.
 *
 * Per spec §"ROUTING ORDER" — when the router offers a verified NoSignups
 * candidate, the runtime drives it via existing browser-session primitives.
 *
 * Invariants proven:
 *   1. driveTool requires entryId.
 *   2. Unknown entryId → {ok:false, reason}.
 *   3. BROKEN / REJECT / non-VERIFIED / non-browserDrivable entries → refuse.
 *   4. Empty / malformed actions → refuse.
 *   5. driveTool composes browser-session.open/click/type/wait/screenshot/evaluate
 *      in declared order via a mock; captured screenshot + observed state
 *      propagate to the result.
 *   6. Default action sequence (open+observe) is applied when actions[] empty.
 *   7. validateHealthEntry mirrors the spec's classification law.
 *   8. runAction handles unknown action kind gracefully.
 *   9. observePage returns browser-session.observe payload.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TMP = path.join(os.tmpdir(), 'purpclaw-nosignups-drive-' + crypto.randomUUID());
fs.mkdirSync(TMP, { recursive: true });

const catalogue = require('../nosignups/catalogue');
const drive     = require('../nosignups/drive');

function seed(entries) {
  catalogue._setStateForTest({
    phase: 'LOADED',
    entries: entries.map(catalogue.validateEntry).filter(r => r.ok).map(r => r.entry),
    lastFetchAt: new Date().toISOString(),
    attribution: 'test',
  });
}

function goodEntry(over = {}) {
  return {
    id: 'e-' + Math.random().toString(36).slice(2, 8),
    name: 'PDF Compress',
    description: 'compress pdf files',
    category: 'utilities',
    tags: ['pdf', 'compress'],
    sourceRepo: 'https://github.com/example/pdfcomp',
    liveUrl: 'https://example.com/pdfcomp',
    license: 'MIT',
    noSignupVerified: true,
    browserDrivable: true,
    localCapable: false,
    nativeCandidate: false,
    healthStatus: 'VERIFIED',
    ...over,
  };
}

// Mock browser session — tracks calls in order.
function makeMockBrowser() {
  const calls = [];
  return {
    calls,
    async open(url)        { calls.push(['open', url]); return { ok: true, url }; },
    async click(selector)  { calls.push(['click', selector]); return { ok: true }; },
    async type(selector, text) { calls.push(['type', selector, text]); return { ok: true }; },
    async waitForSelector(selector, ms) { calls.push(['wait', selector, ms]); return { ok: true }; },
    async screenshot(opts) { const p = path.join(os.tmpdir(), 'mock-shot-' + Date.now() + '.png'); calls.push(['screenshot', opts, p]); return { ok: true, path: p }; },
    async evaluate(expr)   { calls.push(['evaluate', expr]); return { ok: true, result: 42 }; },
    async observe()        { calls.push(['observe']); return { ok: true, url: 'https://example.com', title: 'Mock' }; },
  };
}

// ── Argument validation ─────────────────────────────────────────────────
test('TEST 1: driveTool refuses missing entryId', async () => {
  const r = await drive.driveTool({});
  assert.equal(r.ok, false);
  assert.match(r.reason, /entryId/);
});

test('TEST 2: driveTool refuses non-string entryId', async () => {
  const r = await drive.driveTool({ entryId: 42 });
  assert.equal(r.ok, false);
});

test('TEST 3: driveTool refuses unknown entryId', async () => {
  seed([goodEntry({ id: 'real' })]);
  const r = await drive.driveTool({ entryId: 'phantom' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no such entry/);
});

// ── Health / classification gates ───────────────────────────────────────
test('TEST 4: driveTool refuses BROKEN entry', async () => {
  seed([goodEntry({ id: 'broken', healthStatus: 'BROKEN', classification: 'REJECT' })]);
  const r = await drive.driveTool({ entryId: 'broken' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /BROKEN/);
});

test('TEST 5: driveTool refuses REJECT entry', async () => {
  seed([goodEntry({ id: 'rej', healthStatus: 'LICENSE_CHANGED', classification: 'REJECT' })]);
  const r = await drive.driveTool({ entryId: 'rej' });
  assert.equal(r.ok, false);
});

test('TEST 6: driveTool refuses non-browserDrivable entry', async () => {
  seed([goodEntry({ id: 'no-brow', browserDrivable: false })]);
  const r = await drive.driveTool({ entryId: 'no-brow' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not browser-drivable/);
});

test('TEST 7: driveTool refuses entry whose liveUrl is missing or non-http', async () => {
  seed([goodEntry({ id: 'no-url', liveUrl: '   ' })]);
  const r = await drive.driveTool({ entryId: 'no-url' });
  assert.equal(r.ok, false);

  seed([goodEntry({ id: 'file-url', liveUrl: 'file:///etc/passwd' })]);
  const r2 = await drive.driveTool({ entryId: 'file-url' });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /not http/);
});

// ── Action validation ───────────────────────────────────────────────────
test('TEST 8: driveTool refuses malformed actions array', async () => {
  seed([goodEntry({ id: 'ok' })]);
  const r1 = await drive.driveTool({ entryId: 'ok', actions: 'not an array' });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /actions must be an array/);

  const r2 = await drive.driveTool({ entryId: 'ok', actions: [{ kind: 'click' }] });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /selector/);

  const r3 = await drive.driveTool({ entryId: 'ok', actions: [{ kind: 'unknown-kind' }] });
  assert.equal(r3.ok, false);
  assert.match(r3.reason, /unknown kind/);
});

// ── Successful drive via mock browser ───────────────────────────────────
test('TEST 9: driveTool runs default action sequence open + observe when actions[] empty', async () => {
  seed([goodEntry({ id: 'ok' })]);
  const browser = makeMockBrowser();
  globalThis.__NOSIGNUPS_BROWSER__ = browser;
  try {
    const r = await drive.driveTool({ entryId: 'ok' });
    assert.equal(r.ok, true);
    assert.equal(r.entryId, 'ok');
    assert.equal(r.actionsRun, 2);
    // Open came first, observe second.
    assert.equal(browser.calls[0][0], 'open');
    assert.equal(browser.calls[0][1], 'https://example.com/pdfcomp');
    assert.equal(browser.calls[1][0], 'observe');
    // Observed state was captured.
    assert.ok(r.observedState);
    assert.equal(r.observedState.url, 'https://example.com');
  } finally {
    delete globalThis.__NOSIGNUPS_BROWSER__;
  }
});

test('TEST 10: driveTool runs declared action sequence in order (open → click → type → wait → screenshot)', async () => {
  seed([goodEntry({ id: 'flow' })]);
  const browser = makeMockBrowser();
  globalThis.__NOSIGNUPS_BROWSER__ = browser;
  try {
    const r = await drive.driveTool({
      entryId: 'flow',
      actions: [
        { kind: 'open', url: 'https://example.com/flow' },
        { kind: 'click', selector: '#btn' },
        { kind: 'type', selector: 'input[name=file]', text: 'a.pdf' },
        { kind: 'wait', selector: '#result', timeout: 2000 },
        { kind: 'screenshot', name: 'result.png' },
      ],
    });
    assert.equal(r.ok, true);
    assert.equal(r.actionsRun, 5);
    assert.deepEqual(
      browser.calls.map(c => c[0]),
      ['open', 'click', 'type', 'wait', 'screenshot']
    );
    // Screenshot path captured.
    assert.ok(r.screenshotPath);
    assert.match(r.screenshotPath, /\.png$/);
  } finally {
    delete globalThis.__NOSIGNUPS_BROWSER__;
  }
});

test('TEST 11: driveTool surfaces failure from a primitive', async () => {
  seed([goodEntry({ id: 'fail' })]);
  globalThis.__NOSIGNUPS_BROWSER__ = {
    async open(url) { return { ok: true, url }; },
    async click(sel) { return { ok: false, error: 'element not found' }; },
  };
  try {
    const r = await drive.driveTool({
      entryId: 'fail',
      actions: [{ kind: 'open', url: 'https://example.com' }, { kind: 'click', selector: '#missing' }],
    });
    assert.equal(r.ok, false);
    assert.match(r.reason, /action #1 \(click\) failed/);
    assert.equal(r.actionsRun, 1);
  } finally {
    delete globalThis.__NOSIGNUPS_BROWSER__;
  }
});

test('TEST 12: driveTool fails closed when browser-session is unavailable', async () => {
  seed([goodEntry({ id: 'no-br' })]);
  globalThis.__NOSIGNUPS_BROWSER__ = null;
  const r = await drive.driveTool({ entryId: 'no-br' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /browser-session unavailable/);
});

// ── evaluate / wait fallback / observe ──────────────────────────────────
test('TEST 13: runAction falls back to a sleep when waitForSelector is absent', async () => {
  const browser = { async open() { return { ok: true }; } };
  const r = await drive.runAction(browser, { kind: 'wait', selector: '#x', timeout: 5 }, null);
  assert.equal(r.ok, true);
  assert.match(r.detail, /fallback sleep/);
});

test('TEST 14: runAction rejects unknown action kind', async () => {
  const r = await drive.runAction({}, { kind: 'teleport' }, null);
  assert.equal(r.ok, false);
  assert.match(r.reason, /unsupported action/);
});

test('TEST 15: observePage returns browser observe payload', async () => {
  globalThis.__NOSIGNUPS_BROWSER__ = {
    async observe() { return { ok: true, url: 'https://example.com', title: 'Hello' }; },
  };
  try {
    const r = await drive.observePage();
    assert.equal(r.ok, true);
    assert.equal(r.observedState.title, 'Hello');
  } finally {
    delete globalThis.__NOSIGNUPS_BROWSER__;
  }
});

// ── validateHealthEntry direct ──────────────────────────────────────────
test('TEST 16: validateHealthEntry rejects null', () => {
  assert.equal(drive.validateHealthEntry(null).ok, false);
});

test('TEST 17: validateHealthEntry accepts a fully verified entry', () => {
  assert.equal(drive.validateHealthEntry(goodEntry({ id: 'v' })).ok, true);
});

// ── ALLOWED_ACTIONS exported ────────────────────────────────────────────
test('TEST 18: ALLOWED_ACTIONS covers open/click/type/wait/screenshot/evaluate', () => {
  for (const k of ['open', 'click', 'type', 'wait', 'screenshot', 'evaluate']) {
    assert.ok(drive.ALLOWED_ACTIONS.includes(k), `must include ${k}`);
  }
});

// ── Cleanup ─────────────────────────────────────────────────────────────
test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* non-fatal */ }
});
