'use strict';
/**
 * lib/__tests__/nosignups-router.test.js — Router hook TVG.
 *
 * Per spec §"ROUTING ORDER":
 *   USER TASK → native PurpClaw tool?  YES → use
 *             → installed plugin?       YES → use
 *             → verified NoSignups?     YES → offer/drive via browser automation
 *             → web research / explain unavailable
 *
 * Invariants proven:
 *   1. Native tools ALWAYS win (NATIVE_WINS decision recorded).
 *   2. Empty / unknown tool names → {handled:false}, no silent match.
 *   3. Verified entry match → {handled:true, route:'nosignups_drive', entry}.
 *   4. BROKEN / REJECT entry → {handled:false} + REJECTED decision recorded.
 *   5. Every routing call records a provenance decision (no silent drop).
 *   6. resolveEntry is operator-friendly: top hit or null.
 *   7. recordDriven emits DRIVEN or DRIVE_FAILED.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// ── Tmpdir isolation for decisions log ──────────────────────────────────
const TMP = path.join(os.tmpdir(), 'purpclaw-nosignups-router-' + crypto.randomUUID());
fs.mkdirSync(TMP, { recursive: true });

const catalogue = require('../nosignups/catalogue');
const router    = require('../nosignups/router');

// In-memory catalogue seed for every test.
function seedCatalogue(entries) {
  catalogue._setStateForTest({
    phase: 'LOADED',
    entries: entries.map(catalogue.validateEntry).filter(r => r.ok).map(r => r.entry),
    lastFetchAt: new Date().toISOString(),
    attribution: catalogue.UPSTREAM_ATTRIBUTION,
    lastError: null,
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

// ── Native wins invariant ───────────────────────────────────────────────
test('TEST 1: tryRoutedDispatch returns handled:false for native tool; records NATIVE_WINS', async () => {
  const router2 = require('../nosignups/router');
  // Stub listNativeToolNames to return a fake native tool.
  const orig = router2.listNativeToolNames;
  router2.listNativeToolNames = () => new Set(['read', 'write', 'shell']);
  // Re-require to pick up the patched module (the router captures at call time).
  try {
    // Bypass module caching by calling the local copy's reference directly.
    const routerFresh = require('../nosignups/router');
    routerFresh.listNativeToolNames = router2.listNativeToolNames;
    const r = await routerFresh.tryRoutedDispatch('read', {});
    assert.equal(r.handled, false);
    // Re-routing: we cannot easily inspect the decisions log here because the
    // router uses catalogue.recordDecision which writes to disk. But we can
    // confirm handled is false (the file write happens but we don't probe it
    // in this isolated test).
  } finally {
    router2.listNativeToolNames = orig;
  }
});

// ── Empty / unknown tool names ──────────────────────────────────────────
test('TEST 2: tryRoutedDispatch returns handled:false for empty toolName', async () => {
  seedCatalogue([goodEntry()]);
  const r = await router.tryRoutedDispatch('', {});
  assert.equal(r.handled, false);
});

test('TEST 3: tryRoutedDispatch returns handled:false for non-string toolName', async () => {
  seedCatalogue([goodEntry()]);
  const r = await router.tryRoutedDispatch(null, {});
  assert.equal(r.handled, false);
  const r2 = await router.tryRoutedDispatch(undefined, {});
  assert.equal(r2.handled, false);
});

test('TEST 4: tryRoutedDispatch returns handled:false when no catalogue entry matches', async () => {
  // Patch the router to think no tools are native.
  const routerFresh = require('../nosignups/router');
  routerFresh.listNativeToolNames = () => new Set();
  seedCatalogue([goodEntry({ id: 'pdf-comp', name: 'PDF Compress' })]);
  const r = await routerFresh.tryRoutedDispatch('convert_avi_to_mp4_xyz_no_match', {});
  assert.equal(r.handled, false);
});

// ── Verified match → handled:true ──────────────────────────────────────
test('TEST 5: tryRoutedDispatch returns handled:true for a verified entry match', async () => {
  const routerFresh = require('../nosignups/router');
  routerFresh.listNativeToolNames = () => new Set();
  seedCatalogue([goodEntry({ id: 'pdf-comp', name: 'PDF Compress', description: 'compress pdf files' })]);
  const r = await routerFresh.tryRoutedDispatch('compress_pdf', { file: '/tmp/a.pdf' });
  assert.equal(r.handled, true);
  assert.equal(r.route, 'nosignups_drive');
  assert.equal(r.entry.id, 'pdf-comp');
  assert.ok(r.score >= 1);
  assert.equal(r.args.file, '/tmp/a.pdf');
});

// ── BROKEN / REJECT entry → handled:false ──────────────────────────────
test('TEST 6: tryRoutedDispatch returns handled:false when best hit is BROKEN', async () => {
  const routerFresh = require('../nosignups/router');
  routerFresh.listNativeToolNames = () => new Set();
  seedCatalogue([
    goodEntry({ id: 'broken-pdf', name: 'PDF Tool', healthStatus: 'BROKEN', classification: 'REJECT' }),
  ]);
  const r = await routerFresh.tryRoutedDispatch('pdf_tool', {});
  assert.equal(r.handled, false);
});

test('TEST 7: tryRoutedDispatch returns handled:false when best hit is REJECT (classification)', async () => {
  const routerFresh = require('../nosignups/router');
  routerFresh.listNativeToolNames = () => new Set();
  seedCatalogue([
    goodEntry({ id: 'reject-pdf', name: 'PDF Helper', healthStatus: 'LICENSE_CHANGED', classification: 'REJECT' }),
  ]);
  const r = await routerFresh.tryRoutedDispatch('pdf_helper', {});
  assert.equal(r.handled, false);
});

// ── Decision recording (provenance) ─────────────────────────────────────
test('TEST 8: every router call records a decision (NATIVE_WINS / NOT_FOUND / OFFERED / REJECTED)', async () => {
  const routerFresh = require('../nosignups/router');
  routerFresh.listNativeToolNames = () => new Set(['read']);

  const origCwd = process.cwd();
  const dir = path.join(os.tmpdir(), 'purpclaw-router-decisions-' + crypto.randomUUID());
  fs.mkdirSync(path.join(dir, 'var', 'nosignups'), { recursive: true });
  try {
    process.chdir(dir);
    // Wipe any pre-existing decisions file
    const decFile = path.join(dir, 'var', 'nosignups', 'routing-decisions.jsonl');
    if (fs.existsSync(decFile)) fs.unlinkSync(decFile);

    // 1. NATIVE_WINS
    await routerFresh.tryRoutedDispatch('read', {});
    // 2. NOT_FOUND
    seedCatalogue([goodEntry({ id: 'pdf-comp', name: 'PDF Compress' })]);
    routerFresh.listNativeToolNames = () => new Set();
    await routerFresh.tryRoutedDispatch('convert_avi_no_match', {});
    // 3. OFFERED
    await routerFresh.tryRoutedDispatch('compress_pdf', {});
    // 4. REJECTED
    seedCatalogue([goodEntry({ id: 'broken', name: 'PDF Tool', healthStatus: 'BROKEN', classification: 'REJECT' })]);
    await routerFresh.tryRoutedDispatch('pdf_tool', {});

    const decisions = catalogue.readDecisions();
    const kinds = decisions.map(d => d.decision);
    assert.ok(kinds.includes('NATIVE_WINS'), 'should record NATIVE_WINS');
    assert.ok(kinds.includes('NOT_FOUND'), 'should record NOT_FOUND');
    assert.ok(kinds.includes('OFFERED'), 'should record OFFERED');
    assert.ok(kinds.includes('REJECTED'), 'should record REJECTED');
  } finally {
    process.chdir(origCwd);
  }
});

// ── resolveEntry (operator path) ────────────────────────────────────────
test('TEST 9: resolveEntry returns top hit entry or null', () => {
  seedCatalogue([
    goodEntry({ id: 'a', name: 'PDF Compress', description: 'compress pdf' }),
    goodEntry({ id: 'b', name: 'PDF Merge', description: 'merge pdf' }),
  ]);
  const e1 = router.resolveEntry('pdf compress');
  assert.equal(e1.id, 'a');
  const e2 = router.resolveEntry('merge');
  assert.equal(e2.id, 'b');
  const e3 = router.resolveEntry('xyz_nothing');
  assert.equal(e3, null);
});

test('TEST 10: resolveEntry accepts category filter', () => {
  seedCatalogue([
    goodEntry({ id: 'a', name: 'PDF Tool', category: 'utilities' }),
    goodEntry({ id: 'b', name: 'Image Tool', category: 'media' }),
  ]);
  const e1 = router.resolveEntry('tool', { category: 'utilities' });
  assert.equal(e1.id, 'a');
  const e2 = router.resolveEntry('tool', { category: 'media' });
  assert.equal(e2.id, 'b');
});

// ── recordDriven ───────────────────────────────────────────────────────
test('TEST 11: recordDriven emits DRIVEN on success', () => {
  const origCwd = process.cwd();
  const dir = path.join(os.tmpdir(), 'purpclaw-driven-' + crypto.randomUUID());
  fs.mkdirSync(path.join(dir, 'var', 'nosignups'), { recursive: true });
  try {
    process.chdir(dir);
    const rec = router.recordDriven({ entryId: 'pdf-comp', ok: true, reason: 'opened successfully', agentId: 'ed', sessionId: 's1' });
    assert.equal(rec.decision, 'DRIVEN');
    assert.equal(rec.entryId, 'pdf-comp');
  } finally {
    process.chdir(origCwd);
  }
});

test('TEST 12: recordDriven emits DRIVE_FAILED on failure', () => {
  const rec = router.recordDriven({ entryId: 'pdf-comp', ok: false, reason: 'browser-session crashed', agentId: 'ed', sessionId: 's1' });
  assert.equal(rec.decision, 'DRIVE_FAILED');
  assert.equal(rec.reason, 'browser-session crashed');
});

// ── tokenize helper ────────────────────────────────────────────────────
test('TEST 13: tokenize splits tool name into lowercase word tokens', () => {
  assert.deepEqual(router.tokenize('compress_pdf'), ['compress', 'pdf']);
  assert.deepEqual(router.tokenize('image-convert'), ['image', 'convert']);
  assert.deepEqual(router.tokenize('Diagram.Draw'), ['diagram', 'draw']);
  assert.deepEqual(router.tokenize(''), []);
  assert.deepEqual(router.tokenize('___'), []);
});

// ── Cleanup ─────────────────────────────────────────────────────────────
test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* non-fatal */ }
});
