'use strict';
/**
 * lib/__tests__/provider-setup.test.js — Guided provider setup + Auto pool construction.
 *
 * Uses OPENCLAUDE_CONFIG_DIR → os.tmpdir() so it never touches real <PURPCLAW_DATA>.
 * Mocks the vault (PocketVault) with an in-memory stand-in and the catalog
 * modules (openrouter-catalog, nim-catalog) by monkey-patching require.cache.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-provider-setup-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

// ── fetch mock ───────────────────────────────────────────────────
// provider-setup's _verifyKey does real HTTP for OpenRouter auth. Tests
// must NOT hit the real network — install a global fetch shim. The fake
// matches the real OpenRouter /api/v1/auth/key shape (HTTP 200 / 401 /
// any other status). Anything that isn't that endpoint passes through.
const REAL_FETCH = globalThis.fetch;
function fakeFetch(url, opts) {
  if (typeof url === 'string' && url.startsWith('https://openrouter.ai/api/v1/auth/key')) {
    const auth = (opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
    // Test convention: any well-formed sk-or-v1- test key → 200.
    // (Test 20 explicitly sends a malformed 'short' key, which fails the
    // length precheck before reaching fetch.)
    if (auth.startsWith('Bearer sk-or-v1-')) {
      return Promise.resolve({ status: 200 });
    }
    return Promise.resolve({ status: 401 });
  }
  return REAL_FETCH ? REAL_FETCH(url, opts) : Promise.reject(new Error('fetch unavailable'));
}
globalThis.fetch = fakeFetch;

// ── Fake PocketVault ──────────────────────────────────────────────
// Real PocketVault has heavy disk + crypto. The contract provider-setup uses:
// vault.set(key, value), vault.get(key). We back it with a Map.
function fakeVault() {
  const map = new Map();
  return {
    set: (k, v) => { map.set(k, v); },
    get: (k) => map.get(k),
    has: (k) => map.has(k),
    _dump: () => Array.from(map.entries()),
  };
}

// ── Catalog mocks via require.cache injection ─────────────────────
// Inject BEFORE require('../onboarding/provider-setup') runs.

const FREE_OPENROUTER = [
  { id: 'mistralai/mistral-7b-instruct:free', pricing: { prompt: '0', completion: '0' } },
  { id: 'qwen/qwen-2-7b-instruct:free',        pricing: { prompt: '0', completion: '0' } },
  { id: 'google/gemini-2.0-flash-exp:free',    pricing: { prompt: '0', completion: '0' } },
];
const PAID_OPENROUTER = [
  { id: 'openai/gpt-4o',                        pricing: { prompt: '0.000005', completion: '0.000015' } },
  { id: 'anthropic/claude-3.5-sonnet',          pricing: { prompt: '0.000003', completion: '0.000015' } },
];
const UNKNOWN_OPENROUTER = [
  { id: 'mystery/model-without-pricing' },
];

const FAKE_OR_CATALOG = {
  async refresh() { return [...FREE_OPENROUTER, ...PAID_OPENROUTER, ...UNKNOWN_OPENROUTER]; },
  getCatalog() { return [...FREE_OPENROUTER, ...PAID_OPENROUTER, ...UNKNOWN_OPENROUTER]; },
  isFreeModel(m) {
    if (!m || !m.pricing) return false;
    const num = (v) => typeof v === 'string' ? parseFloat(v) : (typeof v === 'number' ? v : 0);
    return num(m.pricing.prompt) === 0 && num(m.pricing.completion) === 0;
  },
};

const FREE_NIM = [
  { id: 'meta/llama-3.1-8b-instruct', free: true },
  { id: 'mistralai/mistral-7b-instruct', free: true },
];
const PAID_NIM = [
  { id: 'meta/llama-3.1-70b-instruct', free: false, price: '$0.005/1k' },
];

const FAKE_NIM_CATALOG = {
  async discover(opts = {}) {
    if (opts && opts.forceRefresh === false) {
      // Should only be called as fallback. Return cached shape.
      return [...FREE_NIM, ...PAID_NIM];
    }
    return [...FREE_NIM, ...PAID_NIM];
  },
};

// Inject into require.cache so provider-setup picks them up.
const orKey = require.resolve('../openrouter-catalog');
require.cache[orKey] = { id: orKey, filename: orKey, loaded: true, exports: FAKE_OR_CATALOG };
const nimKey = require.resolve('../nim-catalog');
require.cache[nimKey] = { id: nimKey, filename: nimKey, loaded: true, exports: FAKE_NIM_CATALOG };

const setupMod = require('../onboarding/provider-setup');
const { create, PROVIDER_CARDS, SCHEMA } = setupMod;

function fresh() {
  const f = path.join(TMP_BASE, 'onboarding', 'providers.json');
  try { fs.unlinkSync(f); } catch (_) {}
  // Also wipe vault state (one fake vault per test).
  return create({ vault: fakeVault() });
}

// ── Tests ─────────────────────────────────────────────────────────

test('TEST 1: guideOpenRouter verifies key, fetches catalog, classifies into 3 buckets', async () => {
  const ps = fresh();
  const out = await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'a'.repeat(40) });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'configured');
  assert.equal(out.freeCount, 3, '3 VERIFIED_FREE models');
  assert.equal(out.paidCount, 2, '2 PAID_PAYG models');
  assert.equal(out.unknownCount, 1, '1 UNKNOWN model (no pricing field)');
  assert.equal(out.catalogSource, 'live');
  assert.equal(out.pool.length, 3);
});

test('TEST 2: UNKNOWN billing class NEVER enters the OpenRouter free pool (spec §4)', async () => {
  const ps = fresh();
  const out = await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'a'.repeat(40) });
  const poolIds = out.pool;
  assert.ok(!poolIds.includes('mystery/model-without-pricing'),
    'UNKNOWN must not be in FREE ONLY pool');
  // And persisted snapshot must agree.
  const pools = ps.buildAutoPools();
  assert.equal(pools.openrouterAuto.length, 3);
  assert.ok(!pools.openrouterAuto.includes('mystery/model-without-pricing'));
});

test('TEST 3: API key goes to the vault, NEVER to providers.json (spec §11)', async () => {
  const ps = fresh();
  const key = 'sk-or-v1-' + 'b'.repeat(40);
  await ps.guideOpenRouter({ apiKey: key });
  const providersFile = path.join(TMP_BASE, 'onboarding', 'providers.json');
  const raw = fs.readFileSync(providersFile, 'utf8');
  assert.ok(!raw.includes(key), 'providers.json must not contain the raw key');
  // And the redacted-shape getProvider() never returns it either.
  const got = ps.getProvider('openrouter');
  assert.ok(got);
  assert.equal(got.state, 'configured');
  assert.ok(!('apiKey' in got), 'getProvider() must not include an apiKey field');
});

test('TEST 4: NIM key has nvapi- prefix and gets a separate pool (spec §3.2)', async () => {
  const ps = fresh();
  const out = await ps.guideNim({ apiKey: 'nvapi-' + 'x'.repeat(40) });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'configured');
  assert.equal(out.freeCount, 2);
  assert.equal(out.paidCount, 1);
  assert.equal(out.unknownCount, 0);
  const pools = ps.buildAutoPools();
  assert.equal(pools.nimAuto.length, 2);
  assert.equal(pools.openrouterAuto.length, 0, 'OpenRouter pool is empty until guideOpenRouter is called');
});

test('TEST 5: malformed NIM key is refused at the wizard, not silently stored', async () => {
  const ps = fresh();
  const out = await ps.guideNim({ apiKey: 'totally-not-an-nvapi-key' });
  assert.equal(out.ok, false);
  assert.equal(out.state, 'failed');
  assert.match(out.verifyReason, /nvapi-/);
  // Vault should NOT have received the key — the wizard refused it.
  // (We can't directly read vault here; we check that no state was persisted.)
  assert.equal(ps.getProvider('nvidia_nim'), null);
});

test('TEST 6: optional providers store the key but contribute no free pool (spec §3.3)', async () => {
  const ps = fresh();
  const out = await ps.guideOptional('MiniMax_native', { apiKey: 'sk-MiniMax-' + 'c'.repeat(40) });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'configured');
  assert.equal(out.promoted, true);
  const pools = ps.buildAutoPools();
  assert.equal(pools.openrouterAuto.length, 0);
  assert.equal(pools.nimAuto.length, 0);
});

test('TEST 7: Anthropic is supported-not-promoted (spec §3.3)', async () => {
  const ps = fresh();
  const out = await ps.guideOptional('anthropic', { apiKey: 'sk-ant-' + 'd'.repeat(40) });
  assert.equal(out.promoted, false);
  assert.equal(out.ok, true);
});

test('TEST 8: skipProvider records state skipped without storing any key', () => {
  const ps = fresh();
  const out = ps.skipProvider('openrouter');
  assert.equal(out.ok, true);
  assert.equal(out.state, 'skipped');
  const list = ps.listProviders().find(p => p.id === 'openrouter');
  assert.equal(list.state, 'skipped');
  assert.equal(list.modelCount, 0);
  assert.equal(list.freeCount, 0);
});

test('TEST 9: listProviders returns every card with its persisted state, no keys', async () => {
  const ps = fresh();
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'e'.repeat(40) });
  await ps.guideNim({ apiKey: 'nvapi-' + 'f'.repeat(40) });
  await ps.guideOptional('kimi', { apiKey: 'sk-kimi-' + 'g'.repeat(40) });
  ps.skipProvider('openai');

  const list = ps.listProviders();
  assert.equal(list.length, PROVIDER_CARDS.length);
  for (const p of list) {
    assert.ok(!('apiKey' in p), `${p.id} must not expose an apiKey field in listProviders()`);
    assert.ok(!('key' in p), `${p.id} must not expose a key field in listProviders()`);
  }
  const or = list.find(p => p.id === 'openrouter');
  assert.equal(or.state, 'configured');
  assert.equal(or.freeCount, 3);
  const nim = list.find(p => p.id === 'nvidia_nim');
  assert.equal(nim.state, 'configured');
  const kimi = list.find(p => p.id === 'kimi');
  assert.equal(kimi.state, 'configured');
  const openai = list.find(p => p.id === 'openai');
  assert.equal(openai.state, 'skipped');
});

test('TEST 10: buildAutoPools separates OpenRouter Auto from NIM Auto (no cross-pool leak)', async () => {
  const ps = fresh();
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'h'.repeat(40) });
  await ps.guideNim({ apiKey: 'nvapi-' + 'i'.repeat(40) });
  const pools = ps.buildAutoPools();
  assert.equal(pools.openrouterAuto.length, 3);
  assert.equal(pools.nimAuto.length, 2);
  for (const id of pools.openrouterAuto) {
    assert.ok(!id.includes('meta/llama'), 'OpenRouter pool must not contain NIM model IDs');
  }
  for (const id of pools.nimAuto) {
    assert.ok(!id.includes('/mistral-7b-instruct:free'), 'NIM pool must not contain OpenRouter model IDs');
  }
});

test('TEST 11: hasUsableFreeRoute false until at least one foundation pool is non-empty', async () => {
  const ps = fresh();
  assert.equal(ps.hasUsableFreeRoute(), false);
  await ps.guideOptional('kimi', { apiKey: 'sk-kimi-' + 'j'.repeat(40) });
  // Optional providers do NOT contribute to free pools.
  assert.equal(ps.hasUsableFreeRoute(), false);
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'k'.repeat(40) });
  assert.equal(ps.hasUsableFreeRoute(), true);
});

test('TEST 12: persistence — providers.json survives a fresh instance reading from disk', async () => {
  let ps = fresh();
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'l'.repeat(40) });
  await ps.guideNim({ apiKey: 'nvapi-' + 'm'.repeat(40) });
  // Drop the instance, recreate.
  ps = create({ vault: fakeVault() });
  const pools = ps.buildAutoPools();
  assert.equal(pools.openrouterAuto.length, 3);
  assert.equal(pools.nimAuto.length, 2);
  const or = ps.getProvider('openrouter');
  assert.equal(or.state, 'configured');
  assert.equal(or.freeCount, 3);
});

test('TEST 13: spec acceptance #4 — OpenRouter key verifies + catalog refreshes', async () => {
  const ps = fresh();
  const out = await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'n'.repeat(40) });
  assert.equal(out.ok, true);
  assert.equal(out.catalogSource, 'live');
  assert.equal(out.freeCount + out.paidCount + out.unknownCount, 6, 'every catalog entry classified');
});

test('TEST 14: spec acceptance #5 — NIM key verifies independently', async () => {
  const ps = fresh();
  const out = await ps.guideNim({ apiKey: 'nvapi-' + 'p'.repeat(40) });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'configured');
  assert.equal(out.freeCount, 2);
});

test('TEST 15: spec acceptance #6 — optional provider skippable', () => {
  const ps = fresh();
  for (const id of ['MiniMax_native', 'kimi', 'deepseek', 'qwen', 'openai']) {
    const out = ps.skipProvider(id);
    assert.equal(out.ok, true);
    assert.equal(out.state, 'skipped');
  }
  const list = ps.listProviders();
  for (const id of ['MiniMax_native', 'kimi', 'deepseek', 'qwen', 'openai']) {
    assert.equal(list.find(p => p.id === id).state, 'skipped');
  }
});

test('TEST 16: spec acceptance #11 — secrets absent from persisted snapshot', async () => {
  const ps = fresh();
  const openrouterKey = 'sk-or-v1-' + 'q'.repeat(40);
  const nimKey = 'nvapi-' + 'r'.repeat(40);
  await ps.guideOpenRouter({ apiKey: openrouterKey });
  await ps.guideNim({ apiKey: nimKey });
  await ps.guideOptional('MiniMax_native', { apiKey: 'sk-MiniMax-' + 's'.repeat(40) });

  const raw = fs.readFileSync(path.join(TMP_BASE, 'onboarding', 'providers.json'), 'utf8');
  assert.ok(!raw.includes(openrouterKey), 'providers.json must not contain OpenRouter key');
  assert.ok(!raw.includes(nimKey), 'providers.json must not contain NIM key');
  assert.ok(!raw.includes('sk-MiniMax-'), 'providers.json must not contain MiniMax key');

  // And the in-memory getProvider() must not echo anything either.
  for (const id of ['openrouter', 'nvidia_nim', 'MiniMax_native']) {
    const got = ps.getProvider(id);
    const asJson = JSON.stringify(got);
    assert.ok(!asJson.includes(openrouterKey));
    assert.ok(!asJson.includes(nimKey));
    assert.ok(!asJson.toLowerCase().includes('apikey'));
    assert.ok(!asJson.toLowerCase().includes('secret'));
    assert.ok(!asJson.toLowerCase().includes('token'));
    assert.ok(!asJson.toLowerCase().includes('bearer'));
    assert.ok(!asJson.toLowerCase().includes('authorization'));
    assert.ok(!asJson.toLowerCase().includes('password'));
  }
});

test('TEST 17: forbidden-key scrubber catches accidental apiKey field in providers.json', () => {
  // Direct write to providers.json to seed a forbidden key — re-load must throw.
  const file = path.join(TMP_BASE, 'onboarding', 'providers.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: SCHEMA,
    providers: {
      openrouter: { state: 'configured', apiKey: 'sk-leak-1234567890' },
    },
    autoPools: { openrouterAuto: [], nimAuto: [] },
    updatedAt: null,
  }));
  try {
    assert.throws(() => create({ vault: fakeVault() }), /forbidden key "apiKey"/);
  } finally {
    // Clean up the poison file so subsequent tests (which share TMP_BASE)
    // don't inherit the corrupted snapshot.
    try { fs.unlinkSync(file); } catch (_) {}
  }
});

test('TEST 18: reset() nukes the snapshot but not the vault', async () => {
  const vault = fakeVault();
  // TEST 17 left a forbidden-keyed file on the shared TMP_BASE disk.
  // Reset path is independent of scrub-on-load; we need a clean starting line.
  const file = path.join(TMP_BASE, 'onboarding', 'providers.json');
  try { fs.unlinkSync(file); } catch (_) {}
  const ps = create({ vault });
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 't'.repeat(40) });
  // Vault has the key.
  assert.equal(vault.has('providers.openrouter.apiKey'), true);
  // Reset only the providers snapshot.
  ps.reset();
  assert.equal(vault.has('providers.openrouter.apiKey'), true, 'reset() must not touch the vault');
  const pools = ps.buildAutoPools();
  assert.equal(pools.openrouterAuto.length, 0);
  const or = ps.getProvider('openrouter');
  assert.equal(or, null);
});

test('TEST 19: PROVIDER_CARDS exposes all canonical spec §3.1/§3.2/§3.3 entries', () => {
  const ids = PROVIDER_CARDS.map(c => c.id);
  for (const required of ['openrouter', 'nvidia_nim', 'MiniMax_native', 'kimi', 'deepseek', 'qwen', 'openai', 'anthropic']) {
    assert.ok(ids.includes(required), `${required} must be a registered provider card`);
  }
  // Foundations must be poolEligible; optionals must NOT be.
  for (const c of PROVIDER_CARDS) {
    if (c.id === 'openrouter' || c.id === 'nvidia_nim') {
      assert.equal(c.poolEligible, true, `${c.id} must be poolEligible`);
      assert.ok(c.poolId, `${c.id} must declare a poolId`);
    } else {
      assert.equal(c.poolEligible, false, `${c.id} must NOT be poolEligible`);
      assert.equal(c.poolId, null, `${c.id} must NOT declare a poolId`);
    }
  }
});

test('TEST 20: malformed OpenRouter key is refused before vault write', async () => {
  const ps = fresh();
  const out = await ps.guideOpenRouter({ apiKey: 'short' });
  assert.equal(out.ok, false);
  assert.equal(out.state, 'failed');
  // Nothing should have been persisted.
  assert.equal(ps.getProvider('openrouter'), null);
});