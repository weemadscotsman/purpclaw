'use strict';
/**
 * lib/telemetry/identity.js — Anonymous identity management.
 * anonymous_install_id + anonymous_user_id = random UUIDv4 generated on-device.
 * Salted-hash: anonymous_user_id_hash = SHA256(salt + anonymous_user_id).
 * Stored in .purpclaw/telemetry_identity.json (DIFFERENT from telemetry queue DB).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function identityPath() {
  const dir = process.env.PURPCLAW_STATE_DIR || path.join(path.resolve(__dirname, '..', '..'), '.purpclaw');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'telemetry_identity.json');
}

function uuidv4() {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
}

function load() {
  const fp = identityPath();
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return null;
  }
}

function save(data) {
  const fp = identityPath();
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, fp);
}

function hashUserId(userId, salt) {
  return crypto.createHash('sha256').update(salt + userId).digest('hex');
}

function ensure() {
  const existing = load();
  if (existing && existing.anonymous_install_id && existing.anonymous_user_id && existing.salt) {
    return {
      anonymous_install_id: existing.anonymous_install_id,
      anonymous_user_id: existing.anonymous_user_id,
      salt: existing.salt,
      anonymous_user_id_hash: hashUserId(existing.anonymous_user_id, existing.salt),
      created_at: existing.created_at || new Date().toISOString(),
    };
  }
  const fresh = {
    anonymous_install_id: uuidv4(),
    anonymous_user_id: uuidv4(),
    salt: crypto.randomBytes(32).toString('base64'),
    created_at: new Date().toISOString(),
  };
  save(fresh);
  return {
    ...fresh,
    anonymous_user_id_hash: hashUserId(fresh.anonymous_user_id, fresh.salt),
  };
}

function deleteIdentifier() {
  const fresh = {
    anonymous_install_id: uuidv4(),
    anonymous_user_id: uuidv4(),
    salt: crypto.randomBytes(32).toString('base64'),
    created_at: new Date().toISOString(),
  };
  save(fresh);
  return {
    ...fresh,
    anonymous_user_id_hash: hashUserId(fresh.anonymous_user_id, fresh.salt),
  };
}

module.exports = { ensure, deleteIdentifier, identityPath, hashUserId, uuidv4 };
