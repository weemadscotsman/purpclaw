'use strict';
/**
 * lib/__tests__/release-manifest.test.js — Acceptance for the release-manifest module.
 *
 * Covers §28 step 5 (release-manifest schema) + §16 (signing/trust chain):
 *   - validateManifest accepts a clean canonical manifest
 *   - validateManifest rejects every kind of malformed input
 *   - findForbiddenKeyFields / scrubForbidden enforce the §11 zero-key contract
 *   - verifyAsset compares SHA-256 of an on-disk asset against the manifest
 *   - selectComponents enforces the "core cannot be unchecked" rule across
 *     all install modes
 *   - signManifest + verifyManifestSignature round-trip with an Ed25519 keypair
 *   - canonicalJson is deterministic across key order
 *   - buildManifest produces a valid manifest
 *
 * Pure node:test, OPENCLAUDE_CONFIG_DIR → os.tmpdir() isolation.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-release-manifest-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const rm = require('../installer/release-manifest');
const {
  SCHEMA, SUPPORTED_CHANNELS, SUPPORTED_INSTALL_MODES, COMPONENT_IDS, CORE_ID,
  FORBIDDEN_KEY_FIELDS,
  validateManifest, findForbiddenKeyFields, scrubForbidden,
  verifyAsset, sha256,
  selectComponents,
  signManifest, verifyManifestSignature, canonicalJson,
  buildManifest,
} = rm;

// ── Helpers ──────────────────────────────────────────────────────

function goodComponent(over = {}) {
  return {
    id: 'desktop',
    label: 'PurpClaw Desktop',
    default: true,
    required: true,
    asset: 'purpclaw-win-x64.exe',
    sha256: 'a'.repeat(64),
    size: 1024,
    ...over,
  };
}

function goodManifest(over = {}) {
  return {
    schema: SCHEMA,
    version: '1.2.0',
    channel: 'stable',
    publishedAt: '2026-08-26T12:00:00.000Z',
    minWindowsVersion: '10.0.0',
    components: [
      goodComponent({ id: 'desktop', asset: 'purpclaw-win-x64.exe', sha256: 'a'.repeat(64) }),
      goodComponent({ id: 'cli', asset: 'purpclaw-cli-win-x64.exe', sha256: 'b'.repeat(64), required: false, default: true }),
      goodComponent({ id: 'web', asset: 'purpclaw-web-runtime-win-x64.zip', sha256: 'c'.repeat(64), required: false, default: true }),
      goodComponent({ id: 'android', asset: 'purpclaw-mobile-v1.2.0.apk', sha256: 'd'.repeat(64), required: false, default: true }),
    ],
    ...over,
  };
}

// ── Schema + validation ──────────────────────────────────────────

test('TEST 1: validateManifest accepts a clean canonical manifest', () => {
  const r = validateManifest(goodManifest());
  assert.equal(r.ok, true);
  assert.equal(r.errors.length, 0);
});

test('TEST 2: validateManifest rejects wrong schema', () => {
  const r = validateManifest(goodManifest({ schema: 'wrong/v1' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /schema/.test(e)));
});

test('TEST 3: validateManifest rejects non-semver version', () => {
  for (const bad of ['', '1', 'v1.2.0', '1.2', '1.2.x', null, 123]) {
    const r = validateManifest(goodManifest({ version: bad }));
    assert.equal(r.ok, false, `version=${JSON.stringify(bad)} should reject`);
  }
});

test('TEST 4: validateManifest accepts semver with prerelease', () => {
  const r = validateManifest(goodManifest({ version: '1.2.0-beta.1' }));
  assert.equal(r.ok, true);
});

test('TEST 5: validateManifest rejects unknown channel', () => {
  const r = validateManifest(goodManifest({ channel: 'canary' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /channel/.test(e)));
});

test('TEST 6: validateManifest rejects malformed publishedAt', () => {
  const r = validateManifest(goodManifest({ publishedAt: 'not-a-date' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /publishedAt/.test(e)));
});

test('TEST 7: validateManifest rejects empty components', () => {
  const r = validateManifest(goodManifest({ components: [] }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /components must be a non-empty/.test(e)));
});

test('TEST 8: validateManifest rejects missing core (desktop) component', () => {
  const m = goodManifest();
  m.components = m.components.filter(c => c.id !== 'desktop');
  const r = validateManifest(m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /core component/.test(e)));
});

test('TEST 9: validateManifest rejects duplicate component id', () => {
  const m = goodManifest();
  m.components.push({ ...m.components[1], id: 'cli' });
  const r = validateManifest(m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /duplicated/.test(e)));
});

test('TEST 10: validateManifest rejects malformed sha256', () => {
  const m = goodManifest();
  m.components[1].sha256 = 'not-a-hash';
  const r = validateManifest(m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /sha256/.test(e)));
});

test('TEST 11: validateManifest rejects malformed size', () => {
  const m = goodManifest();
  m.components[0].size = -1;
  const r = validateManifest(m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /size/.test(e)));
});

test('TEST 12: validateManifest rejects unknown component id', () => {
  const m = goodManifest();
  m.components.push({ ...m.components[0], id: 'mystery' });
  const r = validateManifest(m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /id must be one of/.test(e)));
});

test('TEST 13: validateManifest rejects null/array input', () => {
  assert.equal(validateManifest(null).ok, false);
  assert.equal(validateManifest(undefined).ok, false);
  assert.equal(validateManifest([]).ok, false);
  assert.equal(validateManifest('manifest').ok, false);
});

// ── Forbidden key fields (§11) ───────────────────────────────────

test('TEST 14: findForbiddenKeyFields detects top-level apiKey', () => {
  const hits = findForbiddenKeyFields({ apiKey: 'sk-leak' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].field, 'apiKey');
});

test('TEST 15: findForbiddenKeyFields detects deeply nested key fields', () => {
  const hits = findForbiddenKeyFields({
    providers: {
      openrouter: { vaultKey: 'x', secret: 's1' },
      nvidia: { nested: { authorization: 'Bearer x' } },
    },
    arr: [{ token: 't' }],
  });
  assert.ok(hits.length >= 4);
  const fields = hits.map(h => h.field).sort();
  assert.ok(fields.includes('providers.openrouter.vaultKey'));
  assert.ok(fields.includes('providers.openrouter.secret'));
  assert.ok(fields.includes('providers.nvidia.nested.authorization'));
  assert.ok(fields.includes('arr[0].token'));
});

test('TEST 16: validateManifest rejects manifest containing forbidden key fields', () => {
  const m = goodManifest();
  m.components[0].vaultKey = 'providers.openrouter.apiKey';
  const r = validateManifest(m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /forbidden key field/.test(e)));
});

test('TEST 17: scrubForbidden replaces forbidden fields with [redacted]', () => {
  const scrubbed = scrubForbidden({
    apiKey: 'sk-leak',
    nested: { secret: 's1', ok: true },
    arr: [{ token: 't', good: 1 }],
  });
  assert.equal(scrubbed.apiKey, '[redacted]');
  assert.equal(scrubbed.nested.secret, '[redacted]');
  assert.equal(scrubbed.nested.ok, true);
  assert.equal(scrubbed.arr[0].token, '[redacted]');
  assert.equal(scrubbed.arr[0].good, 1);
});

test('TEST 18: forbidden-key list covers spec §11 categories', () => {
  for (const field of ['apiKey', 'secret', 'token', 'bearer', 'authorization', 'password', 'privateKey', 'sessionKey', 'vaultKey']) {
    assert.ok(FORBIDDEN_KEY_FIELDS.includes(field));
  }
});

// ── Asset verification ───────────────────────────────────────────

test('TEST 19: verifyAsset accepts a buffer whose SHA-256 matches the manifest', async () => {
  const buf = Buffer.from('hello world');
  const expected = sha256(buf);
  const r = await verifyAsset({ id: 'desktop', sha256: expected }, makeFile(buf));
  assert.equal(r.ok, true);
  assert.equal(r.expected, expected);
});

test('TEST 20: verifyAsset rejects when SHA-256 does not match', async () => {
  const buf = Buffer.from('hello world');
  const wrongSha = '0'.repeat(64);
  const f = await writeAsset(buf);
  const r = await verifyAsset({ id: 'desktop', sha256: wrongSha }, f);
  assert.equal(r.ok, false);
  assert.match(r.reason, /sha256 mismatch/);
});

test('TEST 21: verifyAsset returns a useful error when assetPath missing', async () => {
  const r = await verifyAsset({ id: 'desktop', sha256: 'a'.repeat(64) }, path.join(TMP_BASE, 'no-such-file.bin'));
  assert.equal(r.ok, false);
  assert.match(r.reason, /asset read failed/);
});

test('TEST 22: sha256 returns 64-char lowercase hex digest', () => {
  const h = sha256(Buffer.from('test'));
  assert.match(h, /^[a-f0-9]{64}$/);
});

// ── selectComponents ─────────────────────────────────────────────

test('TEST 23: STANDARD mode selects desktop + cli + web + android (default)', () => {
  const r = selectComponents(goodManifest(), 'STANDARD');
  assert.equal(r.ok, true);
  const ids = r.selected.map(c => c.id).sort();
  assert.deepEqual(ids, ['android', 'cli', 'desktop', 'web']);
  assert.equal(r.dropped.length, 0);
});

test('TEST 24: PORTABLE mode excludes android', () => {
  const r = selectComponents(goodManifest(), 'PORTABLE');
  assert.equal(r.ok, true);
  const ids = r.selected.map(c => c.id).sort();
  assert.deepEqual(ids, ['cli', 'desktop', 'web']);
});

test('TEST 25: CLI_ONLY mode includes core + cli only', () => {
  const r = selectComponents(goodManifest(), 'CLI_ONLY');
  assert.equal(r.ok, true);
  const ids = r.selected.map(c => c.id).sort();
  assert.deepEqual(ids, ['cli', 'desktop']);
});

test('TEST 26: CUSTOM mode without toggles selects only core', () => {
  const r = selectComponents(goodManifest(), 'CUSTOM');
  assert.equal(r.ok, true);
  const ids = r.selected.map(c => c.id).sort();
  assert.deepEqual(ids, ['desktop']);
});

test('TEST 27: userToggledOn adds components not in the preset', () => {
  const r = selectComponents(goodManifest(), 'CLI_ONLY', { userToggledOn: ['web'] });
  assert.equal(r.ok, true);
  const ids = r.selected.map(c => c.id).sort();
  assert.deepEqual(ids, ['cli', 'desktop', 'web']);
});

test('TEST 28: userToggledOff cannot unselect the core (desktop)', () => {
  const r = selectComponents(goodManifest(), 'STANDARD', { userToggledOff: ['desktop'] });
  assert.equal(r.ok, true);
  // desktop is still in selected because CORE_ID rule trumps userToggledOff.
  assert.ok(r.selected.find(c => c.id === 'desktop'));
});

test('TEST 29: required:true components are always installed', () => {
  const m = goodManifest();
  m.components[1].required = true;  // cli is required
  const r = selectComponents(m, 'CUSTOM', { userToggledOff: ['cli'] });
  assert.equal(r.ok, true);
  assert.ok(r.selected.find(c => c.id === 'cli'));
});

test('TEST 30: selectComponents rejects unknown install mode', () => {
  const r = selectComponents(goodManifest(), 'GIGA');
  assert.equal(r.ok, false);
  assert.match(r.reason, /unknown install mode/);
});

// ── Canonical JSON + signing ─────────────────────────────────────

test('TEST 31: canonicalJson is deterministic across key order', () => {
  const a = canonicalJson({ z: 1, a: 2, m: [3, { d: 4, c: 5 }] });
  const b = canonicalJson({ a: 2, m: [3, { c: 5, d: 4 }], z: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":2,"m":[3,{"c":5,"d":4}],"z":1}');
});

test('TEST 32: signManifest + verifyManifestSignature round-trip', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const m = goodManifest();
  const sig = signManifest(m, privateKey);
  assert.equal(sig.ok, true);
  assert.ok(sig.signature.length > 0);
  const verify = verifyManifestSignature(m, sig.signature, publicKey);
  assert.equal(verify.ok, true);
});

test('TEST 33: verifyManifestSignature rejects tampered manifest', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const m = goodManifest();
  const sig = signManifest(m, privateKey);
  const tampered = { ...m, version: '9.9.9' };
  const r = verifyManifestSignature(tampered, sig.signature, publicKey);
  assert.equal(r.ok, false);
});

test('TEST 34: verifyManifestSignature rejects garbage signature', () => {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const r = verifyManifestSignature(goodManifest(), 'not-a-real-sig', publicKey);
  assert.equal(r.ok, false);
});

test('TEST 35: signManifest rejects non-Ed25519 keys', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const r = signManifest(goodManifest(), privateKey);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Ed25519/);
});

test('TEST 36: signManifest survives key re-import from PEM', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const pubPem = publicKey.export({ format: 'pem', type: 'spki' });
  const m = goodManifest();
  const sig = signManifest(m, privPem);
  assert.equal(sig.ok, true);
  const r = verifyManifestSignature(m, sig.signature, pubPem);
  assert.equal(r.ok, true);
});

// ── buildManifest ────────────────────────────────────────────────

test('TEST 37: buildManifest produces a schema-valid manifest', () => {
  const m = buildManifest({
    version: '1.2.0',
    channel: 'stable',
    components: [
      goodComponent(),
      goodComponent({ id: 'cli', asset: 'cli.exe', sha256: 'b'.repeat(64), required: false }),
    ],
  });
  assert.equal(m.schema, SCHEMA);
  assert.equal(m.publishedAt.length > 0, true);
  const r = validateManifest(m);
  assert.equal(r.ok, true);
});

test('TEST 38: buildManifest auto-fills publishedAt with current ISO timestamp', () => {
  const before = new Date().toISOString();
  const m = buildManifest({ version: '1.0.0', channel: 'stable', components: [goodComponent()] });
  const after = new Date().toISOString();
  assert.ok(m.publishedAt >= before && m.publishedAt <= after);
});

// ── Constants exposed ────────────────────────────────────────────

test('TEST 39: SCHEMA / CHANNELS / MODES / IDS / CORE_ID are exported', () => {
  assert.equal(SCHEMA, 'purpclaw.release-manifest/v1');
  assert.deepEqual(SUPPORTED_CHANNELS, ['stable', 'beta', 'nightly']);
  assert.deepEqual(SUPPORTED_INSTALL_MODES, ['STANDARD', 'PORTABLE', 'CLI_ONLY', 'CUSTOM']);
  assert.ok(COMPONENT_IDS.includes('desktop'));
  assert.equal(CORE_ID, 'desktop');
});

// ── Helpers used by the tests above ──────────────────────────────

function makeFile(buf) {
  // synchronous version for tests that don't want to thread — write to TMP_BASE
  const p = path.join(TMP_BASE, 'asset-' + crypto.randomUUID() + '.bin');
  fs.writeFileSync(p, buf);
  return p;
}
async function writeAsset(buf) { return makeFile(buf); }