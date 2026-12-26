'use strict';

/**
 * lib/keyring.js — PURPCLAW OS keyring adapter
 *
 * Stores/retrieves LLM API keys from the OS credential store.
 * Uses node-keytar (Windows Credential Manager / macOS Keychain / libsecret on Linux)
 * when available, and falls back to an AES-256-GCM encrypted JSON file at:
 *   {PURP_DIR}/.purpclaw/keys.encrypted
 *
 * On first import, automatically migrates API keys from .env:
 *   LLM_API_KEY, LLM_API_KEY_2, KIMI_API_KEY, DEEPSEEK_API_KEY,
 *   MINIMAX_API_KEY, GLM_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY,
 *   GEMINI_API_KEY, GROQ_API_KEY, NVIDIA_API_KEY, MISTRAL_API_KEY,
 *   OPENROUTER_API_KEY, TOGETHER_API_KEY, MISTRAL_API_KEY,
 *   SWARM_API_KEY, and NVIDIA_API_KEY_* variants.
 *
 * All keys are stored under PURPCLAW_SERVICE = 'purpclaw'.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PURPCLAW_SERVICE = 'purpclaw';
const FALLBACK_FILE = '.purpclaw/keys.encrypted';
const FALLBACK_PURPOSE = 'purpclaw-keyring-v1';
const ENV_MIGRATION_KEYS = [
  'LLM_API_KEY',          'LLM_API_KEY_2',         'LLM_API_KEY_3',
  'KIMI_API_KEY',         'DEEPSEEK_API_KEY',       'MINIMAX_API_KEY',
  'GLM_API_KEY',          'OPENAI_API_KEY',         'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',       'GROQ_API_KEY',           'NVIDIA_API_KEY',
  'NVIDIA_API_KEY_PURP1', 'NVIDIA_API_KEY_BACKUP1', 'NVIDIA_API_KEY_PURP2',
  'NVIDIA_API_KEY_BACKUP2','NVIDIA_API_KEY_PURP3',  'NVIDIA_API_KEY_BACKUP3',
  'MISTRAL_API_KEY',      'OPENROUTER_API_KEY',     'TOGETHER_API_KEY',
  'SWARM_API_KEY',
];

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function getProjectRoot() {
  // Mirrors lib/paths.js canonicalWorktreeRoot logic
  if (process.env.PURP_DIR) return path.resolve(process.env.PURP_DIR);
  const gitRoot = path.resolve(__dirname, '..');
  const gitMarker = path.join(gitRoot, '.git');
  try {
    const stat = fs.statSync(gitMarker);
    if (!stat.isFile()) return gitRoot;
    const content = fs.readFileSync(gitMarker, 'utf8').trim();
    const match = content.match(/^gitdir:\s*(.+)$/i);
    if (!match) return gitRoot;
    const gitDir = path.resolve(gitRoot, match[1]);
    const normalized = gitDir.replace(/\\/g, '/');
    const idx = normalized.toLowerCase().lastIndexOf('/.git/worktrees/');
    return idx === -1 ? gitRoot : path.resolve(normalized.slice(0, idx));
  } catch {
    return gitRoot;
  }
}

function getFallbackPath() {
  const projectRoot = getProjectRoot();
  return path.join(projectRoot, FALLBACK_FILE);
}

// ---------------------------------------------------------------------------
// Fallback encryption helpers (AES-256-GCM)
// ---------------------------------------------------------------------------

/**
 * Derive an encryption key from the machine-specific secret + a fixed purpose.
 * Falls back to a random key if no machine secret is available (keys are still
 * encrypted at rest — only useful to prevent casual reading of the file).
 */
function _deriveKey() {
  // Combine available machine-specific secrets to form a deterministic key.
  // priority: HERMES_HOME secret > USERPROFILE hash > random (non-deterministic fallback)
  const secrets = [
    process.env.HERMES_HOME,
    process.env.USERPROFILE || process.env.HOME,
    process.env.COMPUTERNAME,
    process.env.USERNAME,
  ].filter(Boolean);

  let material;
  if (secrets.length > 0) {
    material = secrets.join('|');
  } else {
    // Generate a random key — will change every process start, meaning the
    // fallback file becomes unreadable after first write. This is acceptable
    // as a true last-resort fallback on platforms without keytar.
    material = crypto.randomBytes(32).toString('hex');
  }

  return crypto.pbkdf2Sync(material, FALLBACK_PURPOSE, 100_000, 32, 'sha256');
}

function _readFallback() {
  const filePath = getFallbackPath();
  if (!fs.existsSync(filePath)) return {}; // empty store

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const { salt, iv, ciphertext, tag } = JSON.parse(raw);

    const key = _deriveKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));

    let plaintext = '';
    plaintext += decipher.update(ciphertext, 'base64', 'utf8');
    plaintext += decipher.final('utf8');

    return JSON.parse(plaintext); // { [service]: { [account]: secret } }
  } catch {
    // Corrupted or unreadable — treat as empty rather than crashing.
    return {};
  }
}

function _writeFallback(store) {
  const filePath = getFallbackPath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const key = _deriveKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  const plaintext = JSON.stringify(store);
  let ciphertext = '';
  ciphertext += cipher.update(plaintext, 'utf8', 'base64');
  ciphertext += cipher.final('base64');

  const tag = cipher.getAuthTag();

  const payload = JSON.stringify({
    salt: '',         // unused but kept for structure compat
    iv: iv.toString('base64'),
    ciphertext,
    tag: tag.toString('base64'),
  });

  fs.writeFileSync(filePath, payload, { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Keytar adapter — lazy init
// ---------------------------------------------------------------------------

let _keytar = null;
let _keytarError = null;

function _getKeytar() {
  if (_keytar !== null) return _keytar; // cached (even if null = no keytar)

  try {
    _keytar = require('keytar');
    return _keytar;
  } catch (err) {
    _keytarError = err;
    _keytar = null;
    return null;
  }
}

function _usingKeytar() {
  return _getKeytar() !== null;
}

// ---------------------------------------------------------------------------
// Low-level credential operations
// ---------------------------------------------------------------------------

/**
 * Store a secret for (service, account).
 * @param {string} service
 * @param {string} account
 * @param {string} secret
 * @returns {Promise<boolean>} true = stored, false = failed
 */
async function _setCredential(service, account, secret) {
  const kt = _getKeytar();
  if (!kt) return false;
  try {
    await kt.setPassword(service, account, secret);
    return true;
  } catch {
    return false;
  }
}

/**
 * Retrieve a secret for (service, account).
 * @param {string} service
 * @param {string} account
 * @returns {Promise<string|null>}
 */
async function _getCredential(service, account) {
  const kt = _getKeytar();
  if (!kt) return null;
  try {
    return await kt.getPassword(service, account);
  } catch {
    return null;
  }
}

/**
 * Delete a secret for (service, account).
 * @param {string} service
 * @param {string} account
 * @returns {Promise<boolean>} true = deleted, false = not found or failed
 */
async function _deleteCredential(service, account) {
  const kt = _getKeytar();
  if (!kt) return false;
  try {
    return await kt.deletePassword(service, account);
  } catch {
    return false;
  }
}

/**
 * List all credentials for a service.
 * @param {string} service
 * @returns {Promise<Array<{account:string, password:string}>}
 */
async function _listCredentials(service) {
  const kt = _getKeytar();
  if (!kt) return [];
  try {
    return (await kt.findCredentials(service)) || [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Fallback-store helpers
// ---------------------------------------------------------------------------

function _getFallbackStore() {
  return _readFallback(); // synchronous
}

function _setFallback(service, account, secret) {
  const store = _getFallbackStore();
  if (!store[service]) store[service] = {};
  store[service][account] = secret;
  _writeFallback(store);
}

function _getFallback(service, account) {
  const store = _getFallbackStore();
  return (store[service] && store[service][account]) || null;
}

function _deleteFallback(service, account) {
  const store = _getFallbackStore();
  if (!store[service] || !Object.prototype.hasOwnProperty.call(store[service], account)) {
    return false;
  }
  delete store[service][account];
  if (Object.keys(store[service]).length === 0) delete store[service];
  _writeFallback(store);
  return true;
}

function _listFallback(service) {
  const store = _getFallbackStore();
  if (!store[service]) return [];
  return Object.entries(store[service]).map(([account, password]) => ({ account, password }));
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

let _migrationDone = false;

/**
 * Migrate API keys from process.env (loaded from .env) to the keyring.
 * Idempotent — safe to call multiple times.
 */
async function migrateEnvKeys() {
  if (_migrationDone) return;
  _migrationDone = true;

  for (const envKey of ENV_MIGRATION_KEYS) {
    const value = process.env[envKey];
    if (!value || value.trim() === '') continue;

    // Skip obviously placeholder values
    if (value.startsWith('#') || value.startsWith('your-')) continue;

    try {
      await setKey(PURPCLAW_SERVICE, envKey, value);
    } catch {
      // Best-effort migration — do not fail the process.
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Store a key.
 *
 * @param {string} service  - e.g. 'purpclaw'
 * @param {string} account   - e.g. 'LLM_API_KEY'
 * @param {string} key       - the secret value
 * @returns {Promise<boolean>}
 */
async function setKey(service, account, key) {
  const ok = await _setCredential(service, account, key);
  if (ok) return true;

  // Fallback path
  _setFallback(service, account, key);
  return true;
}

/**
 * Retrieve a key.
 *
 * @param {string} service
 * @param {string} account
 * @returns {Promise<string|null>}
 */
async function getKey(service, account) {
  const val = await _getCredential(service, account);
  if (val !== null) return val;
  return _getFallback(service, account);
}

/**
 * Delete a key.
 *
 * @param {string} service
 * @param {string} account
 * @returns {Promise<boolean>} true = deleted, false = not found
 */
async function deleteKey(service, account) {
  const ok = await _deleteCredential(service, account);
  if (ok) return true;
  return _deleteFallback(service, account);
}

/**
 * List all accounts for a service.
 *
 * @param {string} service
 * @returns {Promise<Array<{account:string, key:string}>>}
 */
async function listKeys(service) {
  const creds = await _listCredentials(service);
  const fallbackCreds = _listFallback(service);

  const map = new Map();

  for (const { account, password: key } of creds) {
    map.set(account, key);
  }
  for (const { account, password: key } of fallbackCreds) {
    // keytar takes priority
    if (!map.has(account)) map.set(account, key);
  }

  return Array.from(map.entries()).map(([account, key]) => ({ account, key }));
}

/**
 * Convenience: check whether the keyring backend is keytar (vs fallback).
 * @returns {boolean}
 */
function usingNativeKeyring() {
  return _usingKeytar();
}

/**
 * Attempt to install keytar via npm. Returns true if keytar is now loadable.
 * Call this once during setup if you want to force keytar over fallback.
 *
 * @returns {Promise<boolean>}
 */
async function ensureKeytar() {
  if (_usingKeytar()) return true;

  try {
    const { execSync } = require('child_process');
    // Try to install keytar into the project's node_modules
    const projectRoot = getProjectRoot();
    execSync('npm install --no-fund --no-audit keytar', {
      cwd: projectRoot,
      stdio: 'ignore',
    });
    // Force re-load
    _keytar = null;
    return _getKeytar() !== null;
  } catch {
    return false;
  }
}

// Trigger one-shot migration on first import (top-level await not available in CJS,
// so we fire and forget — migration is idempotent and race-safe).
migrateEnvKeys().catch(() => {});

module.exports = {
  PURPCLAW_SERVICE,
  setKey,
  getKey,
  deleteKey,
  listKeys,
  usingNativeKeyring,
  ensureKeytar,
  migrateEnvKeys,
};
