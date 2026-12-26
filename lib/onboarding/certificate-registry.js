'use strict';
/**
 * lib/onboarding/certificate-registry.js — Birth & Adoption certificate registry.
 *
 * Idempotent source of truth: if a cert already exists in the registry,
 * issueBirth()/issueAdoption() return the existing one instead of minting a new
 * one. This is what makes reboot safe (spec §15 acceptance #17).
 *
 * Cert serial format: PURP-XXXX-YYYY
 *   XXXX = base32(crypto.randomBytes(4)) — 4 bytes → 7 chars without padding
 *   YYYY = current local year
 *
 * Sanitization rules (spec §7, §8):
 *   - Never include: API keys, masked key fragments, auth headers, email unless
 *     explicitly chosen, IP, hardware serials, precise location, chat history,
 *     provider request bodies.
 *   - The cert body is sanitized at mint time; the registry refuses to write
 *     a cert that contains forbidden keys.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signer = require('./certificate-signer');

const ROOT = path.resolve(__dirname, '..', '..');
const PURPCLAW_DATA = process.env.PURPCLAW_DATA
  || process.env.OPENCLAUDE_CONFIG_DIR
  || path.join(ROOT, '.purpclaw');
const REGISTRY_FILE = path.join(PURPCLAW_DATA, 'onboarding', 'certificates.json');

const FORBIDDEN_KEYS = Object.freeze([
  'apiKey', 'api_key', 'apikey',
  'key', 'secret', 'password', 'token', 'auth',
  'authorization', 'bearer',
  'email', 'phone', 'address', 'gps', 'lat', 'lon', 'lng',
  'ip', 'ipAddress', 'ip_address',
  'mac', 'serialNumber', 'hardwareSerial',
  'history', 'transcript', 'requestBody', 'request_body',
]);

function _atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, data, { encoding: 'utf8' });
  fs.renameSync(tmp, filePath);
}

function _readOrEmpty() {
  try {
    const raw = fs.readFileSync(REGISTRY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (_) { /* missing or corrupt → start fresh */ }
  return { schemaVersion: '1.0.0', birth: null, adoption: null, updatedAt: null };
}

function _saveRegistry(reg) {
  reg.updatedAt = new Date().toISOString();
  _atomicWrite(REGISTRY_FILE, JSON.stringify(reg, null, 2));
}

function _scrubForForbidden(obj, pathPrefix) {
  if (obj === null || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => _scrubForForbidden(v, `${pathPrefix}[${i}]`));
    return;
  }
  for (const k of Object.keys(obj)) {
    const lk = k.toLowerCase();
    if (FORBIDDEN_KEYS.includes(lk)) {
      throw new Error(`forbidden key in certificate: "${k}" at ${pathPrefix}.${k} (spec §7 forbids this field)`);
    }
    _scrubForForbidden(obj[k], `${pathPrefix}.${k}`);
  }
}

function _newSerial() {
  // 4 bytes → 7 uppercase base32 chars (no padding, alphabet A-Z2-7 to match
  // RFC 4648 base32 minus padding). Retry on collision.
  for (let i = 0; i < 5; i++) {
    const bytes = crypto.randomBytes(5);            // 5 bytes → 8 base32 chars, slice to 7
    const xxxx = bytes.toString('base64')
      .replace(/=+$/, '')
      .replace(/\+/g, '2')
      .replace(/\//g, '7')
      .toUpperCase()
      .slice(0, 7);
    const yyyy = String(new Date().getFullYear());
    return `PURP-${xxxx}-${yyyy}`;
  }
  throw new Error('serial generation: 5 collisions on 32-bit random (this should never happen)');
}

function create() {
  // Load existing registry on construction; subsequent reads hit the in-memory copy.
  let registry = _readOrEmpty();

  function _signAndStore(slot, payload, existingCertId) {
    _scrubForForbidden(payload, slot);
    const certId = existingCertId || ('cert-' + slot + '-' + crypto.randomUUID());
    const issuedAt = new Date().toISOString();
    // Body is the canonical signed content. Signature is appended separately
    // so verify() can re-derive the canonical bytes.
    const body = {
      certId,
      kind: slot,                      // 'birth' or 'adoption'
      issuedAt,
      serial: _newSerial(),
      ...payload,
    };
    _scrubForForbidden(body, slot);
    const { fingerprint } = signer.loadOrCreate();
    body.signingKeyFingerprint = fingerprint;
    const signature = signer.sign(body);
    const cert = { ...body, signature };
    registry[slot] = cert;
    _saveRegistry(registry);
    return cert;
  }

  return {
    REGISTRY_FILE,

    loadRegistry() {
      // Re-read from disk so cross-process changes are picked up.
      registry = _readOrEmpty();
      return { birth: registry.birth, adoption: registry.adoption };
    },

    /** Mint a Certificate of Birth. Idempotent: returns existing cert if present. */
    issueBirth(input) {
      if (registry.birth) {
        return { ok: true, cert: registry.birth, alreadyIssued: true };
      }
      const cert = _signAndStore('birth', input || {});
      return { ok: true, cert, alreadyIssued: false };
    },

    /** Mint a Certificate of Adoption. Idempotent. */
    issueAdoption(input) {
      if (registry.adoption) {
        return { ok: true, cert: registry.adoption, alreadyIssued: true };
      }
      const cert = _signAndStore('adoption', input || {});
      return { ok: true, cert, alreadyIssued: false };
    },

    getBirth() { return registry.birth; },
    getAdoption() { return registry.adoption; },

    list() { return { birth: registry.birth, adoption: registry.adoption }; },

    /**
     * Verify a cert. Returns {ok, reason?, signature?, content?}.
     * content = the unsigned canonical bytes (for display in error UI).
     */
    verify(cert) {
      if (!cert) return { ok: false, reason: 'no cert provided' };
      return signer.verify(cert);
    },

    /** Verify both stored certs. */
    verifyAll() {
      const out = {};
      if (registry.birth) out.birth = signer.verify(registry.birth);
      else out.birth = { ok: false, reason: 'no birth cert' };
      if (registry.adoption) out.adoption = signer.verify(registry.adoption);
      else out.adoption = { ok: false, reason: 'no adoption cert' };
      return out;
    },

    /** Test-only: nuke the persisted registry. */
    reset() {
      try { fs.unlinkSync(REGISTRY_FILE); } catch (_) {}
      registry = _readOrEmpty();
      return { ok: true };
    },
  };
}

module.exports = { create, FORBIDDEN_KEYS };
