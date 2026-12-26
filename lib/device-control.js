'use strict';

/**
 * SPEC-014: Device Control
 *
 * Consent tiers for device access. Whitelist per-device per-capability.
 * Storage: .purpclaw/device-control/consent.json
 */

const fs   = require('fs');
const path = require('path');

const ROOT = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW';
const FILE = path.join(ROOT, '.purpclaw', 'device-control', 'consent.json');

// ── Consent tiers ────────────────────────────────────────────────────────────

const TIERS = {
  BLOCKED:     0,  // deny all
  ASK_EACH:    1,  // ask every time
  SESSION:     2,  // ask once per session
  ALWAYS:      3,  // always allow
};

// ── Storage ───────────────────────────────────────────────────────────────────

function _load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return { devices: {}, defaults: {} };
  }
}

function _save(data) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
}

// ── Consent management ────────────────────────────────────────────────────────

/**
 * Set consent level for a device + capability.
 * @param {string} deviceId
 * @param {string} capability  - e.g., 'shell', 'write', 'read', 'network'
 * @param {string} tier         - 'BLOCKED' | 'ASK_EACH' | 'SESSION' | 'ALWAYS'
 */
function setConsent(deviceId, capability, tier) {
  const data = _load();
  if (!data.devices[deviceId]) data.devices[deviceId] = {};
  data.devices[deviceId][capability] = tier;
  _save(data);
  return { deviceId, capability, tier };
}

/**
 * Get consent level for a device + capability.
 * Returns tier string or null if not set.
 */
function getConsent(deviceId, capability) {
  const data = _load();
  return data.devices[deviceId]?.[capability] || null;
}

/**
 * Check if a device can perform a capability.
 * @param {string} deviceId
 * @param {string} capability
 * @returns {{ allowed: boolean, tier, reason }}
 */
function check(deviceId, capability) {
  const tier = getConsent(deviceId, capability);
  if (!tier) {
    // Default: ASK_EACH
    return { allowed: false, tier: 'ASK_EACH', reason: 'no explicit consent — default ASK_EACH' };
  }
  const level = TIERS[tier];
  if (level === undefined) {
    return { allowed: false, tier, reason: 'unknown tier: ' + tier };
  }
  if (level <= TIERS.BLOCKED) {
    return { allowed: false, tier, reason: 'BLOCKED' };
  }
  if (level <= TIERS.ASK_EACH) {
    return { allowed: false, tier, reason: 'ASK_EACH — requires explicit approval' };
  }
  return { allowed: true, tier, reason: tier };
}

/**
 * Set default consent tier for all unrecognized capabilities.
 * @param {string} capability
 * @param {string} tier
 */
function setDefault(capability, tier) {
  const data = _load();
  data.defaults[capability] = tier;
  _save(data);
  return { capability, defaultTier: tier };
}

/**
 * Get default tier for a capability.
 */
function getDefault(capability) {
  return _load().defaults[capability] || 'ASK_EACH';
}

/**
 * Revoke all consent for a device.
 */
function revokeDevice(deviceId) {
  const data = _load();
  if (data.devices[deviceId]) {
    delete data.devices[deviceId];
    _save(data);
  }
  return { revoked: true, deviceId };
}

/**
 * Get full consent map for a device.
 */
function getDevice(deviceId) {
  return _load().devices[deviceId] || {};
}

/**
 * Get all devices and their consents.
 */
function listDevices() {
  const data = _load();
  return Object.entries(data.devices).map(([deviceId, caps]) => ({ deviceId, capabilities: caps }));
}

module.exports = {
  TIERS,
  setConsent,
  getConsent,
  check,
  setDefault,
  getDefault,
  revokeDevice,
  getDevice,
  listDevices,
  FILE,
};
