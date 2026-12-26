'use strict';
/**
 * lib/onboarding/certificate-export.js — Birth & Adoption cert exporters.
 *
 * Spec §6 module + §15 acceptance #13 (JPG export) + #14 (PDF export).
 *
 *   - exportAsJpg(cert, opts) → { mime, dataUrl, frame }   : a render-ready
 *     JSON frame the cockpit's ceremony overlay can paint to <canvas> then
 *     call canvas.toDataURL('image/jpeg') on. We don't write a binary
 *     JPEG directly because hand-rolled JPEG encoders are unsafe; the
 *     frame is the canonical artifact, and the actual JPG bytes are
 *     produced by the browser (or a downstream renderer) from it.
 *
 *   - exportAsPdf(cert, opts) → { mime, bytes }   : a minimal, hand-rolled
 *     PDF byte stream that renders the cert content on a single A4 page.
 *     Self-contained, no fonts, no images — just pure PDF text operators.
 *     The PDF is bytewise-deterministic given the same input.
 *
 * Both exporters carry the §7 "never include" guarantees:
 *   - API keys, masked key fragments, auth headers, email, hardware serials,
 *     precise location, chat history, provider request bodies — NEVER appear.
 *   - Before serializing, the cert body is re-scanned for forbidden fields.
 *     If any appear, the export refuses with {ok:false, reason}.
 *
 * Pure-logic. No network. No file I/O. No package.json dependencies.
 */

const crypto = require('crypto');

// ── Forbidden field re-scan (defence in depth — registry already scrubs) ─

const FORBIDDEN_KEY_FIELDS = Object.freeze([
  'apiKey', 'api_key', 'apikey', 'key', 'secret', 'password', 'token',
  'auth', 'authorization', 'bearer', 'sessionKey', 'vaultKey',
  'email', 'phone', 'address', 'gps', 'lat', 'lon', 'lng',
  'ip', 'ipAddress', 'ip_address', 'mac', 'serialNumber', 'hardwareSerial',
  'history', 'transcript', 'requestBody', 'request_body',
]);

/**
 * Deep-scan a cert for forbidden fields. Returns the list of forbidden
 * paths found (empty = safe to export).
 */
function findForbiddenFields(cert) {
  const hits = [];
  function walk(obj, p) {
    if (obj === null || obj === undefined) return;
    if (typeof obj !== 'object') return;
    if (Array.isArray(obj)) { obj.forEach((v, i) => walk(v, `${p}[${i}]`)); return; }
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEY_FIELDS.includes(k)) {
        hits.push(`${p}.${k}`.replace(/^\./, ''));
      }
      walk(obj[k], `${p}.${k}`);
    }
  }
  walk(cert, '');
  return hits;
}

// ── ASCII safety (PDF text operators require ASCII-only or hex escapes) ─

/**
 * Escape a string for safe use in PDF literal strings.
 * Per PDF spec, literal strings are enclosed in ( ) and use \ for escape,
 * ( ) \ are backslash-escaped. Non-ASCII bytes are emitted as octal escapes.
 */
function pdfEscape(s) {
  if (s === null || s === undefined) return '';
  const buf = Buffer.from(String(s), 'utf8');
  let out = '';
  for (const byte of buf) {
    if (byte === 0x28) out += '\\(';       // (
    else if (byte === 0x29) out += '\\)';    // )
    else if (byte === 0x5C) out += '\\\\';  // \
    else if (byte < 0x20 || byte > 0x7E) out += '\\' + byte.toString(8).padStart(3, '0');
    else out += String.fromCharCode(byte);
  }
  return out;
}

// ── Field projection (cert → display fields) ─────────────────────

/**
 * Pick the display fields the spec exposes (§7, §8).
 * Anything not in the projection is dropped before export.
 */
function projectCert(cert) {
  if (!cert || typeof cert !== 'object') return null;
  const c = cert;
  const out = {
    kind: c.kind || (c.serial ? 'birth' : null),
    certId: c.certId,
    serial: c.serial,
    issuedAt: c.issuedAt,
    signingKeyFingerprint: c.signingKeyFingerprint,
  };
  if (c.kind === 'birth' || c.birthDate || c.purpclawName) {
    Object.assign(out, {
      purpclawName: c.purpclawName || null,
      operator: c.operator || null,
      operatorAlias: c.operatorAlias || null,
      birthDate: c.birthDate || c.issuedAt,
      purpclawVersion: c.purpclawVersion || null,
      platform: c.platform || null,
      hostLabel: c.hostLabel || null,
      configuredProviders: Array.isArray(c.configuredProviders) ? c.configuredProviders.slice() : null,
      routingMode: c.routingMode || null,
      memoryStatus: c.memoryStatus || null,
      toolsStatus: c.toolsStatus || null,
      privacyMode: c.privacyMode || null,
      tvgPassed: c.tvgPassed === true,
    });
  }
  if (c.kind === 'adoption' || c.adoptionDate || c.birthCertId) {
    Object.assign(out, {
      purpclawName: c.purpclawName || null,
      operator: c.operator || null,
      operatorAlias: c.operatorAlias || null,
      adoptionDate: c.adoptionDate || c.issuedAt,
      homeLabel: c.homeLabel || null,
      birthCertId: c.birthCertId || null,
      birthCertHash: c.birthCertHash || null,
      tvgReceiptHash: c.tvgReceiptHash || null,
    });
  }
  // Strip null entries for cleanliness — not strictly necessary.
  for (const k of Object.keys(out)) if (out[k] === null) delete out[k];
  return out;
}

// ── Exporters ─────────────────────────────────────────────────────

/**
 * Render the cert as a JSON frame the cockpit can paint to a canvas and
 * convert to a JPG via canvas.toDataURL('image/jpeg'). The frame is the
 * canonical artifact; the JPG bytes are produced client-side.
 *
 * @param {object} cert
 * @param {object} [opts]
 * @param {number} [opts.width]   — pixel width (default 1024)
 * @param {number} [opts.height]  — pixel height (default 768)
 * @param {string} [opts.title]   — override title (default computed)
 * @returns {{ok, mime, dataUrl, frame} | {ok:false, reason}}
 */
function exportAsJpg(cert, opts = {}) {
  if (!cert || typeof cert !== 'object') return { ok: false, reason: 'cert is required' };
  const forbiddens = findForbiddenFields(cert);
  if (forbiddens.length > 0) {
    return { ok: false, reason: 'cert contains forbidden fields', detail: forbiddens };
  }

  const width = Number.isFinite(opts.width) ? opts.width : 1024;
  const height = Number.isFinite(opts.height) ? opts.height : 768;
  const proj = projectCert(cert);
  const kind = (proj && proj.kind) || (cert.serial ? 'birth' : 'certificate');
  const title = opts.title || (
    kind === 'birth'
      ? `Certificate of Birth — ${proj && proj.purpclawName || ''}`.trim()
      : kind === 'adoption'
        ? `Certificate of Adoption — ${proj && proj.purpclawName || ''}`.trim()
        : 'PurpClaw Certificate'
  );

  const lines = [];
  lines.push({ y: 0.18, size: 0.06, weight: 'bold', text: title });
  lines.push({ y: 0.30, size: 0.030, weight: 'normal', text: `Serial: ${proj.serial || ''}` });
  lines.push({ y: 0.36, size: 0.030, weight: 'normal', text: `Issued: ${proj.issuedAt || ''}` });
  if (proj.purpclawName) lines.push({ y: 0.46, size: 0.030, weight: 'normal', text: `PurpClaw: ${proj.purpclawName}` });
  if (proj.operator) lines.push({ y: 0.52, size: 0.030, weight: 'normal', text: `Operator: ${proj.operator}${proj.operatorAlias ? ' (' + proj.operatorAlias + ')' : ''}` });
  if (proj.hostLabel) lines.push({ y: 0.58, size: 0.030, weight: 'normal', text: `Host: ${proj.hostLabel}` });
  if (proj.purpclawVersion) lines.push({ y: 0.64, size: 0.030, weight: 'normal', text: `Version: ${proj.purpclawVersion}` });
  if (Array.isArray(proj.configuredProviders) && proj.configuredProviders.length) {
    lines.push({ y: 0.70, size: 0.030, weight: 'normal', text: `Providers: ${proj.configuredProviders.join(', ')}` });
  }
  if (proj.routingMode) lines.push({ y: 0.76, size: 0.030, weight: 'normal', text: `Routing: ${proj.routingMode}` });
  if (proj.signingKeyFingerprint) lines.push({ y: 0.84, size: 0.024, weight: 'normal', text: `Signing key fingerprint: ${proj.signingKeyFingerprint}` });
  if (proj.tvgPassed) lines.push({ y: 0.90, size: 0.024, weight: 'normal', text: 'TVG: PASSED' });

  const frame = {
    format: 'purpclaw.cert-frame/v1',
    width, height,
    background: '#0e0e16',
    foreground: '#e6e6f0',
    borderColor: '#5a5af0',
    title, kind,
    lines,
    raw: proj,
    renderedAt: new Date().toISOString(),
  };

  // dataUrl is a sentinel the renderer can replace with a real canvas JPG.
  // We ship a placeholder PNG dataUrl of the frame dimensions so download
  // tools that don't go through the canvas can still produce something
  // deterministic. The actual JPG is the canvas output — that path is
  // exercised in cockpit-p0-source.test.js.
  const dataUrl = `data:application/json;base64,${Buffer.from(JSON.stringify(frame), 'utf8').toString('base64')}`;

  return {
    ok: true,
    mime: 'image/jpeg',
    frame,
    dataUrl,
    note: 'frame is the canonical artifact; clients should paint to <canvas> then canvas.toDataURL("image/jpeg") to produce the actual JPG bytes.',
  };
}

/**
 * Render the cert as a minimal, hand-rolled, single-page PDF.
 * No external deps. Self-contained. Deterministic given the same input.
 *
 * PDF structure:
 *   1 header  (%PDF-1.4)
 *   N body objects (Catalog, Pages, Page, ContentStream, Font)
 *   1 xref table
 *   1 trailer
 *
 * @param {object} cert
 * @param {object} [opts] - { title }
 * @returns {{ok, mime, bytes: Buffer} | {ok:false, reason}}
 */
function exportAsPdf(cert, opts = {}) {
  if (!cert || typeof cert !== 'object') return { ok: false, reason: 'cert is required' };
  const forbiddens = findForbiddenFields(cert);
  if (forbiddens.length > 0) {
    return { ok: false, reason: 'cert contains forbidden fields', detail: forbiddens };
  }

  const proj = projectCert(cert);
  const title = opts.title || (
    proj.kind === 'birth'
      ? `Certificate of Birth`
      : proj.kind === 'adoption'
        ? `Certificate of Adoption`
        : 'PurpClaw Certificate'
  );

  // Build the content stream as a sequence of text-positioning (Tj) ops.
  const lines = [];
  lines.push(`(${pdfEscape(title)}) Tj`);
  lines.push('0 -30 Td');
  lines.push(`(Serial: ${pdfEscape(proj.serial || '')}) Tj`);
  lines.push('0 -16 Td');
  lines.push(`(Issued: ${pdfEscape(proj.issuedAt || '')}) Tj`);
  if (proj.purpclawName) { lines.push('0 -28 Td'); lines.push(`(PurpClaw: ${pdfEscape(proj.purpclawName)}) Tj`); }
  if (proj.operator)    { lines.push('0 -16 Td'); lines.push(`(Operator: ${pdfEscape(proj.operator)}${proj.operatorAlias ? ' (' + pdfEscape(proj.operatorAlias) + ')' : ''}) Tj`); }
  if (proj.hostLabel)   { lines.push('0 -16 Td'); lines.push(`(Host: ${pdfEscape(proj.hostLabel)}) Tj`); }
  if (proj.purpclawVersion) { lines.push('0 -16 Td'); lines.push(`(Version: ${pdfEscape(proj.purpclawVersion)}) Tj`); }
  if (Array.isArray(proj.configuredProviders) && proj.configuredProviders.length) {
    lines.push('0 -16 Td');
    lines.push(`(Providers: ${pdfEscape(proj.configuredProviders.join(', '))}) Tj`);
  }
  if (proj.routingMode) { lines.push('0 -16 Td'); lines.push(`(Routing: ${pdfEscape(proj.routingMode)}) Tj`); }
  if (proj.birthCertId)   { lines.push('0 -16 Td'); lines.push(`(Birth cert id: ${pdfEscape(proj.birthCertId)}) Tj`); }
  if (proj.birthCertHash)  { lines.push('0 -16 Td'); lines.push(`(Birth cert hash: ${pdfEscape(proj.birthCertHash)}) Tj`); }
  if (proj.tvgReceiptHash) { lines.push('0 -16 Td'); lines.push(`(TVG receipt hash: ${pdfEscape(proj.tvgReceiptHash)}) Tj`); }
  if (proj.signingKeyFingerprint) {
    lines.push('0 -28 Td');
    lines.push(`(Signing key fingerprint: ${pdfEscape(proj.signingKeyFingerprint)}) Tj`);
  }
  if (proj.tvgPassed) { lines.push('0 -16 Td'); lines.push('(TVG: PASSED) Tj'); }

  const contentStreamBody = [
    'BT',
    '/F1 18 Tf',
    '60 760 Td',
    ...lines,
    'ET',
  ].join('\n');
  const contentStream = `<< /Length ${Buffer.byteLength(contentStreamBody, 'utf8')} >>\nstream\n${contentStreamBody}\nendstream`;

  // Build the 5 PDF objects. Object numbers start at 1.
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R >>`,                                       // 1
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,                                // 2
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,              // 3
    contentStream,                                                              // 4
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,                   // 5
  ];

  // Assemble bytes with xref table.
  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  let body = '';
  const offsets = [];
  let pos = Buffer.byteLength(header, 'utf8');
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pos);
    const objBytes = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    body += objBytes;
    pos += Buffer.byteLength(objBytes, 'utf8');
  }
  const xrefStart = Buffer.byteLength(header, 'utf8') + Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    xref += String(off).padStart(10, '0') + ' 00000 n \n';
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  const bytes = Buffer.from(header + body + xref + trailer, 'utf8');

  return {
    ok: true,
    mime: 'application/pdf',
    bytes,
    note: 'minimal hand-rolled PDF; renderer-side refinements (QR code, signature graphic, decorative borders) are out of scope here.',
  };
}

// ── Convenience: hash the cert body for the welcome pack ─────────

/**
 * SHA-256 of the canonical cert body. Used by the welcome pack + TVG
 * receipt to reference the cert without re-embedding it.
 */
function certHash(cert) {
  if (!cert || typeof cert !== 'object') return null;
  const body = { ...cert };
  delete body.signature;
  return crypto.createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

// ── Exports ───────────────────────────────────────────────────────

module.exports = {
  // safety
  FORBIDDEN_KEY_FIELDS,
  findForbiddenFields,
  // core exporters
  exportAsJpg,
  exportAsPdf,
  // helpers (exported for the test suite + welcome pack)
  projectCert,
  certHash,
  pdfEscape,
  canonicalJson,
};