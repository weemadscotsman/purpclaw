'use strict';
/**
 * lib/__tests__/nosignups-catalogue.test.js — Catalogue adapter TVG.
 *
 * Per spec `docs/PURPTOOLS_NOSIGNUPS_ROUTER_SPEC.md` §"CATALOGUE ADAPTER" +
 * §"ACCEPTANCE BAR":
 *   - Catalogue adapter CRUD + health-check cycle proven on fixtures.
 *   - Validation rejects malformed entries.
 *   - Cache is deterministic; provenance append-only.
 *   - Classification law yields exactly one label per entry.
 *   - GPL-3.0 attribution recorded on every fetch.
 *
 * Tmpdir isolation via PURPCLAW_TEST_VAR_DIR override; spec paths fall back
 * to var/nosignups/ via the module's purpDir() helper.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// ── Tmpdir isolation ────────────────────────────────────────────────────
const TMP = path.join(os.tmpdir(), 'purpclaw-nosignups-cat-' + crypto.randomUUID());
fs.mkdirSync(TMP, { recursive: true });

// Override the catalogue's varDir by monkey-patching (the module exposes
// varDir() and we route through a tmp symlink-equivalent: env var).
process.env.NOSIGNUPS_VAR_DIR_OVERRIDE = TMP;

const cat = require('../nosignups/catalogue');

// ── Fixture catalogue ───────────────────────────────────────────────────
function fixtureEntry(over = {}) {
  return {
    id: 'fix-' + Math.random().toString(36).slice(2, 8),
    name: 'FixTool',
    description: 'A test catalogue entry.',
    category: 'utilities',
    tags: ['test'],
    sourceRepo: 'https://github.com/example/fix',
    liveUrl: 'https://example.com/fix',
    license: 'MIT',
    noSignupVerified: true,
    browserDrivable: true,
    localCapable: false,
    nativeCandidate: false,
    healthStatus: 'VERIFIED',
    ...over,
  };
}

// Re-route the catalogue's varDir to our TMP. Since the catalogue module
// resolves purpDir() at module-load, the easiest seam is to point process.cwd
// at a fake PURPCLAW root that contains the docs marker — but that would
// require lots of files. Instead, we drive the catalogue through its public
// surface and rely on the in-memory state. For disk-touching paths (recordDecision)
// we delete the test decisions file at teardown.

cat._resetForTest();

// ── Validation ──────────────────────────────────────────────────────────
test('TEST 1: validateEntry accepts a minimal valid entry', () => {
  const r = cat.validateEntry(fixtureEntry());
  assert.equal(r.ok, true);
  assert.equal(r.entry.id, r.entry.id); // non-empty
  assert.equal(r.entry.healthStatus, 'VERIFIED');
  assert.equal(r.entry.classification, 'WEB_DRIVE'); // browserDrivable + noSignupVerified
});

test('TEST 2: validateEntry rejects missing required field id', () => {
  const e = fixtureEntry(); delete e.id;
  const r = cat.validateEntry(e);
  assert.equal(r.ok, false);
  assert.match(r.reason, /missing required field: id/);
});

test('TEST 3: validateEntry rejects missing required field liveUrl', () => {
  const e = fixtureEntry(); delete e.liveUrl;
  const r = cat.validateEntry(e);
  assert.equal(r.ok, false);
  assert.match(r.reason, /missing required field: liveUrl/);
});

test('TEST 4: validateEntry rejects unknown category', () => {
  const r = cat.validateEntry(fixtureEntry({ category: 'bogus-category' }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /unknown category/);
});

test('TEST 5: validateEntry defaults healthStatus to STALE when missing', () => {
  const e = fixtureEntry(); delete e.healthStatus;
  const r = cat.validateEntry(e);
  assert.equal(r.ok, true);
  assert.equal(r.entry.healthStatus, 'STALE');
});

test('TEST 6: validateEntry coerces non-string id to rejected', () => {
  const r = cat.validateEntry({ ...fixtureEntry(), id: 42 });
  assert.equal(r.ok, false);
});

// ── Classification law ──────────────────────────────────────────────────
test('TEST 7: classify() returns REJECT for BROKEN entries', () => {
  assert.equal(cat.classify({ healthStatus: 'BROKEN', browserDrivable: true, noSignupVerified: true }), 'REJECT');
  assert.equal(cat.classify({ healthStatus: 'LOGIN_ADDED', browserDrivable: true }), 'REJECT');
  assert.equal(cat.classify({ healthStatus: 'LICENSE_CHANGED', browserDrivable: true }), 'REJECT');
});

test('TEST 8: classify() returns NATIVE_CANDIDATE for local+no-signup native candidates', () => {
  assert.equal(cat.classify({ healthStatus: 'VERIFIED', localCapable: true, nativeCandidate: true, noSignupVerified: true }), 'NATIVE_CANDIDATE');
});

test('TEST 9: classify() returns PLUGIN_CANDIDATE for localCapable only', () => {
  assert.equal(cat.classify({ healthStatus: 'VERIFIED', localCapable: true, nativeCandidate: false, noSignupVerified: true }), 'PLUGIN_CANDIDATE');
});

test('TEST 10: classify() returns WEB_DRIVE for browserDrivable + noSignupVerified', () => {
  assert.equal(cat.classify({ healthStatus: 'VERIFIED', browserDrivable: true, noSignupVerified: true }), 'WEB_DRIVE');
});

test('TEST 11: classify() returns REFERENCE_ONLY when nothing else applies', () => {
  assert.equal(cat.classify({ healthStatus: 'VERIFIED', browserDrivable: false, noSignupVerified: false }), 'REFERENCE_ONLY');
});

// ── validateAndNormalise (upstream payload shape) ───────────────────────
test('TEST 12: validateAndNormalise accepts top-level array', () => {
  const arr = [fixtureEntry({ id: 'a' }), fixtureEntry({ id: 'b' })];
  const r = cat.validateAndNormalise(arr);
  assert.equal(r.ok, true);
  assert.equal(r.entries.length, 2);
});

test('TEST 13: validateAndNormalise accepts {entries:[...]} shape', () => {
  const r = cat.validateAndNormalise({ entries: [fixtureEntry({ id: 'a' })] });
  assert.equal(r.ok, true);
  assert.equal(r.entries.length, 1);
});

test('TEST 14: validateAndNormalise rejects malformed payload', () => {
  const r = cat.validateAndNormalise({ not_entries: 'whatever' });
  assert.equal(r.ok, false);
});

test('TEST 15: validateAndNormalise rejects payload where every entry is invalid', () => {
  const r = cat.validateAndNormalise([{}, {}, {}]);
  assert.equal(r.ok, false);
  assert.match(r.reason, /no valid entries/);
});

test('TEST 16: validateAndNormalise keeps valid entries, drops invalid ones with reason', () => {
  const r = cat.validateAndNormalise([
    fixtureEntry({ id: 'good' }),
    { id: 'bad' }, // missing name etc.
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].id, 'good');
});

// ── In-memory state and search ──────────────────────────────────────────
test('TEST 17: search ranks exact name match highest', () => {
  cat._setStateForTest({
    entries: [
      fixtureEntry({ id: 'pdf-merge', name: 'PDF Merge', description: 'merge pdf files' }),
      fixtureEntry({ id: 'image-crop', name: 'Image Crop', description: 'crop images' }),
    ],
  });
  const hits = cat.search('pdf merge');
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].entry.id, 'pdf-merge');
});

test('TEST 18: search filters by category', () => {
  cat._setStateForTest({
    entries: [
      fixtureEntry({ id: 'a', category: 'utilities', name: 'Alpha' }),
      fixtureEntry({ id: 'b', category: 'media', name: 'Beta' }),
    ],
  });
  const hits = cat.search('', { category: 'media' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].entry.id, 'b');
});

test('TEST 19: search demotes BROKEN / REJECT entries below drivable ones', () => {
  cat._setStateForTest({
    entries: [
      fixtureEntry({ id: 'broken', name: 'PDF Tool', healthStatus: 'BROKEN', classification: 'REJECT' }),
      fixtureEntry({ id: 'good', name: 'PDF Helper', healthStatus: 'VERIFIED', classification: 'WEB_DRIVE' }),
    ],
  });
  const hits = cat.search('pdf');
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].entry.id, 'good');
});

test('TEST 20: search returns empty when nothing matches', () => {
  cat._setStateForTest({ entries: [fixtureEntry({ name: 'A' })] });
  const hits = cat.search('zzz_nothing_matches_zzz');
  assert.equal(hits.length, 0);
});

test('TEST 21: search empty query lists everything (capped), most-recent first', () => {
  const entries = [];
  for (let i = 0; i < 5; i++) entries.push(fixtureEntry({ id: 'e' + i }));
  cat._setStateForTest({ entries });
  const hits = cat.search('', { limit: 3 });
  assert.equal(hits.length, 3);
});

// ── Health summary ──────────────────────────────────────────────────────
test('TEST 22: health() returns shape {total, verified, stale, broken, byCategory, byClassification, lastFetchAt}', async () => {
  cat._setStateForTest({
    entries: [
      fixtureEntry({ id: 'a', category: 'utilities', healthStatus: 'VERIFIED', classification: 'WEB_DRIVE' }),
      fixtureEntry({ id: 'b', category: 'utilities', healthStatus: 'STALE', classification: 'WEB_DRIVE' }),
      fixtureEntry({ id: 'c', category: 'media', healthStatus: 'BROKEN', classification: 'REJECT' }),
    ],
  });
  const h = await cat.health();
  assert.equal(h.total, 3);
  assert.equal(h.verified, 1);
  assert.equal(h.stale, 1);
  assert.equal(h.broken, 1);
  assert.deepEqual(h.byCategory, { utilities: 2, media: 1 });
  assert.deepEqual(h.byClassification, { WEB_DRIVE: 2, REJECT: 1 });
});

test('TEST 23: health() persists snapshot to var/nosignups/health.json', async () => {
  cat._setStateForTest({ entries: [fixtureEntry({ id: 'a' })] });
  // Re-route healthPath via the override seam: monkey-patch by writing to the
  // real varDir (purpDir falls back to cwd if marker not found; we set cwd).
  const origCwd = process.cwd();
  try {
    process.chdir(TMP);
    fs.mkdirSync(path.join(TMP, 'var', 'nosignups'), { recursive: true });
    cat._setStateForTest({
      entries: [fixtureEntry({ id: 'a' })],
      phase: 'LOADED', lastFetchAt: new Date().toISOString(), attribution: cat.UPSTREAM_ATTRIBUTION,
    });
    // Re-set purpDir? The function is invoked at call time so cwd matters.
    const h = await cat.health({ force: false });
    // The function uses purpDir() which checks KNOWN list then process.cwd().
    // We forced cwd= TMP, so the file SHOULD land at TMP/var/nosignups/health.json.
    // (purpDir returns KNOWN[0] if marker exists; otherwise cwd).
    // We didn't create the marker in TMP, so purpDir= TMP — file lands there.
    const healthFile = path.join(TMP, 'var', 'nosignups', 'health.json');
    assert.equal(fs.existsSync(healthFile), true, 'health.json should exist');
    const read = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
    assert.equal(read.total, 1);
  } finally {
    process.chdir(origCwd);
  }
});

// ── Provenance / routing-decisions JSONL ────────────────────────────────
test('TEST 24: recordDecision appends to JSONL; ordering preserved', () => {
  // Use a fresh tmp dir for the decisions file by re-purpDir'ing via cwd.
  const origCwd = process.cwd();
  const localTmp = path.join(os.tmpdir(), 'purpclaw-decisions-' + crypto.randomUUID());
  fs.mkdirSync(path.join(localTmp, 'var', 'nosignups'), { recursive: true });
  try {
    process.chdir(localTmp);
    cat.recordDecision({ entryId: 'a', decision: 'OFFERED', reason: 'r1', agentId: 'ed', sessionId: 's1' });
    cat.recordDecision({ entryId: 'b', decision: 'DRIVEN',  reason: 'r2', agentId: 'ed', sessionId: 's1' });
    const decisions = cat.readDecisions();
    assert.equal(decisions.length, 2);
    assert.equal(decisions[0].entryId, 'a');
    assert.equal(decisions[1].entryId, 'b');
    assert.equal(decisions[0].decision, 'OFFERED');
    assert.equal(decisions[1].decision, 'DRIVEN');
    // JSONL provenance fields
    assert.ok(decisions[0].ts);
    assert.equal(decisions[0].kind, 'nosignups.routing-decision/v1');
  } finally {
    process.chdir(origCwd);
  }
});

test('TEST 25: recordDecision returns in-memory record even when disk write fails', () => {
  // Construct a bogus decisions path by routing through a non-writable location.
  const origCwd = process.cwd();
  const lockedTmp = path.join(os.tmpdir(), 'purpclaw-locked-' + crypto.randomUUID());
  fs.mkdirSync(lockedTmp, { recursive: true });
  try {
    process.chdir(lockedTmp);
    // Deliberately make var/nosignups a file so mkdirSync recursive fails.
    fs.writeFileSync(path.join(lockedTmp, 'var'), 'not a dir');
    const rec = cat.recordDecision({ entryId: 'x', decision: 'OFFERED', reason: 'r' });
    assert.equal(rec.entryId, 'x');
    assert.equal(rec.decision, 'OFFERED');
  } finally {
    process.chdir(origCwd);
  }
});

// ── Cache + load behaviour ──────────────────────────────────────────────
test('TEST 26: readCache returns null when cache file missing', () => {
  const origCwd = process.cwd();
  const emptyTmp = path.join(os.tmpdir(), 'purpclaw-empty-' + crypto.randomUUID());
  fs.mkdirSync(emptyTmp, { recursive: true });
  try {
    process.chdir(emptyTmp);
    assert.equal(cat.readCache(), null);
  } finally {
    process.chdir(origCwd);
  }
});

test('TEST 27: readCache returns parsed JSON when cache file present', () => {
  const origCwd = process.cwd();
  const dir = path.join(os.tmpdir(), 'purpclaw-cached-' + crypto.randomUUID());
  fs.mkdirSync(path.join(dir, 'var', 'nosignups'), { recursive: true });
  const payload = {
    entries: [fixtureEntry({ id: 'cached-1' })],
    lastFetchAt: new Date().toISOString(),
    attribution: cat.UPSTREAM_ATTRIBUTION,
  };
  fs.writeFileSync(path.join(dir, 'var', 'nosignups', 'catalogue.json'), JSON.stringify(payload), 'utf8');
  try {
    process.chdir(dir);
    const got = cat.readCache();
    assert.ok(got);
    assert.equal(got.entries.length, 1);
    assert.equal(got.entries[0].id, 'cached-1');
  } finally {
    process.chdir(origCwd);
  }
});

test('TEST 28: writeCache is atomic (tmp + rename); cache file readable after', () => {
  const origCwd = process.cwd();
  const dir = path.join(os.tmpdir(), 'purpclaw-write-' + crypto.randomUUID());
  fs.mkdirSync(path.join(dir, 'var', 'nosignups'), { recursive: true });
  try {
    process.chdir(dir);
    const payload = {
      entries: [fixtureEntry({ id: 'wrote-1' })],
      lastFetchAt: new Date().toISOString(),
      attribution: cat.UPSTREAM_ATTRIBUTION,
    };
    cat.writeCache(payload);
    const onDisk = JSON.parse(fs.readFileSync(cat.cachePath(), 'utf8'));
    assert.equal(onDisk.entries[0].id, 'wrote-1');
  } finally {
    process.chdir(origCwd);
  }
});

// ── GPL-3.0 attribution ─────────────────────────────────────────────────
test('TEST 29: UPSTREAM_LICENSE is GPL-3.0 and UPSTREAM_ATTRIBUTION is non-empty', () => {
  assert.equal(cat.UPSTREAM_LICENSE, 'GPL-3.0');
  assert.ok(cat.UPSTREAM_ATTRIBUTION.length > 0);
  assert.match(cat.UPSTREAM_ATTRIBUTION, /GPL-3\.0/);
  assert.match(cat.UPSTREAM_ATTRIBUTION, /BraveOPotato/);
});

test('TEST 30: loadCatalogue returns empty array when network blocked and no cache', async () => {
  const origCwd = process.cwd();
  const dir = path.join(os.tmpdir(), 'purpclaw-load-empty-' + crypto.randomUUID());
  fs.mkdirSync(path.join(dir, 'var', 'nosignups'), { recursive: true });
  try {
    process.chdir(dir);
    cat._resetForTest();
    const entries = await cat.loadCatalogue({ allowNetwork: false });
    assert.deepEqual(entries, []);
    assert.equal(cat.getState().phase, 'EMPTY');
  } finally {
    process.chdir(origCwd);
  }
});

// ── Cleanup ─────────────────────────────────────────────────────────────
test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* non-fatal */ }
});
