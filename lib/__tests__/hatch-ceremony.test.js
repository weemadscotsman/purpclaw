'use strict';
/**
 * lib/__tests__/hatch-ceremony.test.js — Hatch ceremony acceptance.
 *
 * Wires the real state machine + real certificate-registry + real TVG module
 * to verify the canonical ceremony chain:
 *   vault → providers → router → memory → tools → privacy
 *   → G1/G2/G3 → IDENTITY CERTIFIED → BIRTH → ADOPTION → COMPLETE
 *
 * Uses OPENCLAUDE_CONFIG_DIR → os.tmpdir() so it never touches real PurpClaw.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-hatch-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const stateMod = require('../onboarding/onboarding-state');
const signerMod = require('../onboarding/certificate-signer');
const registryMod = require('../onboarding/certificate-registry');
const hatchMod = require('../onboarding/hatch-ceremony');
const tvgMod = require('../onboarding/tvg-onboarding');

const { create: createState } = stateMod;
const { create: createRegistry } = registryMod;
const { runHatch, sealSequence } = hatchMod;
const { checkG1, checkG2, checkG3 } = tvgMod;

const SENTINEL = 'purpclaw-canary-PURP-HATCH-9Q2X-NEVER-LEAK';

function freshFixture() {
  // Wipe persisted files.
  for (const sub of ['state.json', 'certificates.json']) {
    try { fs.unlinkSync(path.join(TMP_BASE, 'onboarding', sub)); } catch (_) {}
  }
  // Reset signer cache (regenerates key on next use).
  signerMod._resetCache();
  try { fs.unlinkSync(signerMod.KEY_FILE); } catch (_) {}
  try { fs.unlinkSync(signerMod.KEY_FILE + '.bak'); } catch (_) {}
  const state = createState();
  const registry = createRegistry();
  return { state, registry };
}

// Advance a fresh state machine up to HATCH_SEAL with all 6 preconditions + 3 gates passed.
function readyStateMachine(state) {
  state.save({
    operator: { displayName: 'Eddie', alias: 'ed', location: 'local' },
    purpclaw: { name: 'Gary' },
    privacy: { acknowledged: true, telemetryOptIn: false },
    vault: { initialized: true, recoveryKeyHint: null },
  });
  const path1 = ['WELCOME', 'USER_PROFILE', 'NAME_PURPCLAW', 'PRIVACY_PROMISE', 'VAULT_INIT',
                 'TVG_G1_IDENTITY', 'TVG_G2_RUNTIME', 'TVG_G3_PRIVACY', 'HATCH_SEAL'];
  for (const s of path1) state.advance(s);
}

function goodGates() {
  return {
    vault: { ok: true },
    providers: { ok: true, freeCount: 3 },
    router: { ok: true, route: 'AUTO_FREE' },
    memory: { ok: true, layer: 'all-7' },
    tools: { ok: true, size: 203 },
    privacy: { ok: true, mode: 'LOCAL-FIRST' },
    G1: checkG1({
      profile: { displayName: 'Eddie', alias: 'ed' },
      purpclaw: { name: 'Gary' },
      vault: { initialized: true },
      providers: {
        openrouter: { state: 'configured', vaultKey: 'providers.openrouter.apiKey', freeCount: 3, paidCount: 2 },
        nvidia_nim: { state: 'configured', vaultKey: 'providers.nvidia_nim.apiKey', freeCount: 2, paidCount: 1 },
      },
      pools: { openrouterAuto: ['mistralai/mistral-7b-instruct:free'], nimAuto: ['meta/llama-3.1-8b-instruct'] },
    }),
    G2: checkG2({
      core: { healthy: true },
      toolRegistry: { size: 203 },
      memory: { readOk: true, writeOk: true },
      catalog: { loaded: true, openrouterRev: 'r1', nimRev: 'r2' },
      routeUsable: { ok: true },
      uiReadsRuntime: { ok: true },
    }),
    G3: checkG3({
      persistedSnapshot: { providers: {}, autoPools: {} },
      transcriptLog: { entries: [] },
      certExports: {},
      telemetryEndpoint: { configured: false },
      signingKeyLocal: { local: true },
      networkPolicy: { nonProviderBlocked: true },
      canarySentinel: SENTINEL,
    }),
  };
}

// ── Ceremony: full happy path ─────────────────────────────────────

test('TEST 1: full ceremony — HATCH_SEAL → BIRTH → ADOPTION → COMPLETE with all gates', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);

  const profile = {
    purpclawName: 'Gary',
    operator: 'Eddie',
    operatorAlias: 'ed',
    purpclawVersion: '1.2.0',
    configuredProviders: ['openrouter/free', 'nvidia_nim/free'],
    routingMode: 'AUTO',
  };

  const out = runHatch({ stateMachine: state, registry, gates: goodGates(), profile });
  assert.equal(out.ok, true);
  assert.ok(out.birth, 'birth cert issued');
  assert.ok(out.adoption, 'adoption cert issued');
  assert.match(out.birth.serial, /^PURP-[A-Z0-9]{7}-\d{4}$/);
  assert.equal(out.birth.purpclawName, 'Gary');
  assert.equal(out.adoption.purpclawName, 'Gary');

  // State machine advanced to COMPLETE.
  assert.equal(state.current().state, 'COMPLETE');

  // Welcome pack has both certs.
  assert.equal(out.welcomePack.birth.serial, out.birth.serial);
  assert.equal(out.welcomePack.adoption.serial, out.adoption.serial);
  assert.equal(out.welcomePack.purpclawName, 'Gary');

  // Step ledger covers every ceremony step.
  const stepNames = out.steps.map(s => s.name);
  for (const required of [
    'SEALING LOCAL VAULT',
    'VERIFYING PROVIDERS',
    'VERIFYING ROUTER',
    'VERIFYING MEMORY',
    'VERIFYING TOOLS',
    'CHECKING PRIVACY BOUNDARY',
    'TVG G1 ✓ TVG G2 ✓ TVG G3 ✓',
    'IDENTITY CERTIFIED',
  ]) {
    assert.ok(stepNames.includes(required), `missing step: ${required}`);
  }
});

// ── Ceremony: each precondition gate failure ─────────────────────

test('TEST 2: ceremony halts at vault when vault.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.vault.ok = false;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary', operator: 'Eddie' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /vault/);
  // State machine is still at HATCH_SEAL — no advance happened.
  assert.equal(state.current().state, 'HATCH_SEAL');
});

test('TEST 3: ceremony halts at providers when providers.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.providers.ok = false;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /provider/);
});

test('TEST 4: ceremony halts at router when router.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.router.ok = false;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /router/);
});

test('TEST 5: ceremony halts at memory when memory.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.memory.ok = false;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /memory/);
});

test('TEST 6: ceremony halts at tools when tools.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.tools.ok = false;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /tools/);
});

test('TEST 7: ceremony halts at privacy when privacy.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.privacy.ok = false;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /privacy/);
});

// ── Ceremony: TVG gate failures ──────────────────────────────────

test('TEST 8: ceremony halts when G1 receipt is missing', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  delete gates.G1;
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /G1/);
});

test('TEST 9: ceremony halts when G1 receipt.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.G1 = { ...gates.G1, ok: false };
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /G1/);
});

test('TEST 10: ceremony halts when G2 receipt.ok is false', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.G2 = { ...gates.G2, ok: false };
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /G2/);
});

test('TEST 11: ceremony halts when G3 receipt.ok is false (secrets leaked)', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const gates = goodGates();
  gates.G3 = { ...gates.G3, ok: false };
  const out = runHatch({ stateMachine: state, registry, gates, profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /G3/);
});

// ── Ceremony: preconditions ──────────────────────────────────────

test('TEST 12: ceremony refuses if state machine is not at HATCH_SEAL', () => {
  const { state, registry } = freshFixture();
  // Don't advance — state stays at WELCOME.
  const out = runHatch({
    stateMachine: state,
    registry,
    gates: goodGates(),
    profile: { purpclawName: 'Gary' },
  });
  assert.equal(out.ok, false);
  assert.match(out.reason, /HATCH_SEAL/);
});

test('TEST 13: ceremony refuses if state machine is already COMPLETE', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  // First hatch — completes the ceremony.
  const first = runHatch({ stateMachine: state, registry, gates: goodGates(), profile: { purpclawName: 'Gary', operator: 'Eddie' } });
  assert.equal(first.ok, true);
  // Second hatch — must refuse (terminal).
  const second = runHatch({ stateMachine: state, registry, gates: goodGates(), profile: { purpclawName: 'Gary' } });
  assert.equal(second.ok, false);
  assert.match(second.reason, /HATCH_SEAL|COMPLETE/);
});

// ── Idempotency: reboot doesn't duplicate certs ──────────────────

test('TEST 14: reboot — registry returns existing birth cert on second hatch attempt', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const first = runHatch({ stateMachine: state, registry, gates: goodGates(), profile: { purpclawName: 'Gary' } });
  assert.equal(first.ok, true);

  // Simulate reboot: drop registry instance, recreate.
  const registry2 = createRegistry();
  const listed = registry2.list();
  assert.ok(listed.birth, 'birth cert persisted');
  assert.equal(listed.birth.certId, first.birth.certId);
});

// ── Verify against local signing key (acceptance #18) ─────────────

test('TEST 15: issued birth + adoption certs verify with the local signing key', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const out = runHatch({ stateMachine: state, registry, gates: goodGates(), profile: { purpclawName: 'Gary' } });
  assert.equal(out.ok, true);
  assert.equal(registry.verify(out.birth).ok, true);
  assert.equal(registry.verify(out.adoption).ok, true);
});

// ── No plaintext key in cert (acceptance #11) ────────────────────

test('TEST 16: minted certs carry no apiKey / token / secret fields', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const out = runHatch({ stateMachine: state, registry, gates: goodGates(), profile: { purpclawName: 'Gary' } });
  const asBirth = JSON.stringify(out.birth);
  const asAdoption = JSON.stringify(out.adoption);
  for (const field of ['apiKey', 'token', 'secret', 'authorization', 'password', 'bearer']) {
    assert.ok(!asBirth.toLowerCase().includes(field.toLowerCase()), `birth cert must not contain ${field}`);
    assert.ok(!asAdoption.toLowerCase().includes(field.toLowerCase()), `adoption cert must not contain ${field}`);
  }
});

// ── sealSequence() UI contract ───────────────────────────────────

test('TEST 17: sealSequence returns the 9-step ceremony strip in order', () => {
  const seq = sealSequence();
  assert.ok(Array.isArray(seq));
  assert.equal(seq.length, 9);
  assert.equal(seq[0], 'SEALING LOCAL VAULT');
  assert.equal(seq[5], 'CHECKING PRIVACY BOUNDARY');
  assert.equal(seq[6], 'TVG 1 ✓ TVG 2 ✓ TVG 3 ✓');
  assert.equal(seq[8], 'PURPCLAW IS ALIVE');
});

// ── Welcome pack shape ───────────────────────────────────────────

test('TEST 18: welcomePack carries purpclawName, both certs, routingSummary, privacySummary, recoveryInstructions', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const out = runHatch({
    stateMachine: state,
    registry,
    gates: goodGates(),
    profile: {
      purpclawName: 'Gary',
      operator: 'Eddie',
      routingSummary: { mode: 'AUTO_FREE', route: 'openrouter · mistral:free' },
    },
  });
  assert.equal(out.welcomePack.purpclawName, 'Gary');
  assert.equal(out.welcomePack.birth.serial, out.birth.serial);
  assert.equal(out.welcomePack.adoption.serial, out.adoption.serial);
  assert.equal(out.welcomePack.routingSummary.mode, 'AUTO_FREE');
  assert.equal(out.welcomePack.privacySummary.mode, 'LOCAL-FIRST');
  assert.equal(out.welcomePack.privacySummary.telemetryDefault, 'off');
  assert.match(out.welcomePack.recoveryInstructions, /Recovery/i);
});

// ── TVG passes recorded on state machine ────────────────────────

test('TEST 19: TVG passes are recorded on the state machine', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  runHatch({ stateMachine: state, registry, gates: goodGates(), profile: { purpclawName: 'Gary' } });
  assert.equal(state.gatesPassed(), true);
  assert.deepEqual(state.missingGates(), []);
});

// ── birth cert carries routing/memory/tools/privacy fields per spec §7

test('TEST 20: birth cert carries spec §7 fields (configuredProviders, routingMode, memoryStatus, toolsStatus, privacyMode, tvgPassed)', () => {
  const { state, registry } = freshFixture();
  readyStateMachine(state);
  const out = runHatch({
    stateMachine: state,
    registry,
    gates: goodGates(),
    profile: {
      purpclawName: 'Gary',
      operator: 'Eddie',
      configuredProviders: ['openrouter/free', 'nvidia_nim/free'],
      routingMode: 'AUTO_FREE',
      memoryStatus: 'local',
      toolsStatus: 'ready',
    },
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.birth.configuredProviders, ['openrouter/free', 'nvidia_nim/free']);
  assert.equal(out.birth.routingMode, 'AUTO_FREE');
  assert.equal(out.birth.memoryStatus, 'local');
  assert.equal(out.birth.toolsStatus, 'ready');
  assert.equal(out.birth.privacyMode, 'LOCAL-FIRST');
  assert.equal(out.birth.tvgPassed, true);
  assert.equal(out.birth.platform && out.birth.platform.length > 0, true);
  assert.equal(typeof out.birth.hostLabel, 'string');
});