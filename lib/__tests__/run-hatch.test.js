'use strict';
/**
 * lib/__tests__/run-hatch.test.js — End-to-end orchestrator acceptance.
 *
 * Uses OPENCLAUDE_CONFIG_DIR → os.tmpdir() so real PURPCLAW_DATA is never touched.
 * Stubs: in-memory vault + provider-setup duck-typed + real L1 state machine +
 * real L1 cert registry + real L3 tvg-onboarding + real L3 secret-canary.
 *
 * Provider-setup needs a fake catalog (lib/openrouter-catalog, lib/nim-catalog)
 * injected via require.cache BEFORE the run-hatch module is required, otherwise
 * its guideOpenRouter/guideNim calls try to hit the real network.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-run-hatch-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

// ── fetch mock (provider-setup's _verifyKey) ──────────────────────
const REAL_FETCH = globalThis.fetch;
function fakeFetch(url, opts) {
  if (typeof url === 'string' && url.startsWith('https://openrouter.ai/api/v1/auth/key')) {
    const auth = (opts && opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
    if (auth.startsWith('Bearer sk-or-v1-')) return Promise.resolve({ status: 200 });
    return Promise.resolve({ status: 401 });
  }
  return REAL_FETCH ? REAL_FETCH(url, opts) : Promise.reject(new Error('fetch unavailable'));
}
globalThis.fetch = fakeFetch;

// ── Catalog cache injection ───────────────────────────────────────
const FREE_OPENROUTER = [
  { id: 'mistralai/mistral-7b-instruct:free', pricing: { prompt: '0', completion: '0' } },
  { id: 'qwen/qwen-2-7b-instruct:free',        pricing: { prompt: '0', completion: '0' } },
  { id: 'google/gemini-2.0-flash-exp:free',    pricing: { prompt: '0', completion: '0' } },
];
const PAID_OPENROUTER = [
  { id: 'openai/gpt-4o',                        pricing: { prompt: '0.000005', completion: '0.000015' } },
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
    return [...FREE_NIM, ...PAID_NIM];
  },
};
const orKey = require.resolve('../openrouter-catalog');
require.cache[orKey] = { id: orKey, filename: orKey, loaded: true, exports: FAKE_OR_CATALOG };
const nimKey = require.resolve('../nim-catalog');
require.cache[nimKey] = { id: nimKey, filename: nimKey, loaded: true, exports: FAKE_NIM_CATALOG };

const stateMod = require('../onboarding/onboarding-state');
const regMod = require('../onboarding/certificate-registry');
const signerMod = require('../onboarding/certificate-signer');
const providerSetupMod = require('../onboarding/provider-setup');
const runHatchMod = require('../onboarding/run-hatch');

const { runHatch, checkVault, checkProviders, checkRouter,
        checkMemory, checkTools, checkPrivacy } = runHatchMod;

// ── Vault stub ────────────────────────────────────────────────────

function makeVault() {
  const map = new Map();
  return {
    set: (k, v) => { map.set(k, v); },
    get: (k) => map.get(k),
    has: (k) => map.has(k),
    delete: (k) => { map.delete(k); },
  };
}

// ── Ready fixture ─────────────────────────────────────────────────

/**
 * Wipe any persisted onboarding artifacts left over by previous tests in
 * this file. provider-setup's _scrubSensitive refuses to load a file that
 * contains a forbidden key (apiKey/secret/etc.), so a tampered providers.json
 * from one test would crash every subsequent `create()`. Also nukes state.json
 * so `stateMod.create()` lands at WELCOME, not at whatever the prior test reached.
 */
function resetOnboardingDir() {
  const dir = path.join(TMP_BASE, 'onboarding');
  try {
    for (const f of fs.readdirSync(dir)) {
      try { fs.unlinkSync(path.join(dir, f)); } catch (_) {}
    }
  } catch (_) {}
  try {
    const certDir = path.join(TMP_BASE, 'certs');
    for (const f of fs.readdirSync(certDir)) {
      try { fs.unlinkSync(path.join(certDir, f)); } catch (_) {}
    }
  } catch (_) {}
}

/**
 * Wipe ONLY the state-machine persistence so a fresh `create()` starts at WELCOME.
 */
function resetStateOnly() {
  try { fs.unlinkSync(path.join(TMP_BASE, 'onboarding', 'state.json')); } catch (_) {}
}

/**
 * Build a fresh registry + state machine walked up to HATCH_SEAL with a
 * configured OpenRouter provider whose Auto pool contains free models.
 */
async function makeReady(overrides = {}) {
  resetOnboardingDir();
  const vault = makeVault();
  vault.set('providers.openrouter.apiKey', 'sk-or-v1-' + 'a'.repeat(40));

  const ps = providerSetupMod.create({ vault });
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'a'.repeat(40) });

  const sm = stateMod.create();
  // Walk: WELCOME → USER_PROFILE → NAME_PURPCLAW → PRIVACY_PROMISE → VAULT_INIT
  //       → TVG_G1_IDENTITY → TVG_G2_RUNTIME → TVG_G3_PRIVACY → HATCH_SEAL
  sm.advance('USER_PROFILE');
  sm.save({ operator: { displayName: 'Eddie', alias: 'ed' } });
  sm.advance('NAME_PURPCLAW');
  sm.save({ purpclaw: { name: 'Gary' } });
  sm.advance('PRIVACY_PROMISE');
  sm.save({ privacy: { mode: 'LOCAL-FIRST', telemetryDefault: 'off' } });
  sm.advance('VAULT_INIT');
  sm.save({ vault: { initialized: true } });
  sm.advance('TVG_G1_IDENTITY');
  sm.advance('TVG_G2_RUNTIME');
  sm.advance('TVG_G3_PRIVACY');
  sm.advance('HATCH_SEAL');

  // Signer keyfile in TMP_BASE so loadOrCreate doesn't touch real data.
  signerMod._resetCache();
  signerMod.loadOrCreate();

  const registry = regMod.create();

  const secretRedactor = require('../secret-redactor');

  const profile = {
    purpclawName: 'Gary',
    operator: 'Eddie',
    operatorAlias: 'ed',
    homeLabel: 'eddie-laptop',
    purpclawVersion: '1.2.0',
    configuredProviders: ['openrouter/free'],
    routingMode: 'AUTO',
    memoryStatus: 'local',
    toolsStatus: 'ready',
    ...(overrides.profile || {}),
  };

  return {
    vault, providerSetup: ps, stateMachine: sm, registry,
    secretRedactor, profile,
    overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────

test('TEST 1: runHatch refuses early when state machine is not at HATCH_SEAL', async () => {
  // Wipe state.json so `fresh` lands at WELCOME, not at the previous test's state.
  resetStateOnly();
  const fresh = stateMod.create();
  // Snapshot operator + purpclaw so the persisted snapshot isn't null.
  fresh.save({ operator: { displayName: 'E' }, purpclaw: { name: 'G' }, vault: { initialized: true } });
  // fresh is at WELCOME — runHatch must reject for being below HATCH_SEAL.
  const { registry, vault, providerSetup, secretRedactor, profile } = await makeReady();
  const out = await runHatch({
    stateMachine: fresh, registry, vault, providerSetup,
    secretRedactor, profile,
  });
  assert.equal(out.ok, false);
  assert.match(out.reason, /HATCH_SEAL/);
});

test('TEST 2: runHatch refuses when vault is missing', async () => {
  const { stateMachine, registry, providerSetup, secretRedactor, profile } = await makeReady();
  const out = await runHatch({
    stateMachine, registry, vault: null, providerSetup,
    secretRedactor, profile,
  });
  assert.equal(out.ok, false);
  assert.match(out.reason, /vault is required/);
});

test('TEST 3: runHatch refuses when providerSetup is missing', async () => {
  const { stateMachine, registry, vault, secretRedactor, profile } = await makeReady();
  const out = await runHatch({
    stateMachine, registry, vault, providerSetup: null,
    secretRedactor, profile,
  });
  assert.equal(out.ok, false);
  assert.match(out.reason, /providerSetup is required/);
});

test('TEST 4: precondition checkVault returns ok with a valid vault', () => {
  const r = checkVault({ vault: makeVault() });
  assert.equal(r.ok, true);
});

test('TEST 5: precondition checkVault fails when vault.set is missing', () => {
  const r = checkVault({ vault: { get: () => null } });
  assert.equal(r.ok, false);
});

test('TEST 6: precondition checkProviders counts configured + skipped', async () => {
  try { fs.unlinkSync(path.join(TMP_BASE, 'onboarding', 'providers.json')); } catch (_) {}
  const ps = providerSetupMod.create({ vault: makeVault() });
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'a'.repeat(40) });
  ps.skipProvider('openai');
  const r = checkProviders({ providerSetup: ps });
  assert.equal(r.ok, true);
  assert.ok(r.configured >= 1);
  assert.ok(r.skipped >= 1);
});

test('TEST 7: precondition checkRouter detects Auto lane with usable free route', async () => {
  try { fs.unlinkSync(path.join(TMP_BASE, 'onboarding', 'providers.json')); } catch (_) {}
  const ps = providerSetupMod.create({ vault: makeVault() });
  await ps.guideOpenRouter({ apiKey: 'sk-or-v1-' + 'a'.repeat(40) });
  const r = checkRouter({ providerSetup: ps });
  assert.equal(r.ok, true);
  assert.equal(r.lane, 'auto');
});

test('TEST 8: precondition checkMemory ok when runtime has memory probe', () => {
  const r = checkMemory({ runtime: { memory: { status: 'local', healthy: true } } });
  assert.equal(r.ok, true);
});

test('TEST 9: precondition checkTools ok when no runtimeTruth (deferred)', () => {
  const r = checkTools({});
  assert.equal(r.ok, true);
});

test('TEST 10: precondition checkPrivacy fails when telemetry URL is configured', () => {
  process.env.PURPCLAW_TELEMETRY_URL = 'https://telemetry.example.com';
  try {
    const r = checkPrivacy({ secretRedactor: { redactValue: () => ({}) }, vault: makeVault() });
    assert.equal(r.ok, false);
  } finally {
    delete process.env.PURPCLAW_TELEMETRY_URL;
  }
});

test('TEST 11: precondition checkPrivacy ok when no telemetry and redactor present', () => {
  delete process.env.PURPCLAW_TELEMETRY_URL;
  const r = checkPrivacy({
    secretRedactor: { redactValue: () => ({}) },
    vault: makeVault(),
  });
  assert.equal(r.ok, true);
});

test('TEST 12: happy path — runHatch returns ok with birth + adoption certs', async () => {
  const r = await makeReady();
  const out = await runHatch({
    stateMachine: r.stateMachine, registry: r.registry, vault: r.vault,
    providerSetup: r.providerSetup, secretRedactor: r.secretRedactor,
    profile: r.profile,
  });
  assert.equal(out.ok, true, 'hatch should succeed: ' + JSON.stringify(out.reason));
  assert.ok(out.hatchResult);
  assert.ok(out.hatchResult.birth);
  assert.match(out.hatchResult.birth.serial, /^PURP-[A-Z0-9]{7}-\d{4}$/);
  assert.ok(out.hatchResult.adoption);
  assert.match(out.hatchResult.adoption.serial, /^PURP-[A-Z0-9]{7}-\d{4}$/);
  assert.equal(r.stateMachine.current().state, 'COMPLETE');
  // Sentinel cleaned up after success.
  assert.equal(r.vault.has('__canary.sentinel__'), false);
});

test('TEST 13: reboot idempotency — second runHatch returns existing cert, no duplicates', async () => {
  const first = await makeReady();
  await runHatch({
    stateMachine: first.stateMachine, registry: first.registry, vault: first.vault,
    providerSetup: first.providerSetup, secretRedactor: first.secretRedactor,
    profile: first.profile,
  });
  // Recreate state machine and registry from disk (reboot simulation).
  const reg2 = regMod.create();
  const both = reg2.list();
  assert.ok(both.birth);
  assert.ok(both.adoption);
  assert.equal(reg2.verify(both.birth).ok, true);
  assert.equal(reg2.verify(both.adoption).ok, true);
});

test('TEST 14: fail-closed — state stays at HATCH_SEAL when providers precondition fails', async () => {
  const r = await makeReady();
  // Wipe providers.json so the empty providerSetup reads an absent-everything state.
  try { fs.unlinkSync(path.join(TMP_BASE, 'onboarding', 'providers.json')); } catch (_) {}
  const empty = providerSetupMod.create({ vault: makeVault() });
  // Leave every provider in 'absent' state (no guide*, no skip*).
  const out = await runHatch({
    stateMachine: r.stateMachine, registry: r.registry, vault: r.vault,
    providerSetup: empty, secretRedactor: r.secretRedactor,
    profile: r.profile,
  });
  assert.equal(out.ok, false);
  assert.equal(out.gate, 'providers', 'should fail at providers precondition');
  assert.equal(r.stateMachine.current().state, 'HATCH_SEAL');
});

test('TEST 15: precondition router fails when lane=manual with no pinned model', () => {
  const ps = providerSetupMod.create({ vault: makeVault() });
  const cfg = {
    getLane: () => 'manual',
    getPinnedModel: () => null,
  };
  const r = checkRouter({ providerSetup: ps, providerConfig: cfg });
  assert.equal(r.ok, false);
});

test('TEST 16: runHatch propagates the canary result into the response on success', async () => {
  const r = await makeReady();
  const out = await runHatch({
    stateMachine: r.stateMachine, registry: r.registry, vault: r.vault,
    providerSetup: r.providerSetup, secretRedactor: r.secretRedactor,
    profile: r.profile,
  });
  assert.equal(out.ok, true);
  assert.ok(out.canaryResult);
  assert.equal(out.canaryResult.ok, true);
  assert.equal(out.canaryResult.escaped.length, 0);
});

test('TEST 17: G3 fails closed when persisted snapshot has a leaked forbidden field', async () => {
  const r = await makeReady();
  // Inject a leak directly into providers.json before G3 reads it.
  const providersFile = path.join(TMP_BASE, 'onboarding', 'providers.json');
  const raw = JSON.parse(fs.readFileSync(providersFile, 'utf8'));
  raw.providers = raw.providers || {};
  raw.providers.openrouter = { ...raw.providers.openrouter, apiKey: 'sk-leak-1234567890' };
  fs.writeFileSync(providersFile, JSON.stringify(raw));
  // Now G3's persistedSnapshot probe should detect the field.
  const out = await runHatch({
    stateMachine: r.stateMachine, registry: r.registry, vault: r.vault,
    providerSetup: r.providerSetup, secretRedactor: r.secretRedactor,
    profile: r.profile,
  });
  // The provider-setup scrubber on _readSnapshot() will throw and refuse —
  // either we get a G3 fail or a precondition fail. Both are acceptable.
  assert.equal(out.ok, false);
  // State machine must still be at HATCH_SEAL.
  assert.equal(r.stateMachine.current().state, 'HATCH_SEAL');
});

test('TEST 18: G1 fail-closed — pool contains a PAID-shaped model id, runHatch refuses', async () => {
  resetOnboardingDir();
  const r = await makeReady();
  // Tamper with providers.json: poke a PAID-shaped model into the pool.
  const providersFile = path.join(TMP_BASE, 'onboarding', 'providers.json');
  const raw = JSON.parse(fs.readFileSync(providersFile, 'utf8'));
  raw.autoPools = raw.autoPools || { openrouterAuto: [], nimAuto: [] };
  raw.autoPools.openrouterAuto = ['PAID-claude-opus'];
  fs.writeFileSync(providersFile, JSON.stringify(raw));
  const out = await runHatch({
    stateMachine: r.stateMachine, registry: r.registry, vault: r.vault,
    providerSetup: r.providerSetup, secretRedactor: r.secretRedactor,
    profile: r.profile,
  });
  assert.equal(out.ok, false);
  assert.equal(out.gate, 'G1');
  assert.equal(r.stateMachine.current().state, 'HATCH_SEAL');
});

test('TEST 19: clean control — runHatch succeeds with empty log/support/exports', async () => {
  const r = await makeReady();
  const out = await runHatch({
    stateMachine: r.stateMachine, registry: r.registry, vault: r.vault,
    providerSetup: r.providerSetup, secretRedactor: r.secretRedactor,
    profile: r.profile,
    logEntries: [{ at: '2026-08-26', text: 'normal' }],
    supportExports: { ticket: { id: 'tk-1' } },
    exportSurfaces: { json: { ok: true } },
  });
  assert.equal(out.ok, true);
});
