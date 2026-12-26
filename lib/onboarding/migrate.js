'use strict';
/**
 * lib/onboarding/migrate.js — §19.3 step 4 (existing-install detector).
 *
 * Decides whether the current .purpclaw/onboarding/ tree looks like:
 *   READY          — state.json exists, state == COMPLETE. Nothing to do.
 *   RESUMABLE      — state.json exists, state pre-COMPLETE. Offer Resume.
 *   ORPHAN_CERTS   — state.json missing, certificates.json present. Rebuild
 *                    state.json from certs, mark COMPLETE + migratedAt.
 *   CORRUPT        — state.json present but invalid. Move aside, keep certs,
 *                    start fresh.
 *   FRESH          — no state.json, no certs. No action; wizard starts.
 *
 * Writes a receipt: .purpclaw/onboarding/migration-receipt.json so the
 * operator can audit what happened and `purpclaw onboarding status` can
 * surface it.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PURPCLAW_DATA = process.env.PURPCLAW_DATA
  || process.env.OPENCLAUDE_CONFIG_DIR
  || path.join(ROOT, '.purpclaw');
const STATE_FILE = path.join(PURPCLAW_DATA, 'onboarding', 'state.json');
const CERTS_FILE = path.join(PURPCLAW_DATA, 'onboarding', 'certificates.json');
const RECEIPT_FILE = path.join(PURPCLAW_DATA, 'onboarding', 'migration-receipt.json');
const STATE_SCHEMA = '1.0.0';

const VALID_STATES = new Set([
  'WELCOME', 'USER_PROFILE', 'NAME_PURPCLAW', 'PRIVACY_PROMISE', 'VAULT_INIT',
  'TVG_G1_IDENTITY', 'TVG_G2_RUNTIME', 'TVG_G3_PRIVACY', 'HATCH_SEAL',
  'HATCH_CELEBRATION', 'BIRTH_CERTIFICATE', 'ADOPTION_CEREMONY',
  'ADOPTION_CERTIFICATE', 'WELCOME_PACK', 'COMPLETE',
]);

function _readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
}

function _atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, data, { encoding: 'utf8' });
  fs.renameSync(tmp, filePath);
}

function _validateState(persisted) {
  if (!persisted || typeof persisted !== 'object') return 'not an object';
  if (persisted.schemaVersion !== STATE_SCHEMA) return `unknown schemaVersion ${persisted.schemaVersion}`;
  if (!VALID_STATES.has(persisted.state)) return `unknown state ${persisted.state}`;
  return null;
}

/**
 * Compute migration status WITHOUT mutating anything.
 * @returns {{ status, reason, details }}
 */
function detect() {
  const state = _readJsonSafe(STATE_FILE);
  const certs = _readJsonSafe(CERTS_FILE);

  if (state) {
    const err = _validateState(state);
    if (err) {
      return { status: 'CORRUPT', reason: err, details: { stateFile: STATE_FILE, certsPresent: !!certs } };
    }
    if (state.state === 'COMPLETE') {
      return { status: 'READY', reason: 'state == COMPLETE', details: { stateFile: STATE_FILE, certsPresent: !!certs } };
    }
    return { status: 'RESUMABLE', reason: `state == ${state.state}`, details: { stateFile: STATE_FILE, certsPresent: !!certs, currentState: state.state } };
  }
  if (certs) {
    return { status: 'ORPHAN_CERTS', reason: 'certs present, state.json missing', details: { certsFile: CERTS_FILE } };
  }
  return { status: 'FRESH', reason: 'no state or certs on disk', details: {} };
}

/**
 * Apply migration if needed. Idempotent: re-running on READY is a no-op.
 *
 * @param {object} [opts] — { force?: bool, now?: () => Date }
 * @returns {{ migrated: bool, fromStatus, toStatus, receipt: object }}
 */
function runIfNeeded(opts = {}) {
  const now = opts.now || (() => new Date());
  const d = detect();
  const receipt = {
    migratedAt: now().toISOString(),
    fromStatus: d.status,
    toStatus: d.status,
    fieldsCopied: [],
    fieldsFilled: [],
    fieldsMissing: [],
    actions: [],
    reason: d.reason,
  };

  if (d.status === 'READY' || d.status === 'FRESH') {
    _atomicWrite(RECEIPT_FILE, JSON.stringify(receipt, null, 2));
    return { migrated: false, fromStatus: d.status, toStatus: d.status, receipt };
  }

  if (d.status === 'RESUMABLE') {
    receipt.actions.push('no-op: state pre-COMPLETE, wizard should Resume');
    _atomicWrite(RECEIPT_FILE, JSON.stringify(receipt, null, 2));
    return { migrated: false, fromStatus: d.status, toStatus: d.status, receipt };
  }

  if (d.status === 'ORPHAN_CERTS') {
    // Rebuild state.json from the cert pair. We don't *sign* them — they
    // are already signed by the original onboarding. We just record the
    // operator + purpclaw names so the UI can render "Welcome back, X".
    const certs = _readJsonSafe(CERTS_FILE);
    const adopted = certs.adoption || (certs.certificates && certs.certificates.adoption) || null;
    const birthed = certs.birth || (certs.certificates && certs.certificates.birth) || null;
    const operatorName = (adopted && adopted.payload && adopted.payload.operator) || 'unknown';
    const purpName = (birthed && birthed.payload && birthed.payload.purpclaw)
      || (adopted && adopted.payload && adopted.payload.purpclaw)
      || 'PurpClaw';
    const reconstructed = {
      schemaVersion: STATE_SCHEMA,
      state: 'COMPLETE',
      createdAt: (birthed && birthed.issuedAt) || now().toISOString(),
      updatedAt: now().toISOString(),
      operator: { displayName: operatorName, alias: operatorName },
      purpclaw: { name: purpName },
      privacy: { acknowledged: true, telemetryOptIn: false },
      vault: { initialized: true, recoveryKeyHint: null },
      gates: { G1: true, G2: true, G3: true },
      gatesPassedAt: {},
      hatchCompletedAt: (birthed && birthed.issuedAt) || null,
      adoptionCompletedAt: (adopted && adopted.issuedAt) || null,
      migratedAt: now().toISOString(),
      migrationReason: 'orphan-certs-reconstructed',
      history: [],
    };
    _atomicWrite(STATE_FILE, JSON.stringify(reconstructed, null, 2));
    receipt.fieldsCopied.push('operator', 'purpclaw', 'hatchCompletedAt', 'adoptionCompletedAt');
    receipt.fieldsFilled.push('privacy.acknowledged', 'privacy.telemetryOptIn', 'vault.initialized', 'gates.*');
    receipt.actions.push('rebuilt state.json from certificates.json');
    receipt.toStatus = 'READY';
    _atomicWrite(RECEIPT_FILE, JSON.stringify(receipt, null, 2));
    return { migrated: true, fromStatus: d.status, toStatus: 'READY', receipt };
  }

  if (d.status === 'CORRUPT') {
    const ts = Date.now();
    const bak = STATE_FILE + '.bak-' + ts;
    try { fs.renameSync(STATE_FILE, bak); } catch { /* may be missing already */ }
    const fresh = {
      schemaVersion: STATE_SCHEMA,
      state: 'WELCOME',
      createdAt: now().toISOString(),
      updatedAt: now().toISOString(),
      operator: null,
      purpclaw: null,
      privacy: null,
      vault: null,
      gates: { G1: false, G2: false, G3: false },
      gatesPassedAt: {},
      hatchCompletedAt: null,
      adoptionCompletedAt: null,
      history: [],
      migrationReason: 'corrupt-state-replaced',
      corruptedArchive: path.basename(bak),
    };
    _atomicWrite(STATE_FILE, JSON.stringify(fresh, null, 2));
    receipt.actions.push(`moved corrupt state.json aside → ${path.basename(bak)}`);
    receipt.actions.push('wrote fresh WELCOME state.json');
    if (_readJsonSafe(CERTS_FILE)) receipt.actions.push('certs.json preserved (intact)');
    receipt.toStatus = 'FRESH';
    _atomicWrite(RECEIPT_FILE, JSON.stringify(receipt, null, 2));
    return { migrated: true, fromStatus: d.status, toStatus: 'FRESH', receipt };
  }

  // Should never reach here.
  receipt.actions.push('unknown status — no action');
  _atomicWrite(RECEIPT_FILE, JSON.stringify(receipt, null, 2));
  return { migrated: false, fromStatus: d.status, toStatus: d.status, receipt };
}

/**
 * One-shot used by the CLI `purpclaw onboarding status` command.
 */
function showReceipt() {
  const r = _readJsonSafe(RECEIPT_FILE);
  return r || null;
}

module.exports = { detect, runIfNeeded, showReceipt, STATE_FILE, CERTS_FILE, RECEIPT_FILE };
