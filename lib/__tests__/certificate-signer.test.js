'use strict';
/**
 * lib/__tests__/certificate-signer.test.js — Ed25519 signer roundtrip + tamper-detection.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-signer-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const signer = require('../onboarding/certificate-signer');

test('TEST 1: canonicalize sorts keys at every depth', () => {
  const a = signer.canonicalize({ b: 1, a: 2, nested: { y: 1, x: 2 } });
  const b = signer.canonicalize({ a: 2, nested: { x: 2, y: 1 }, b: 1 });
  assert.equal(a, b);
  // Verify the keys really are sorted.
  assert.match(a, /^\{"a":2,"b":1,"nested":\{"x":2,"y":1\}\}$/);
});

test('TEST 2: canonicalize preserves array order', () => {
  const a = signer.canonicalize({ tags: ['z', 'a', 'm'] });
  assert.equal(a, '{"tags":["z","a","m"]}');
});

test('TEST 3: loadOrCreate generates an Ed25519 keypair on first call', () => {
  signer._resetCache();
  const k = signer.loadOrCreate();
  assert.ok(k.publicKey);
  assert.ok(k.privateKey);
  assert.match(k.fingerprint, /^[a-f0-9]{64}$/);
  // Key file written.
  assert.ok(fs.existsSync(signer.KEY_FILE));
});

test('TEST 4: second loadOrCreate returns the same fingerprint (persistence)', () => {
  signer._resetCache();
  const a = signer.loadOrCreate();
  const b = signer.loadOrCreate();
  assert.equal(a.fingerprint, b.fingerprint);
});

test('TEST 5: sign + verify roundtrip succeeds', () => {
  signer._resetCache();
  const cert = {
    certId: 'cert-birth-001',
    kind: 'birth',
    purpclawName: 'Gary',
    issuedAt: new Date().toISOString(),
    serial: 'PURP-XXXX-2026',
    signingKeyFingerprint: signer.loadOrCreate().fingerprint,
  };
  const sig = signer.sign(cert);
  const signed = { ...cert, signature: sig };
  const r = signer.verify(signed);
  assert.equal(r.ok, true, 'verify should succeed on a freshly signed cert');
});

test('TEST 6: tampering a single field breaks verification', () => {
  signer._resetCache();
  const fp = signer.loadOrCreate().fingerprint;
  const cert = {
    certId: 'cert-birth-002',
    kind: 'birth',
    purpclawName: 'Gary',
    issuedAt: '2026-08-26T10:00:00.000Z',
    serial: 'PURP-YYYY-2026',
    signingKeyFingerprint: fp,
  };
  const sig = signer.sign(cert);
  // Tamper: change the name after signing.
  const tampered = { ...cert, signature: sig, purpclawName: 'NotGary' };
  const r = signer.verify(tampered);
  assert.equal(r.ok, false, 'verify must fail on tampered cert');
  assert.match(r.reason, /signature mismatch/);
});

test('TEST 7: unknown signing key fingerprint → unknown_signer reason', () => {
  signer._resetCache();
  const fp = signer.loadOrCreate().fingerprint;
  const cert = {
    certId: 'cert-birth-003',
    kind: 'birth',
    purpclawName: 'Gary',
    issuedAt: '2026-08-26T10:00:00.000Z',
    serial: 'PURP-ZZZZ-2026',
    signingKeyFingerprint: fp,
  };
  const sig = signer.sign(cert);
  // Different fingerprint (e.g., cert from another machine).
  const foreign = { ...cert, signature: sig, signingKeyFingerprint: 'a'.repeat(64) };
  const r = signer.verify(foreign);
  assert.equal(r.ok, false);
  assert.match(r.reason, /unknown_signer/);
});

test('TEST 8: missing signature is refused with a clear reason', () => {
  signer._resetCache();
  const r = signer.verify({ certId: 'x', signingKeyFingerprint: 'a'.repeat(64) });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no signature/);
});

test('TEST 9: signing is deterministic across re-ordering of input keys', () => {
  signer._resetCache();
  const a = { b: 1, a: 2, nested: { y: 1, x: 2 } };
  const b = { a: 2, nested: { x: 2, y: 1 }, b: 1 };
  const sigA = signer.sign(a);
  const sigB = signer.sign(b);
  assert.equal(sigA, sigB);
});
