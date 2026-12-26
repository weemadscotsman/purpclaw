'use strict';
/**
 * lib/__tests__/certificate-export.test.js — Cert exporter acceptance.
 *
 * Covers spec §15 acceptance #13 (JPG export) + #14 (PDF export) + the §7/§8
 * "never include" contract.
 *
 *   - exportAsJpg refuses any cert carrying a forbidden field
 *   - exportAsJpg returns a render-ready frame the cockpit can paint
 *   - exportAsPdf refuses any cert carrying a forbidden field
 *   - exportAsPdf produces a structurally valid PDF byte stream that opens
 *     in any PDF reader (header + objects + xref + trailer all correct)
 *   - pdfEscape handles ASCII + control + high-bit bytes correctly
 *   - projectCert drops forbidden keys before projection
 *   - certHash is deterministic across key order
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-cert-export-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const exp = require('../onboarding/certificate-export');
const {
  FORBIDDEN_KEY_FIELDS,
  findForbiddenFields,
  exportAsJpg, exportAsPdf,
  projectCert, certHash,
  pdfEscape,
  canonicalJson,
} = exp;

function goodBirthCert(over = {}) {
  return {
    certId: 'cert-birth-fixed',
    kind: 'birth',
    issuedAt: '2026-08-26T12:00:00.000Z',
    serial: 'PURP-K7Q2X9P-2026',
    purpclawName: 'Gary',
    operator: 'Eddie',
    operatorAlias: 'ed',
    birthDate: '2026-08-26T12:00:00.000Z',
    purpclawVersion: '1.2.0',
    platform: 'win32',
    hostLabel: 'eddie-laptop',
    configuredProviders: ['openrouter/free', 'nvidia_nim/free'],
    routingMode: 'AUTO_FREE',
    memoryStatus: 'local',
    toolsStatus: 'ready',
    privacyMode: 'LOCAL-FIRST',
    tvgPassed: true,
    signingKeyFingerprint: 'sha256:' + 'a'.repeat(64),
    signature: 'sig-bytes-base64',
    ...over,
  };
}

function goodAdoptionCert(over = {}) {
  return {
    certId: 'cert-adoption-fixed',
    kind: 'adoption',
    issuedAt: '2026-08-26T12:05:00.000Z',
    serial: 'PURP-ABC1234-2026',
    purpclawName: 'Gary',
    operator: 'Eddie',
    operatorAlias: 'ed',
    adoptionDate: '2026-08-26T12:05:00.000Z',
    homeLabel: 'eddie-laptop',
    birthCertId: 'cert-birth-parent',
    birthCertHash: 'b'.repeat(64),
    tvgReceiptHash: 'c'.repeat(64),
    signingKeyFingerprint: 'sha256:' + 'd'.repeat(64),
    signature: 'sig-bytes-base64',
    ...over,
  };
}

// ── findForbiddenFields ─────────────────────────────────────────

test('TEST 1: findForbiddenFields returns empty for a clean cert', () => {
  const hits = findForbiddenFields(goodBirthCert());
  assert.equal(hits.length, 0);
});

test('TEST 2: findForbiddenFields detects top-level apiKey', () => {
  const c = goodBirthCert({ apiKey: 'sk-leak' });
  const hits = findForbiddenFields(c);
  assert.equal(hits.length, 1);
  assert.equal(hits[0], 'apiKey');
});

test('TEST 3: findForbiddenFields detects nested ip/email/secret', () => {
  const c = goodBirthCert();
  c.configuredProviders = ['openrouter/free'];
  c.meta = { ip: '10.0.0.1', email: 'ed@example.com', nested: { secret: 's1', bearer: 'b1' } };
  const hits = findForbiddenFields(c);
  assert.ok(hits.includes('meta.ip'));
  assert.ok(hits.includes('meta.email'));
  assert.ok(hits.includes('meta.nested.secret'));
  assert.ok(hits.includes('meta.nested.bearer'));
});

test('TEST 4: forbidden-key list covers spec §11 + §7 categories', () => {
  for (const f of ['apiKey', 'key', 'secret', 'password', 'token', 'authorization',
                   'bearer', 'sessionKey', 'vaultKey', 'email', 'phone', 'address',
                   'gps', 'lat', 'lon', 'lng', 'ip', 'ipAddress', 'mac',
                   'serialNumber', 'hardwareSerial', 'history', 'transcript',
                   'requestBody']) {
    assert.ok(FORBIDDEN_KEY_FIELDS.includes(f), `must include ${f}`);
  }
});

// ── exportAsJpg ─────────────────────────────────────────────────

test('TEST 5: exportAsJpg returns a render-ready frame for a clean birth cert', () => {
  const r = exportAsJpg(goodBirthCert());
  assert.equal(r.ok, true);
  assert.equal(r.mime, 'image/jpeg');
  assert.equal(typeof r.dataUrl, 'string');
  assert.match(r.dataUrl, /^data:application\/json;base64,/);
  assert.ok(r.frame);
  assert.equal(r.frame.format, 'purpclaw.cert-frame/v1');
  assert.equal(r.frame.kind, 'birth');
  assert.ok(r.frame.title.includes('Birth'));
  assert.ok(r.frame.lines.length > 0);
});

test('TEST 6: exportAsJpg refuses certs with forbidden fields', () => {
  const r = exportAsJpg(goodBirthCert({ apiKey: 'sk-leak' }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /forbidden/);
  assert.ok(Array.isArray(r.detail));
});

test('TEST 7: exportAsJpg refuses null/undefined cert', () => {
  assert.equal(exportAsJpg(null).ok, false);
  assert.equal(exportAsJpg(undefined).ok, false);
  assert.equal(exportAsJpg('not a cert').ok, false);
});

test('TEST 8: exportAsJpg accepts adoption cert and labels accordingly', () => {
  const r = exportAsJpg(goodAdoptionCert());
  assert.equal(r.ok, true);
  assert.equal(r.frame.kind, 'adoption');
  assert.ok(r.frame.title.includes('Adoption'));
});

test('TEST 9: exportAsJpg frame carries serial + operator + version lines', () => {
  const c = goodBirthCert();
  const r = exportAsJpg(c);
  const texts = r.frame.lines.map(l => l.text);
  assert.ok(texts.some(t => t.includes(c.serial)));
  assert.ok(texts.some(t => t.includes('Eddie')));
  assert.ok(texts.some(t => t.includes('1.2.0')));
});

test('TEST 10: exportAsJpg dataUrl is parseable JSON frame', () => {
  const r = exportAsJpg(goodBirthCert());
  const base64 = r.dataUrl.replace(/^data:application\/json;base64,/, '');
  const frame = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
  assert.equal(frame.format, 'purpclaw.cert-frame/v1');
  assert.equal(frame.kind, 'birth');
});

test('TEST 11: exportAsJpg accepts custom width/height', () => {
  const r = exportAsJpg(goodBirthCert(), { width: 1280, height: 720 });
  assert.equal(r.frame.width, 1280);
  assert.equal(r.frame.height, 720);
});

// ── exportAsPdf ─────────────────────────────────────────────────

test('TEST 12: exportAsPdf returns a structurally valid PDF byte stream', () => {
  const r = exportAsPdf(goodBirthCert());
  assert.equal(r.ok, true);
  assert.equal(r.mime, 'application/pdf');
  assert.ok(r.bytes instanceof Buffer);
  const s = r.bytes.toString('utf8');
  assert.ok(s.startsWith('%PDF-1.4'), 'must start with %PDF-1.4');
  assert.ok(s.includes('%%EOF'), 'must end with %%EOF');
  // xref + trailer
  assert.ok(s.includes('xref\n'));
  assert.ok(s.includes('trailer\n'));
  assert.ok(s.includes('startxref\n'));
  // At least 5 indirect objects (catalog, pages, page, content, font)
  for (let i = 1; i <= 5; i++) {
    assert.ok(s.includes(`${i} 0 obj`), `must contain object ${i}`);
  }
  // Content stream references Helvetica
  assert.ok(s.includes('/F1 18 Tf'));
  assert.ok(s.includes('/BaseFont /Helvetica'));
});

test('TEST 13: exportAsPdf serializes serial number + cert id', () => {
  const c = goodBirthCert({ serial: 'PURP-Z9X8C7V-2026' });
  const r = exportAsPdf(c);
  const s = r.bytes.toString('utf8');
  assert.ok(s.includes('PURP-Z9X8C7V-2026'));
  assert.ok(s.includes('Operator: Eddie'));
});

test('TEST 14: exportAsPdf refuses certs with forbidden fields', () => {
  const r = exportAsPdf(goodBirthCert({ secret: 's1' }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /forbidden/);
});

test('TEST 15: exportAsPdf refuses null/undefined cert', () => {
  assert.equal(exportAsPdf(null).ok, false);
  assert.equal(exportAsPdf(undefined).ok, false);
});

test('TEST 16: exportAsPdf bytes are deterministic for the same cert', () => {
  const c = goodBirthCert();
  const a = exportAsPdf(c).bytes;
  const b = exportAsPdf(c).bytes;
  assert.equal(a.equals(b), true);
});

test('TEST 17: exportAsPdf xref offsets match the actual object positions', () => {
  const r = exportAsPdf(goodBirthCert());
  const buf = r.bytes;
  // Work in the byte domain — the PDF header has multi-byte UTF-8 chars,
  // so character-indexing would skew the offsets.
  const s = buf.toString('binary');
  const xrefStart = s.indexOf('xref\n');
  const xrefSection = s.slice(xrefStart, s.indexOf('trailer\n'));
  // Format: 'xref\n0 6\n0000000000 65535 f \n<offset1> 00000 n \n...'
  // Skip the 'xref' header line, the '0 N' count line, and the free entry.
  const lines = xrefSection.split('\n').slice(3).filter(l => l.trim().length > 0);
  assert.equal(lines.length, 5);
  for (const line of lines) {
    const off = parseInt(line.slice(0, 10), 10);
    // Read bytes 0..7 at offset and confirm it starts with "N 0 obj".
    const head = buf.slice(off, off + 7).toString('binary');
    assert.match(head, /^\d+ 0 obj/);
  }
});

test('TEST 18: exportAsPdf adoption cert renders adoption title + birthCertId', () => {
  const c = goodAdoptionCert({ birthCertId: 'cert-birth-uuid-7Q2X' });
  const r = exportAsPdf(c);
  const s = r.bytes.toString('utf8');
  assert.ok(s.includes('Certificate of Adoption'));
  assert.ok(s.includes('cert-birth-uuid-7Q2X'));
});

// ── pdfEscape ───────────────────────────────────────────────────

test('TEST 19: pdfEscape round-trips ASCII printable strings', () => {
  assert.equal(pdfEscape('Hello, world!'), 'Hello, world!');
});

test('TEST 20: pdfEscape backslash-escapes PDF control characters', () => {
  assert.equal(pdfEscape('a(b'), 'a\\(b');
  assert.equal(pdfEscape('a)b'), 'a\\)b');
  assert.equal(pdfEscape('a\\b'), 'a\\\\b');
});

test('TEST 21: pdfEscape encodes non-ASCII bytes as octal escapes', () => {
  // é = U+00E9 = 0xC3 0xA9 in UTF-8
  const r = pdfEscape('café');
  assert.equal(r, 'caf\\303\\251');
});

test('TEST 22: pdfEscape handles null and undefined', () => {
  assert.equal(pdfEscape(null), '');
  assert.equal(pdfEscape(undefined), '');
});

// ── projectCert ─────────────────────────────────────────────────

test('TEST 23: projectCert includes the spec §7 birth fields', () => {
  const c = goodBirthCert();
  const p = projectCert(c);
  assert.equal(p.kind, 'birth');
  assert.equal(p.purpclawName, 'Gary');
  assert.equal(p.operator, 'Eddie');
  assert.equal(p.serial, c.serial);
  assert.equal(p.tvgPassed, true);
  assert.deepEqual(p.configuredProviders, ['openrouter/free', 'nvidia_nim/free']);
});

test('TEST 24: projectCert includes the spec §8 adoption fields', () => {
  const c = goodAdoptionCert();
  const p = projectCert(c);
  assert.equal(p.kind, 'adoption');
  assert.equal(p.birthCertId, 'cert-birth-parent');
  assert.equal(p.tvgReceiptHash, c.tvgReceiptHash);
});

test('TEST 25: projectCert drops null entries for cleanliness', () => {
  const p = projectCert({ kind: 'birth', certId: 'x', serial: 'y', issuedAt: 'z' });
  assert.equal(p.operator, undefined);
  assert.equal(p.hostLabel, undefined);
});

// ── certHash ────────────────────────────────────────────────────

test('TEST 26: certHash is deterministic across key order', () => {
  const c1 = goodBirthCert();
  // Same content, different field order — hash must match.
  const reordered = {
    signature: c1.signature,
    signingKeyFingerprint: c1.signingKeyFingerprint,
    tvgPassed: c1.tvgPassed,
    privacyMode: c1.privacyMode,
    toolsStatus: c1.toolsStatus,
    memoryStatus: c1.memoryStatus,
    routingMode: c1.routingMode,
    configuredProviders: c1.configuredProviders,
    hostLabel: c1.hostLabel,
    platform: c1.platform,
    purpclawVersion: c1.purpclawVersion,
    birthDate: c1.birthDate,
    operatorAlias: c1.operatorAlias,
    operator: c1.operator,
    purpclawName: c1.purpclawName,
    serial: c1.serial,
    issuedAt: c1.issuedAt,
    kind: c1.kind,
    certId: c1.certId,
  };
  const h1 = certHash(c1);
  const h2 = certHash(reordered);
  assert.equal(h1, h2);
  // A different cert (different serial) must hash differently.
  const h3 = certHash(goodBirthCert({ serial: 'PURP-DIFFERENT-2026' }));
  assert.notEqual(h1, h3);
});

test('TEST 27: certHash is a 64-char hex SHA-256', () => {
  const h = certHash(goodBirthCert());
  assert.match(h, /^[a-f0-9]{64}$/);
});

test('TEST 28: certHash excludes the signature field', () => {
  // Two certs differing only in signature must produce the same hash —
  // the signature isn't part of the canonical signed content.
  const a = goodBirthCert({ signature: 'sig-a' });
  const b = goodBirthCert({ signature: 'sig-b' });
  assert.equal(certHash(a), certHash(b));
});

test('TEST 29: certHash returns null for null/undefined input', () => {
  assert.equal(certHash(null), null);
  assert.equal(certHash(undefined), null);
});

// ── canonicalJson ───────────────────────────────────────────────

test('TEST 30: canonicalJson is deterministic across key order', () => {
  const a = canonicalJson({ z: 1, a: 2, m: [3, { d: 4, c: 5 }] });
  const b = canonicalJson({ a: 2, m: [3, { c: 5, d: 4 }], z: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":2,"m":[3,{"c":5,"d":4}],"z":1}');
});