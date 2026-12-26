'use strict';

// Canonical plugin grant vocabulary. These are requested by a manifest and
// granted by the operator in plugins.json. A declaration is never a grant.
const PERMISSIONS = Object.freeze([
  'runtime.inline', 'runtime.worker',
  'filesystem.read', 'filesystem.write',
  'network', 'process.spawn', 'environment.read', 'secrets.read',
  'models.use', 'agents.use', 'tools.use',
  'memory.read', 'memory.write',
  'projects.read', 'projects.write',
  'events.read', 'events.emit',
  'voice.use', 'vision.use',
  'artifacts.read', 'artifacts.write',
]);

const KNOWN = new Set(PERMISSIONS);

function declared(manifest = {}) {
  return Array.isArray(manifest.permissions)
    ? [...new Set(manifest.permissions.map(String))]
    : [];
}

function required(manifest = {}) {
  const runtime = manifest.isolate === true ? 'runtime.worker' : 'runtime.inline';
  const environment = Array.isArray(manifest.requiresEnv) && manifest.requiresEnv.length
    ? ['environment.read', 'secrets.read'] : [];
  return [...new Set([runtime, ...environment, ...declared(manifest)])];
}

function unknown(permissions = []) {
  return permissions.filter(permission => !KNOWN.has(permission));
}

function state(manifest = {}, granted = []) {
  const requested = required(manifest);
  const allowed = [...new Set((Array.isArray(granted) ? granted : []).map(String))]
    .filter(permission => KNOWN.has(permission));
  const missing = requested.filter(permission => !allowed.includes(permission));
  return { requested, granted: allowed, missing, ok: missing.length === 0 };
}

module.exports = { PERMISSIONS, declared, required, unknown, state };
