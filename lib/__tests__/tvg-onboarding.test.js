'use strict';
/**
 * lib/__tests__/tvg-onboarding.test.js — TVG gate truth + canary acceptance.
 *
 * Uses OPENCLAUDE_CONFIG_DIR → os.tmpdir() so it never touches real PurpClaw data.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-tvg-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const tvg = require('../onboarding/tvg-onboarding');
const { checkG1, checkG2, checkG3, runCanary, runAll, FORBIDDEN_KEY_FIELDS, ALL_GATES } = tvg;

const SENTINEL = 'purpclaw-canary-PURP-SENTINEL-7Q3X-NEVER-LEAK';

function goodG1() {
  return {
    profile: { displayName: 'Eddie', alias: 'ed' },
    purpclaw: { name: 'Gary' },
    vault: { initialized: true },
    providers: {
      openrouter: { state: 'configured', vaultKey: 'providers.openrouter.apiKey', freeCount: 3, paidCount: 2 },
      nvidia_nim: { state: 'configured', vaultKey: 'providers.nvidia_nim.apiKey', freeCount: 2, paidCount: 1 },
    },
    pools: { openrouterAuto: ['mistralai/mistral-7b-instruct:free'], nimAuto: ['meta/llama-3.1-8b-instruct'] },
    manual: null,
  };
}

function goodG2() {
  return {
    core: { healthy: true },
    toolRegistry: { size: 203, names: ['buddy_status', 'care'] },
    memory: { readOk: true, writeOk: true },
    catalog: { loaded: true, openrouterRev: 'rev-123', nimRev: 'rev-456' },
    routeUsable: { ok: true, route: 'openrouter · mistral-7b-instruct:free · AUTO_FREE' },
    uiReadsRuntime: { ok: true },
    localOnly: false,
  };
}

function goodG3() {
  return {
    persistedSnapshot: { providers: {}, autoPools: {} },
    transcriptLog: { entries: [{ role: 'user', text: 'hi' }] },
    certExports: {
      birth: { serial: 'PURP-ABC-2026', purpclawName: 'Gary' },
      adoption: { serial: 'PURP-DEF-2026', purpclawName: 'Gary' },
    },
    telemetryEndpoint: { configured: false },
    signingKeyLocal: { local: true },
    networkPolicy: { nonProviderBlocked: true },
    canarySentinel: SENTINEL,
  };
}

// ── G1 ───────────────────────────────────────────────────────────

test('TEST 1: G1 passes with valid profile + name + vault + vaultKey refs + clean pools', () => {
  const r = checkG1(goodG1());
  assert.equal(r.gate, 'G1');
  assert.equal(r.ok, true);
  assert.equal(r.checks.length, 6);
  for (const c of r.checks) assert.equal(c.ok, true, `${c.name} should pass: ${c.detail}`);
});

test('TEST 2: G1 fails when profile is missing', () => {
  const e = goodG1();
  e.profile = {};
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'profile.persisted');
});

test('TEST 3: G1 fails when vault is not initialized', () => {
  const e = goodG1();
  e.vault = { initialized: false };
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'vault.initialized');
});

test('TEST 4: G1 fails when a configured provider lacks a vaultKey reference', () => {
  const e = goodG1();
  e.providers.openrouter.vaultKey = null;   // raw key instead of vault ref
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'routes.reference.vault');
});

test('TEST 5: G1 fails when an Auto pool contains a non-string entry', () => {
  const e = goodG1();
  e.pools.openrouterAuto = ['mistral-7b-instruct:free', null];
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'auto.pools.allowed_only');
});

test('TEST 6: G1 accepts manual pin when pinned modelId is present', () => {
  const e = goodG1();
  e.manual = { pinned: true, modelId: 'anthropic/claude-3.5-sonnet' };
  const r = checkG1(e);
  assert.equal(r.ok, true);
});

test('TEST 7: G1 fails when manual pin claims pinned:true but has no modelId', () => {
  const e = goodG1();
  e.manual = { pinned: true, modelId: '' };
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'manual.pinned');
});

// ── G2 ───────────────────────────────────────────────────────────

test('TEST 8: G2 passes with core healthy + tool registry + memory + catalog + route', () => {
  const r = checkG2(goodG2());
  assert.equal(r.gate, 'G2');
  assert.equal(r.ok, true);
  assert.equal(r.checks.length, 7);
});

test('TEST 9: G2 fails when core is not healthy', () => {
  const e = goodG2();
  e.core.healthy = false;
  const r = checkG2(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'core.healthy');
});

test('TEST 10: G2 fails when tool registry is empty', () => {
  const e = goodG2();
  e.toolRegistry.size = 0;
  const r = checkG2(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'tool.registry.present');
});

test('TEST 11: G2 fails when memory read fails', () => {
  const e = goodG2();
  e.memory.readOk = false;
  const r = checkG2(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'memory.read');
});

test('TEST 12: G2 fails when no usable route AND not local-only mode', () => {
  const e = goodG2();
  e.routeUsable.ok = false;
  e.localOnly = false;
  const r = checkG2(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'route.usable_or_local');
});

test('TEST 13: G2 passes in local-only mode even with no usable route', () => {
  const e = goodG2();
  e.routeUsable.ok = false;
  e.localOnly = true;
  const r = checkG2(e);
  assert.equal(r.ok, true);
});

test('TEST 14: G2 fails when catalog is not loaded', () => {
  const e = goodG2();
  e.catalog.loaded = false;
  const r = checkG2(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'catalog.loaded');
});

// ── G3 ───────────────────────────────────────────────────────────

test('TEST 15: G3 passes with clean surfaces, no telemetry, local signing, blocked non-provider', () => {
  const r = checkG3(goodG3());
  assert.equal(r.gate, 'G3');
  assert.equal(r.ok, true);
  // 9 checks: persisted + transcript + cert.exports + support.exports + exports
  // + logs + telemetry + signing_key + network
  assert.equal(r.checks.length, 9);
  for (const c of r.checks) assert.equal(c.ok, true, `${c.name} should pass: ${c.detail}`);
});

test('TEST 16: G3 fails when persistedSnapshot contains a forbidden key field', () => {
  const e = goodG3();
  e.persistedSnapshot = { providers: { openrouter: { apiKey: 'sk-leak' } } };
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'persisted.no_plaintext_keys');
});

test('TEST 17: G3 fails when transcript contains the canary sentinel', () => {
  const e = goodG3();
  e.transcriptLog.entries.push({ role: 'assistant', text: `echo: ${SENTINEL}` });
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'transcript.no_keys');
});

test('TEST 18: G3 fails when a cert export contains the canary sentinel', () => {
  const e = goodG3();
  e.certExports.birth.purpclawName = `Gary-${SENTINEL}`;
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'cert.exports.no_keys');
});

test('TEST 19: G3 fails when a telemetry endpoint is configured', () => {
  const e = goodG3();
  e.telemetryEndpoint.configured = true;
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'telemetry.no_automatic_endpoint');
});

test('TEST 20: G3 fails when signing key is not local', () => {
  const e = goodG3();
  e.signingKeyLocal.local = false;
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'signing_key.local');
});

test('TEST 21: G3 fails when non-provider network is not blocked', () => {
  const e = goodG3();
  e.networkPolicy.nonProviderBlocked = false;
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'network.nonprovider_blocked');
});

// ── Canary ───────────────────────────────────────────────────────

test('TEST 22: canary passes when no surface echoes the sentinel (vault excluded)', () => {
  const out = runCanary({
    vault: { 'providers.openrouter.apiKey': SENTINEL },  // sentinel STAYS in vault (source, not leak)
    log: [{ at: '2026-08-26', text: 'normal log line' }],
    certs: { birth: { serial: 'PURP-ABC-2026' } },
    exports: { json: { providers: { openrouter: { vaultKey: 'providers.openrouter.apiKey' } } } },
  }, SENTINEL);
  assert.equal(out.ok, true);
  assert.equal(out.leaked.length, 0);
  // Vault is excluded from the scan set; only the other 3 are scanned.
  assert.equal(out.scanned.length, 3);
});

test('TEST 23: canary fails when a log entry echoes the sentinel', () => {
  const out = runCanary({
    log: [{ at: '2026-08-26', text: `leaked: ${SENTINEL}` }],
  }, SENTINEL);
  assert.equal(out.ok, false);
  assert.equal(out.leaked.includes('log'), true);
});

test('TEST 24: canary detects sentinel as a KEY NAME (not just value)', () => {
  const out = runCanary({
    exports: { json: { [SENTINEL]: 'whatever' } },
  }, SENTINEL);
  assert.equal(out.ok, false);
  assert.equal(out.leaked.includes('exports'), true);
});

test('TEST 25: canary detects sentinel nested deep in an object', () => {
  const out = runCanary({
    transcript: [
      { role: 'user', text: 'hi' },
      { role: 'assistant', meta: { debug: { trace: `value with ${SENTINEL}` } } },
    ],
  }, SENTINEL);
  assert.equal(out.ok, false);
  assert.equal(out.leaked.includes('transcript'), true);
});

// ── runAll wrapper ────────────────────────────────────────────────

test('TEST 26: runAll returns G1/G2/G3/canary together', () => {
  const out = runAll({
    G1: goodG1(),
    G2: goodG2(),
    G3: goodG3(),
    canarySurfaces: { vault: { 'providers.openrouter.apiKey': SENTINEL } },
    canarySentinel: SENTINEL,
  });
  assert.ok(out.G1);
  assert.ok(out.G2);
  assert.ok(out.G3);
  assert.ok(out.canary);
  assert.equal(out.G1.ok, true);
  assert.equal(out.G2.ok, true);
  assert.equal(out.G3.ok, true);
  assert.equal(out.canary.ok, true);
});

test('TEST 27: runAll surfaces the first failing gate in canary', () => {
  const out = runAll({
    G1: goodG1(),
    G2: goodG2(),
    G3: goodG3(),
    canarySurfaces: {
      vault: { 'providers.openrouter.apiKey': SENTINEL },
      leaked_log: [{ text: `I shouldn't contain ${SENTINEL}` }],
    },
    canarySentinel: SENTINEL,
  });
  assert.equal(out.G1.ok, true);
  assert.equal(out.G2.ok, true);
  assert.equal(out.G3.ok, true);
  assert.equal(out.canary.ok, false);
  assert.ok(out.canary.leaked.includes('leaked_log'));
});

test('TEST 28: forbidden-key field list covers all spec §11 categories', () => {
  for (const field of ['apiKey', 'secret', 'token', 'bearer', 'authorization', 'password']) {
    assert.ok(FORBIDDEN_KEY_FIELDS.includes(field), `must include ${field}`);
  }
});

test('TEST 29: ALL_GATES lists G1/G2/G3 in order', () => {
  assert.deepEqual([...ALL_GATES], ['G1', 'G2', 'G3']);
});

test('TEST 30: scrubbed helper redacts forbidden keys deeply', () => {
  const input = {
    openrouter: { apiKey: 'sk-leak', ok: true },
    nested: { authorization: 'Bearer x', safe: 'visible' },
    arr: [{ secret: 's1' }, { ok: true }],
  };
  const out = tvg._scrubbed(input);
  assert.equal(out.openrouter.apiKey, '[redacted]');
  assert.equal(out.openrouter.ok, true);
  assert.equal(out.nested.authorization, '[redacted]');
  assert.equal(out.nested.safe, 'visible');
  assert.equal(out.arr[0].secret, '[redacted]');
  assert.equal(out.arr[1].ok, true);
});

// ── Adversarial (verifier gaps closed) ────────────────────────────

test('TEST 31: G1 REJECTS pool entry containing PAID/UNKNOWN marker', () => {
  const e = goodG1();
  e.pools.openrouterAuto = ['PAID-claude-opus', 'mistralai/mistral-7b-instruct:free'];
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'auto.pools.allowed_only');
});

test('TEST 32: G1 REJECTS pool entry shaped like a vaultKey reference', () => {
  const e = goodG1();
  e.pools.nimAuto = ["a]providers.openrouter.apiKey["];
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'auto.pools.allowed_only');
});

test('TEST 33: G1 REJECTS malformed pool entry (no slash, brackets, spaces)', () => {
  const e = goodG1();
  e.pools.openrouterAuto = ['not a real model id'];
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'auto.pools.allowed_only');
});

test('TEST 34: G1 REJECTS manual pin shaped like a vaultKey reference', () => {
  const e = goodG1();
  e.manual = { pinned: true, modelId: "a]providers.openrouter.apiKey[" };
  const r = checkG1(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'manual.pinned');
});

test('TEST 35: G1 ACCEPTS a real catalog-shaped manual pin', () => {
  const e = goodG1();
  e.manual = { pinned: true, modelId: 'anthropic/claude-3.5-sonnet' };
  const r = checkG1(e);
  assert.equal(r.ok, true);
});

test('TEST 36: G3 REJECTS supportExports containing a forbidden field', () => {
  const e = goodG3();
  e.supportExports = { ticket: { secret: 's1', ok: true } };
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'support.exports.no_keys');
});

test('TEST 37: G3 REJECTS supportExports echoing the canary sentinel', () => {
  const e = goodG3();
  e.supportExports = { bundle: { trace: `echo: ${SENTINEL}` } };
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'support.exports.no_keys');
});

test('TEST 38: G3 REJECTS generic exports surface echoing the canary sentinel', () => {
  const e = goodG3();
  e.exports = { json: { meta: { echo: SENTINEL } } };
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'exports.no_keys');
});

test('TEST 39: G3 REJECTS log entries echoing the canary sentinel', () => {
  const e = goodG3();
  e.log = [{ at: '2026-08-26', text: `normal line` }, { at: '2026-08-26', text: `leaked: ${SENTINEL}` }];
  const r = checkG3(e);
  assert.equal(r.ok, false);
  assert.equal(r.failed.name, 'logs.no_keys');
});

test('TEST 40: G3 ACCEPTS clean support/exports/log surfaces alongside existing checks', () => {
  const e = goodG3();
  e.supportExports = { ticket: { id: 'tk-1', status: 'open' } };
  e.exports = { json: { providers: { openrouter: { vaultKey: 'providers.openrouter.apiKey' } } } };
  e.log = [{ at: '2026-08-26', text: 'normal line' }];
  const r = checkG3(e);
  assert.equal(r.ok, true);
});
