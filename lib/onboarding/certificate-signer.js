'use strict';
/**
 * lib/onboarding/certificate-signer.js — Local-only Ed25519 signing for hatch certificates.
 *
 * Threat model: certificate tamper-detection by a local operator. NOT a hardware
 * security module, NOT a cloud signer. The signing key is generated on first use
 * and persisted under <PURPCLAW_DATA>/onboarding/signing-key.pem (file mode 0600
 * on POSIX; Windows uses user-profile ACL).
 *
 * Key fingerprint (SHA-256 of the DER-encoded public key) is printed in every
 * certificate so the operator can cross-check that "this cert was signed by the
 * key on THIS machine".
 *
 * Per spec §10: the signing key never leaves the device. No telemetry of the
 * key fingerprint is ever emitted over the wire.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');

function _dataDir() {
  // Resolve at call time so test seams that swap OPENCLAUDE_CONFIG_DIR after
  // module load are honored. Module-load-time const would freeze the path.
  return process.env.PURPCLAW_DATA
    || process.env.OPENCLAUDE_CONFIG_DIR
    || path.join(ROOT, '.purpclaw');
}
function _keyDir() { return path.join(_dataDir(), 'onboarding'); }
function _keyFile() { return path.join(_keyDir(), 'signing-key.pem'); }
function _keyBackup() { return _keyFile() + '.bak'; }
function _keyLock() { return _keyFile() + '.lock'; }

/**
 * Stable JSON serialization. Object keys are sorted at every depth so the
 * canonical bytes are independent of property insertion order. Arrays preserve
 * order (cert fields like `tools` or `routing` are ordered).
 */
function canonicalize(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(canonicalize).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') + '}';
}

function _ensureDir() {
  fs.mkdirSync(_keyDir(), { recursive: true });
}

function _tryLock() {
  // pid-stamped lock with 30s stale-reap, mirrors the pocket-vault pattern.
  const lockPath = _keyLock();
  if (fs.existsSync(lockPath)) {
    const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
    if (ageMs > 30_000) {
      try { fs.unlinkSync(lockPath); } catch (_) {}
    } else {
      return false;
    }
  }
  try {
    fs.writeFileSync(lockPath, `pid=${process.pid} ts=${new Date().toISOString()}\n`, { flag: 'wx' });
    return true;
  } catch (_) {
    return false;
  }
}

function _unlock() {
  try { fs.unlinkSync(_keyLock()); } catch (_) {}
}

function _chmod0600(p) {
  try { fs.chmodSync(p, 0o600); } catch (_) { /* Windows: rely on user-profile ACL */ }
}

/**
 * Loads an existing keypair or generates a new one. Atomic write.
 * Returns { publicKey, privateKey, fingerprint } — both keys are
 * crypto.KeyObject instances (suitable for sign/verify).
 */
function loadOrCreate() {
  _ensureDir();
  const keyFile = _keyFile();

  // Try primary, then backup. Backup exists only for crash-recovery.
  let pem = null;
  try { pem = fs.readFileSync(keyFile, 'utf8'); }
  catch (_) {
    try { pem = fs.readFileSync(_keyBackup(), 'utf8'); }
    catch (_) { /* generate fresh */ }
  }

  if (pem) {
    try {
      const privateKey = crypto.createPrivateKey(pem);
      const publicKey = crypto.createPublicKey(privateKey);
      const der = publicKey.export({ type: 'spki', format: 'der' });
      const fingerprint = crypto.createHash('sha256').update(der).digest('hex');
      return { publicKey, privateKey, fingerprint, fromBackup: !fs.existsSync(keyFile) };
    } catch (e) {
      // Corrupt key. Refuse to overwrite silently — re-throw with context.
      throw new Error(`signing key corrupt at ${keyFile}: ${e.message}`);
    }
  }

  // Generate fresh.
  if (!_tryLock()) {
    throw new Error('signing key creation: lock busy (another process holds it)');
  }
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pemOut = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const tmp = keyFile + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, pemOut, { encoding: 'utf8', mode: 0o600 });
    _chmod0600(tmp);
    fs.renameSync(tmp, keyFile);
    // Mirror to backup so a crash mid-write doesn't lose the key.
    try {
      const tmpBak = _keyBackup() + '.tmp.' + process.pid;
      fs.writeFileSync(tmpBak, pemOut, { encoding: 'utf8', mode: 0o600 });
      _chmod0600(tmpBak);
      fs.renameSync(tmpBak, _keyBackup());
    } catch (_) { /* backup is best-effort */ }
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const fingerprint = crypto.createHash('sha256').update(der).digest('hex');
    return { publicKey, privateKey, fingerprint, fromBackup: false };
  } finally {
    _unlock();
  }
}

let _cached = null;

function _ensure() {
  if (!_cached) _cached = loadOrCreate();
  return _cached;
}

/** Sign canonical JSON bytes. Returns base64 signature. */
function sign(obj) {
  const { privateKey } = _ensure();
  const bytes = Buffer.from(canonicalize(obj), 'utf8');
  // Ed25519: pass null as digest (Ed25519 has no separate hash).
  const sig = crypto.sign(null, bytes, privateKey);
  return sig.toString('base64');
}

/**
 * Verify a signed certificate. The cert object must include `signature` and
 * `signingKeyFingerprint` fields. Returns true iff the signature is valid AND
 * the fingerprint matches the local key.
 *
 * If the local signing key has been rotated and no longer matches the
 * fingerprint on the cert, verify() returns false with reason 'unknown_signer'.
 */
function verify(cert) {
  if (!cert || typeof cert !== 'object') return { ok: false, reason: 'not an object' };
  if (!cert.signature) return { ok: false, reason: 'no signature' };
  if (!cert.signingKeyFingerprint) return { ok: false, reason: 'no fingerprint' };

  // Strip the signature before canonicalizing (we don't sign the sig itself).
  const { signature, ...rest } = cert;
  const canonical = canonicalize(rest);

  let key;
  try { key = _ensure(); }
  catch (e) { return { ok: false, reason: 'local key unavailable: ' + e.message }; }

  if (key.fingerprint !== cert.signingKeyFingerprint) {
    return { ok: false, reason: 'unknown_signer (fingerprint mismatch — different machine or rotated key)' };
  }

  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from(canonical, 'utf8'), key.publicKey, Buffer.from(signature, 'base64'));
  } catch (e) {
    return { ok: false, reason: 'verify error: ' + e.message };
  }
  return valid ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

/** Test-only: clear the in-process cache so loadOrCreate() re-reads from disk. */
function _resetCache() { _cached = null; }

module.exports = {
  canonicalize,
  loadOrCreate,
  sign,
  verify,
  _resetCache,
  get KEY_FILE() { return _keyFile(); },
};
