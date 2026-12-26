'use strict';
/**
 * lib/__tests__/browser-memory-affinity.test.js
 * ════════════════════════════════════════════════════════════════════════
 * Browser session identity + procedural recall memory.
 *
 * lib/babysitter/browser-memory.js today exports: recordReceipt, recall,
 * getSession, touchSession, checkAffinity, approvalState.
 *
 * The concurrent lane ADDS affinityCheck() and weightedRecall(). Those are
 * covered here against the CONTRACT and skip with a printed reason until they
 * land — never a silent pass. The existing surface is exercised for real.
 *
 * State is sandboxed to a temp DATA_ROOT before lib/paths.js is loaded.
 */

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-browser-memory-'));
process.env.PURPCLAW_DATA = TMP_ROOT;
process.env.PURPCLAW_STATE_DIR = TMP_ROOT;

const MEM = require('../babysitter/browser-memory.js');

const hasAffinityCheck = typeof MEM.affinityCheck === 'function';
const hasWeightedRecall = typeof MEM.weightedRecall === 'function';
const AFFINITY_ABSENT =
  'METHOD_ABSENT: browser-memory.affinityCheck() not exported yet (checkAffinity() is the current name)';
const RECALL_ABSENT =
  'METHOD_ABSENT: browser-memory.weightedRecall() not exported yet (recall() is the current name)';

if (!hasAffinityCheck) console.log(`# SKIP-REASON: ${AFFINITY_ABSENT}`);
if (!hasWeightedRecall) console.log(`# SKIP-REASON: ${RECALL_ABSENT}`);

// ══ session identity ═════════════════════════════════════════════════════

test('getSession() mints a browserId and returns the same one on the next call', () => {
  const a = MEM.getSession();
  const b = MEM.getSession();
  assert.ok(a && a.browserId, 'getSession() must return a browserId');
  assert.strictEqual(typeof a.browserId, 'string', 'browserId must be a string');
  assert.strictEqual(b.browserId, a.browserId, 'the session browserId must be stable across calls');
  assert.ok(a.mintedAt, 'session must record when it was minted');
});

test('touchSession() merges extras and stamps lastActiveAt without losing the id', () => {
  const before = MEM.getSession();
  const after2 = MEM.touchSession({ lastUrl: 'https://touched.example/' });
  assert.strictEqual(after2.browserId, before.browserId, 'touchSession() must preserve the browserId');
  assert.strictEqual(after2.lastUrl, 'https://touched.example/', 'touchSession() must merge extra fields');
  assert.ok(after2.lastActiveAt, 'touchSession() must stamp lastActiveAt');
});

// ══ affinity ═════════════════════════════════════════════════════════════

test('checkAffinity() MATCHes the live id and reports a recovery hint on MISMATCH', () => {
  const live = MEM.getSession().browserId;

  const match = MEM.checkAffinity(live);
  assert.ok(match && typeof match === 'object', 'checkAffinity() must return an object');
  assert.strictEqual(match.affinity, 'MATCH', `the live id must MATCH; got ${JSON.stringify(match)}`);
  assert.strictEqual(match.browserId, live, 'a MATCH must report the live browserId');

  const stale = MEM.checkAffinity('browser-id-that-was-never-issued');
  assert.strictEqual(stale.affinity, 'MISMATCH', `a stale id must MISMATCH; got ${JSON.stringify(stale)}`);
  assert.strictEqual(stale.expected, live, 'a MISMATCH must report the expected (live) id');
  assert.strictEqual(stale.got, 'browser-id-that-was-never-issued', 'a MISMATCH must echo the caller id');
  assert.ok(typeof stale.hint === 'string' && stale.hint.length > 0, 'a MISMATCH must carry a recovery hint');
});

test('checkAffinity() reports UNKNOWN (not MATCH) when no id is supplied', () => {
  // Production deliberately fails safe here: a caller that cannot prove
  // affinity must be distinguishable from one that proved it, so an omitted
  // id is UNKNOWN rather than a silent MATCH.
  const v = MEM.checkAffinity(null);
  assert.ok(v && typeof v === 'object', 'checkAffinity(null) must return an object');
  assert.strictEqual(v.affinity, 'UNKNOWN',
    `an omitted id must be UNKNOWN so it cannot masquerade as a proven MATCH; got ${JSON.stringify(v)}`);
  assert.notStrictEqual(v.affinity, 'MATCH', 'UNKNOWN must never collapse into MATCH');
  assert.ok(v.browserId, 'UNKNOWN must still report the live id so the caller can recover it');
  assert.ok(typeof v.hint === 'string' && v.hint.length > 0, 'UNKNOWN must carry a recovery hint');
});

test('enforceAffinity() refuses a stale id by default and permits it when require:false', { skip: typeof MEM.enforceAffinity === 'function' ? false : 'METHOD_ABSENT: browser-memory.enforceAffinity() not exported' }, () => {
  const live = MEM.getSession().browserId;

  const ok = MEM.enforceAffinity(live, { tool: 'browser_click' });
  assert.strictEqual(ok.allowed, true, 'the live id must be allowed through the gate');
  assert.strictEqual(ok.verdict.affinity, 'MATCH', 'a passing gate must report MATCH');

  const blocked = MEM.enforceAffinity('stale-id-never-issued', { tool: 'browser_click' });
  assert.strictEqual(blocked.allowed, false,
    `a stale id must be refused by the gate; got ${JSON.stringify(blocked)}`);
  assert.strictEqual(blocked.verdict.affinity, 'MISMATCH', 'a refused gate must report MISMATCH');
  assert.ok(typeof blocked.reason === 'string' && blocked.reason.length > 0,
    `a refusal must carry a reason; got ${JSON.stringify(blocked)}`);

  const permissive = MEM.enforceAffinity('stale-id-never-issued', { require: false, tool: 'browser_click' });
  assert.strictEqual(permissive.allowed, true,
    'require:false must still let a caller without a session handle through');
  assert.strictEqual(permissive.verdict.affinity, 'MISMATCH',
    'require:false must keep reporting the true verdict so it stays auditable');
});

test('affinityCheck() resolves the live id to MATCH and a stale id to MISMATCH', { skip: hasAffinityCheck ? false : AFFINITY_ABSENT }, () => {
  const live = MEM.getSession().browserId;

  const match = MEM.affinityCheck(live);
  assert.ok(match && typeof match === 'object', 'affinityCheck() must return an object');
  const matchVerdict = match.affinity || match.decision || match.status;
  assert.strictEqual(String(matchVerdict).toUpperCase(), 'MATCH',
    `affinityCheck(liveId) must resolve to MATCH; got ${JSON.stringify(match)}`);

  const stale = MEM.affinityCheck('stale-affinity-id');
  const staleVerdict = String(stale.affinity || stale.decision || stale.status || '').toUpperCase();
  assert.strictEqual(staleVerdict, 'MISMATCH',
    `affinityCheck(staleId) must resolve to MISMATCH; got ${JSON.stringify(stale)}`);
});

// ══ procedural recall ═════════════════════════════════════════════════════

test('recordReceipt() appends and recall() folds receipts into per-site stats', () => {
  MEM.recordReceipt({ tool: 'browser_open', url: 'https://alpha.example/one', ok: true });
  MEM.recordReceipt({ tool: 'browser_open', url: 'https://alpha.example/two', ok: true });
  MEM.recordReceipt({ tool: 'browser_open', url: 'https://alpha.example/three', ok: false, error: 'selector not found' });
  MEM.recordReceipt({ tool: 'browser_click', url: 'https://beta.example/x', ok: true });

  const all = MEM.recall({});
  assert.ok(Array.isArray(all.stats) && Array.isArray(all.recipes), 'recall() must return {recipes, stats}');

  const openAlpha = all.stats.find(s => s.tool === 'browser_open' && s.host === 'alpha.example');
  assert.ok(openAlpha, `stats must aggregate browser_open@alpha.example; got ${JSON.stringify(all.stats)}`);
  assert.strictEqual(openAlpha.ok, 2, 'two successful opens must be counted');
  assert.strictEqual(openAlpha.fail, 1, 'one failed open must be counted');
  assert.ok(openAlpha.lastError, 'the failure must retain its error text');
});

test('recall() filters by url host and by tool without leaking other sites', () => {
  MEM.recordReceipt({ tool: 'browser_open', url: 'https://gamma.example/a', ok: true });
  MEM.recordReceipt({ tool: 'browser_type', url: 'https://gamma.example/b', ok: true });
  MEM.recordReceipt({ tool: 'browser_open', url: 'https://delta.example/c', ok: true });

  const byUrl = MEM.recall({ url: 'https://gamma.example/anything' });
  assert.ok(byUrl.stats.length > 0, 'the filtered recall must return stats');
  for (const s of byUrl.stats) {
    assert.strictEqual(s.host, 'gamma.example', `url filtering must exclude other hosts; leaked ${s.host}`);
  }

  const byTool = MEM.recall({ tool: 'browser_type' });
  for (const s of byTool.stats) {
    assert.strictEqual(s.tool, 'browser_type', `tool filtering must exclude other tools; leaked ${s.tool}`);
  }
});

test('recall() only offers recipes that actually succeeded', () => {
  MEM.recordReceipt({ tool: 'browser_play', url: 'https://epsilon.example/ok', ok: true });
  MEM.recordReceipt({ tool: 'browser_play', url: 'https://epsilon.example/bad', ok: false, error: 'no media' });

  const { recipes } = MEM.recall({ url: 'https://epsilon.example/' });
  assert.ok(recipes.length >= 1, 'a successful call must yield a recipe');
  for (const r of recipes) {
    assert.ok(!String(r.url).includes('/bad'),
      `a failed attempt must never be replayed as a recipe; got ${r.url}`);
  }
});

test('recordReceipt() survives a null url and a null args digest', () => {
  const res = MEM.recordReceipt({ tool: 'browser_close', url: null, ok: true });
  assert.notStrictEqual(res, undefined, 'recordReceipt() must return a result object');
  const { stats } = MEM.recall({ tool: 'browser_close' });
  assert.ok(stats.some(s => s.tool === 'browser_close'),
    'a url-less receipt must still be recorded and folded into stats');
});

test('a corrupt receipt line is skipped rather than poisoning the whole recall', () => {
  const res = MEM.recordReceipt({ tool: 'browser_tabs', url: 'https://zeta.example/', ok: true });
  assert.ok(res, 'recordReceipt() must succeed before corruption is injected');
  fs.appendFileSync(MEM.RECEIPTS, 'this-is-not-json\n');
  const { stats } = MEM.recall({ tool: 'browser_tabs' });
  assert.ok(stats.some(s => s.tool === 'browser_tabs'),
    'a malformed line must be skipped, not abort the whole recall');
});

test('weightedRecall() ranks the most successful tool/site pairs first', { skip: hasWeightedRecall ? false : RECALL_ABSENT }, () => {
  MEM.recordReceipt({ tool: 'browser_click', url: 'https://eta.example/1', ok: true });
  MEM.recordReceipt({ tool: 'browser_click', url: 'https://eta.example/2', ok: true });
  MEM.recordReceipt({ tool: 'browser_click', url: 'https://eta.example/3', ok: true });
  MEM.recordReceipt({ tool: 'browser_js', url: 'https://eta.example/4', ok: true });
  MEM.recordReceipt({ tool: 'browser_js', url: 'https://eta.example/5', ok: false, error: 'threw' });

  const r = MEM.weightedRecall({ url: 'https://eta.example/', limit: 10 });
  const list = Array.isArray(r) ? r : (r.stats || r.recipes || []);
  assert.ok(Array.isArray(list) && list.length > 0,
    `weightedRecall() must return a ranked list; got ${JSON.stringify(r).slice(0, 300)}`);

  const first = list[0];
  const firstTool = first.tool || (first.key && String(first.key).split('@')[0]);
  assert.strictEqual(firstTool, 'browser_click',
    `the higher-success pair must rank first; got ${JSON.stringify(list[0])}`);
});

after(() => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});
