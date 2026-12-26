'use strict';
/**
 * lib/__tests__/certificate-registry.test.js — Registry idempotency + reboot safety + offline verify.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-registry-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const registryMod = require('../onboarding/certificate-registry');
const signer = require('../onboarding/certificate-signer');
const { create, FORBIDDEN_KEYS } = registryMod;

function freshRegistry() {
  const regFile = path.join(TMP_BASE, 'onboarding', 'certificates.json');
  try { fs.unlinkSync(regFile); } catch (_) {}
  signer._resetCache();
  const keyFile = signer.KEY_FILE;
  try { fs.unlinkSync(keyFile); } catch (_) {}
  try { fs.unlinkSync(keyFile + '.bak'); } catch (_) {}
  return create();
}

const sampleBirth = {
  purpclawName: 'Gary',
  operatorDisplayName: 'Eddie',
  operatorAlias: 'ed',
  platform: 'win32 10.0.26100',
  hostLabel: 'eddie-laptop',
  purpclawVersion: '1.2.0',
  configuredProviders: ['openrouter/free', 'nvidia/llama-3.1-8b-instruct'],
  routingMode: 'AUTO',
  memoryStatus: 'local',
  toolsStatus: 'ready',
  privacyMode: 'LOCAL-FIRST',
  tvgPassed: true,
};

const sampleAdoption = {
  purpclawName: 'Gary',
  operatorDisplayName: 'Eddie',
  homeLabel: 'eddie-laptop',
};

test('TEST 1: issueBirth mints a valid cert on first call', () => {
  const r = freshRegistry();
  const out = r.issueBirth(sampleBirth);
  assert.equal(out.ok, true);
  assert.equal(out.alreadyIssued, false);
  assert.match(out.cert.serial, /^PURP-[A-Z0-9]{7}-\d{4}$/);
  assert.equal(out.cert.purpclawName, 'Gary');
});

test('TEST 2: issueBirth is idempotent — second call returns existing cert', () => {
  const r = freshRegistry();
  const a = r.issueBirth(sampleBirth);
  const b = r.issueBirth({ ...sampleBirth, purpclawName: 'Different' }); // try to mint again
  assert.equal(b.alreadyIssued, true);
  assert.equal(a.cert.certId, b.cert.certId);
  assert.equal(b.cert.purpclawName, 'Gary'); // original name preserved, not overwritten
});

test('TEST 3: reboot — registry survives a fresh instance reading from disk', () => {
  const a = freshRegistry();
  const first = a.issueBirth(sampleBirth);
  // Now drop 'a' and create a new registry from the same dir.
  const b = create();
  const listed = b.list();
  assert.ok(listed.birth);
  assert.equal(listed.birth.certId, first.cert.certId);
});

test('TEST 4: issued cert verifies (offline, with local key)', () => {
  const r = freshRegistry();
  const out = r.issueBirth(sampleBirth);
  const v = r.verify(out.cert);
  assert.equal(v.ok, true);
});

test('TEST 5: tampering a stored cert breaks verification', () => {
  const r = freshRegistry();
  const out = r.issueBirth(sampleBirth);
  const tampered = { ...out.cert, purpclawName: 'Mallory' };
  const v = r.verify(tampered);
  assert.equal(v.ok, false);
});

test('TEST 6: forbidden keys in cert input are refused at mint time', () => {
  const r = freshRegistry();
  const evil = { ...sampleBirth, apiKey: 'sk-evil-1234' };
  assert.throws(() => r.issueBirth(evil), /forbidden key/);
  const evil2 = { ...sampleBirth, nested: { authorization: 'Bearer x' } };
  // For adoption since birth is consumed.
  // Reset to test the adoption path's scrubber too.
  r.reset();
  assert.throws(() => r.issueBirth(evil2), /forbidden key/);
});

test('TEST 7: adoption cert immediately follows birth', () => {
  const r = freshRegistry();
  const b = r.issueBirth(sampleBirth);
  const a = r.issueAdoption({ ...sampleAdoption, birthCertId: b.cert.certId, birthCertHash: b.cert.serial });
  assert.equal(a.ok, true);
  assert.match(a.cert.serial, /^PURP-[A-Z0-9]{7}-\d{4}$/);
  const listed = r.list();
  assert.ok(listed.birth);
  assert.ok(listed.adoption);
  assert.equal(r.verify(listed.birth).ok, true);
  assert.equal(r.verify(listed.adoption).ok, true);
});

test('TEST 8: verifyAll reports both certs', () => {
  const r = freshRegistry();
  r.issueBirth(sampleBirth);
  r.issueAdoption(sampleAdoption);
  const v = r.verifyAll();
  assert.equal(v.birth.ok, true);
  assert.equal(v.adoption.ok, true);
});

test('TEST 9: reset() nukes the registry', () => {
  const r = freshRegistry();
  r.issueBirth(sampleBirth);
  r.reset();
  assert.equal(r.getBirth(), null);
  // And on disk.
  const NO = create();
  assert.equal(NO.getBirth(), null);
});

test('TEST 10: spec acceptance #17 — reboot creates no duplicate certs', () => {
  // Boot #1
  let r = freshRegistry();
  const first = r.issueBirth(sampleBirth);
  // Simulate reboot by recreating the registry instance (in-memory cache dropped,
  // but persisted file remains).
  r = create();
  // Try to mint again — should be a no-op.
  const second = r.issueBirth(sampleBirth);
  assert.equal(second.cert.certId, first.cert.certId, 'no duplicate cert on reboot');
});

test('TEST 11: spec acceptance #18 — certificates verify offline (different signing key)', () => {
  const r = freshRegistry();
  const out = r.issueBirth(sampleBirth);
  // Now simulate "moved to a new machine" by clearing the signing key
  // and pointing PURPCLAW_DATA / OPENCLAUDE_CONFIG_DIR elsewhere. The verifier
  // should refuse because the local key fingerprint won't match.
  const OTHER_BASE = path.join(os.tmpdir(), 'purpclaw-other-machine-' + crypto.randomUUID());
  fs.mkdirSync(OTHER_BASE, { recursive: true });
  const savedCfg = process.env.OPENCLAUDE_CONFIG_DIR;
  const savedData = process.env.PURPCLAW_DATA;
  process.env.OPENCLAUDE_CONFIG_DIR = OTHER_BASE;
  process.env.PURPCLAW_DATA = OTHER_BASE;
  signer._resetCache();
  try {
    const v = signer.verify(out.cert);
    assert.equal(v.ok, false);
    assert.match(v.reason, /unknown_signer/);
  } finally {
    process.env.OPENCLAUDE_CONFIG_DIR = savedCfg;
    process.env.PURPCLAW_DATA = savedData;
    signer._resetCache();
  }
});
