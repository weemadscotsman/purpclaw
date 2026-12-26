/**
 * Friend Resolver — named-friend → Soul → memory namespace dispatch.
 *
 * Mission #1.D (PurpClaw). Single canonical path:
 *   incoming turn source (deviceId / sessionId / explicit name)
 *     → soul id from data/registries/registry/souls.json (COMPANION division)
 *     → memory namespace `companions/<soulId>`
 *
 * Policy:
 *  - Souls are NEVER hard-coded here. The registry is the only source of truth.
 *  - A soul must be division=COMPANION to be resolvable as a friend.
 *  - Unknown/unregistered sources resolve to null → caller falls back to the
 *    generic assistant path with NO namespace (global-only recall).
 *  - A resolved namespace is ALWAYS `companions/<soulId>` — callers cannot
 *    inject arbitrary namespaces through this module.
 *
 * Binding map (source → soul) lives in registry/friend-bindings.json so the
 * operator can rebind devices without touching code.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SOULS_FILE = path.join(ROOT, 'data', 'registries', 'registry', 'souls.json');
const BINDINGS_FILE = path.join(ROOT, 'registry', 'friend-bindings.json');

let _soulsCache = null;
let _soulsCacheMtime = 0;
let _bindingsCache = null;
let _bindingsCacheMtime = 0;

function loadSouls() {
  try {
    const mtime = fs.statSync(SOULS_FILE).mtimeMs;
    if (!_soulsCache || mtime !== _soulsCacheMtime) {
      _soulsCache = JSON.parse(fs.readFileSync(SOULS_FILE, 'utf8')).souls || {};
      _soulsCacheMtime = mtime;
    }
    return _soulsCache;
  } catch (_) {
    return {};
  }
}

function loadBindings() {
  try {
    const mtime = fs.statSync(BINDINGS_FILE).mtimeMs;
    if (!_bindingsCache || mtime !== _bindingsCacheMtime) {
      _bindingsCache = JSON.parse(fs.readFileSync(BINDINGS_FILE, 'utf8'));
      _bindingsCacheMtime = mtime;
    }
    return _bindingsCache;
  } catch (_) {
    return { bindings: {} };
  }
}

/**
 * Resolve a companion soul by id. Returns null unless the soul exists AND is
 * division=COMPANION.
 */
function resolveSoul(soulId) {
  if (!soulId || typeof soulId !== 'string') return null;
  const soul = loadSouls()[soulId.toLowerCase()];
  if (!soul || String(soul.division).toUpperCase() !== 'COMPANION') return null;
  return { id: soulId.toLowerCase(), name: soul.name || soulId };
}

/** Canonical namespace for a companion soul id. */
function namespaceFor(soulId) {
  const soul = resolveSoul(soulId);
  return soul ? `companions/${soul.id}` : null;
}

/**
 * Resolve an incoming turn to a friend identity.
 * @param {object} turn - { source?: string, deviceId?: string, sessionId?: string, explicitName?: string }
 * @returns {null | { soulId, name, namespace, matchedBy }}
 *   null ⇒ NOT a companion turn; caller must use global-only recall.
 */
function resolveTurn(turn = {}) {
  // 1. Explicit name wins (operator/test harness can force a soul).
  if (turn.explicitName) {
    const key = String(turn.explicitName).toLowerCase();
    const byName = Object.entries(loadSouls()).find(
      ([, s]) => String(s.name || '').toLowerCase() === key
    );
    if (byName && resolveSoul(byName[0])) {
      const soulId = byName[0];
      return { soulId, name: byName[1].name, namespace: namespaceFor(soulId), matchedBy: 'explicit-name' };
    }
    return null;
  }

  // 2. Registry bindings: deviceId first, then sessionId, then source label.
  const { bindings } = loadBindings();
  for (const [field, matchedBy] of [['deviceId', 'device-id'], ['sessionId', 'session-id'], ['source', 'source']]) {
    const v = turn[field];
    if (!v) continue;
    const soulId = bindings[String(v)];
    if (soulId && resolveSoul(soulId)) {
      const key = String(soulId).toLowerCase();
      const soul = loadSouls()[key];
      return { soulId: key, name: (soul && soul.name) || key, namespace: namespaceFor(key), matchedBy };
    }
  }

  // 3. No match ⇒ not a companion turn.
  return null;
}

module.exports = { resolveTurn, resolveSoul, namespaceFor, SOULS_FILE, BINDINGS_FILE };
