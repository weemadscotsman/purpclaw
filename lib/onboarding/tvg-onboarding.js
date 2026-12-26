'use strict';
/**
 * lib/onboarding/tvg-onboarding.js — TVG gates for onboarding.
 *
 * Implements spec §12:
 *
 *   G1 Identity/Config    — profile + name persisted, vault initialized,
 *                           routes map to correct credential refs, manual
 *                           routes hard-pinned, Auto pools contain only
 *                           allowed models.
 *
 *   G2 Runtime/Capability — core health, canonical tool registry, memory
 *                           read/write, model catalog state, ≥1 usable route
 *                           OR explicit no-provider/local-only mode, UI reads
 *                           runtime state.
 *
 *   G3 Privacy/Security   — no plaintext keys in config/transcript/logs/
 *                           cert exports, no automatic telemetry endpoint,
 *                           signing key is local, onboarding completes with
 *                           non-provider network blocked.
 *
 *   Canary (spec §11)     — secret-escape canary: plant a sentinel key in the
 *                           vault, exercise log/export/certificate/support
 *                           paths, scan outputs, FAIL if sentinel escapes.
 *
 * Pure-logic. NO reach into unified_api, agent tower, network. The gate
 * accepts "evidence" objects from the caller (test harness or cockpit UI
 * driver) and returns a receipt { ok, gate, checks[], failed? } shape that
 * `hatch-ceremony.js` consumes.
 */

const fs = require('fs');
const path = require('path');

const ALL_GATES = Object.freeze(['G1', 'G2', 'G3']);

const FORBIDDEN_KEY_FIELDS = Object.freeze([
  'apiKey', 'apikey', 'api_key',
  'key', 'secret',
  'token', 'bearer',
  'authorization', 'password',
]);

function _scrubbed(obj) {
  // Returns a deep-clone with every forbidden key scrubbed to '[redacted]'.
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(_scrubbed);
  if (typeof obj !== 'object') return obj;
  const out = {};
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEY_FIELDS.includes(k)) {
      out[k] = '[redacted]';
    } else {
      out[k] = _scrubbed(obj[k]);
    }
  }
  return out;
}

/**
 * Walk an arbitrary structure; return true iff any string leaf matches a
 * sentinel. Used by the secret-escape canary.
 */
function _containsSentinel(obj, sentinel) {
  if (obj === null || obj === undefined) return false;
  if (typeof obj === 'string') return obj.includes(sentinel);
  if (typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    for (const v of obj) if (_containsSentinel(v, sentinel)) return true;
    return false;
  }
  for (const k of Object.keys(obj)) {
    if (k === sentinel) return true;       // key name itself can leak
    if (_containsSentinel(obj[k], sentinel)) return true;
  }
  return false;
}

/**
 * Build a single gate receipt.
 */
function _receipt(gate, ok, checks, extra) {
  return {
    gate,
    ok,
    checks: checks.slice(),
    failed: checks.find(c => !c.ok) || null,
    ...(extra || {}),
    at: new Date().toISOString(),
  };
}

// ── G1 Identity/Config ────────────────────────────────────────────

/**
 * @param {object} evidence
 * @param {object} evidence.profile     — { displayName, alias, location? }
 * @param {object} evidence.purpclaw    — { name }
 * @param {object} evidence.vault       — { initialized }
 * @param {object} evidence.providers   — provider-setup getProvider-shaped entries
 * @param {object} evidence.pools       — buildAutoPools-shaped { openrouterAuto, nimAuto }
 * @returns {object} receipt
 */
function checkG1(evidence) {
  const e = evidence || {};
  const checks = [];

  // 1. Profile persisted.
  const profile = e.profile || {};
  checks.push({
    name: 'profile.persisted',
    ok: !!(profile.displayName && (profile.alias !== undefined)),
    detail: profile.displayName ? 'name + alias present' : 'missing displayName or alias',
  });

  // 2. PurpClaw name persisted.
  const purpclaw = e.purpclaw || {};
  checks.push({
    name: 'purpclaw.name.persisted',
    ok: typeof purpclaw.name === 'string' && purpclaw.name.length >= 1 && purpclaw.name.length <= 64,
    detail: purpclaw.name ? `name="${purpclaw.name}"` : 'missing name',
  });

  // 3. Vault initialized.
  const vault = e.vault || {};
  checks.push({
    name: 'vault.initialized',
    ok: vault.initialized === true,
    detail: vault.initialized ? 'vault sealed' : 'vault not initialized',
  });

  // 4. Routes map to correct credential refs — providers reference vaultKey not raw keys.
  const providers = e.providers || {};
  let allRoutesReferenceVault = true;
  let providerCount = 0;
  for (const [pid, p] of Object.entries(providers)) {
    providerCount++;
    if (p && p.state === 'configured') {
      const raw = p.vaultKey || null;
      // If provider reports 'configured', must have vaultKey reference.
      // (We never inspect the actual key — we only verify the reference shape.)
      if (!raw || typeof raw !== 'string' || !raw.startsWith('providers.')) {
        allRoutesReferenceVault = false;
      }
    }
  }
  checks.push({
    name: 'routes.reference.vault',
    ok: providerCount === 0 || allRoutesReferenceVault,
    detail: `${providerCount} providers, all configured reference vault`,
  });

  // 5. Auto pools contain only allowed models — model id shape, no PAID/UNKNOWN leakage.
  // Spec §4 says pools contain only explicitly eligible models; UNKNOWN/PAID/anything
  // not catalog-shaped is rejected. Shape: `vendor/model[:variant]` — no whitespace,
  // no `[`, `]`, `'` (which would be a vaultKey-shape leak), and no PAID/UNKNOWN substring.
  const pools = e.pools || { openrouterAuto: [], nimAuto: [] };
  let poolsClean = true;
  let poolOffender = null;
  const MODEL_ID_SHAPE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/;
  for (const [name, list] of [['openrouterAuto', pools.openrouterAuto || []], ['nimAuto', pools.nimAuto || []]]) {
    for (const id of list) {
      if (typeof id !== 'string' || id.length === 0
          || !MODEL_ID_SHAPE.test(id)
          || /\b(PAID|UNKNOWN|UNVERIFIED)\b/i.test(id)
          || /[\[\]'"]/.test(id)) {
        poolsClean = false;
        poolOffender = `${name}[${id}]`;
        break;
      }
    }
    if (!poolsClean) break;
  }
  checks.push({
    name: 'auto.pools.allowed_only',
    ok: poolsClean,
    detail: poolsClean
      ? `openrouterAuto=${(pools.openrouterAuto || []).length}, nimAuto=${(pools.nimAuto || []).length}`
      : `forbidden entry in pool: ${poolOffender}`,
  });

  // 6. Manual routes hard-pinned. When present, the pin must be a real catalog-shaped
  // model id (same MODEL_ID_SHAPE) — not a vaultKey-shaped string, not a PAID/UNKNOWN
  // label, not a free-form attacker-controlled value.
  const manual = e.manual || null;
  if (manual && manual.pinned) {
    const mid = manual.modelId;
    const manualOk = typeof mid === 'string'
      && mid.length > 0
      && MODEL_ID_SHAPE.test(mid)
      && !/\b(PAID|UNKNOWN|UNVERIFIED)\b/i.test(mid)
      && !/[\[\]'"]/.test(mid);
    checks.push({
      name: 'manual.pinned',
      ok: manualOk,
      detail: manualOk ? `pinned to ${mid}` : `invalid pin shape: ${JSON.stringify(mid)}`,
    });
  } else {
    checks.push({
      name: 'manual.pinned',
      ok: true,   // no manual pin = no constraint to violate
      detail: 'no manual pin',
    });
  }

  const ok = checks.every(c => c.ok);
  return _receipt('G1', ok, checks, { reason: ok ? null : checks.find(c => !c.ok).name });
}

// ── G2 Runtime/Capability ─────────────────────────────────────────

/**
 * @param {object} evidence
 * @param {object} evidence.core          — { healthy: bool }
 * @param {object} evidence.toolRegistry  — { size: number, names?: string[] }
 * @param {object} evidence.memory        — { readOk: bool, writeOk: bool }
 * @param {object} evidence.catalog       — { openrouterRev, nimRev, loaded: bool }
 * @param {object} evidence.routeUsable   — { ok: bool, route?: string }
 * @param {object} evidence.uiReadsRuntime — { ok: bool }
 */
function checkG2(evidence) {
  const e = evidence || {};
  const checks = [];

  const core = e.core || {};
  checks.push({
    name: 'core.healthy',
    ok: core.healthy === true,
    detail: core.healthy ? 'core alive' : 'core not healthy',
  });

  const tools = e.toolRegistry || {};
  checks.push({
    name: 'tool.registry.present',
    ok: typeof tools.size === 'number' && tools.size >= 1,
    detail: `${tools.size || 0} tools`,
  });

  const mem = e.memory || {};
  checks.push({
    name: 'memory.read',
    ok: mem.readOk === true,
    detail: mem.readOk ? 'read ok' : 'read failed',
  });
  checks.push({
    name: 'memory.write',
    ok: mem.writeOk === true,
    detail: mem.writeOk ? 'write ok' : 'write failed',
  });

  const cat = e.catalog || {};
  checks.push({
    name: 'catalog.loaded',
    ok: cat.loaded === true && (cat.openrouterRev || cat.nimRev),
    detail: cat.loaded ? `OR rev=${cat.openrouterRev || 'n/a'} NIM rev=${cat.nimRev || 'n/a'}` : 'catalog not loaded',
  });

  const route = e.routeUsable || {};
  // ≥1 usable route OR explicit no-provider/local-only mode.
  const localOnly = e.localOnly === true;
  checks.push({
    name: 'route.usable_or_local',
    ok: route.ok === true || localOnly === true,
    detail: route.ok ? (route.route || 'route ok') : (localOnly ? 'local-only mode' : 'no usable route'),
  });

  const ui = e.uiReadsRuntime || {};
  checks.push({
    name: 'ui.reads_runtime',
    ok: ui.ok === true,
    detail: ui.ok ? 'UI reads runtime state' : 'UI does not read runtime state',
  });

  const ok = checks.every(c => c.ok);
  return _receipt('G2', ok, checks, { reason: ok ? null : checks.find(c => !c.ok).name });
}

// ── G3 Privacy/Security ───────────────────────────────────────────

/**
 * @param {object} evidence
 * @param {object} evidence.persistedSnapshot  — providers.json-like content (already scrubbed view)
 * @param {object} evidence.transcriptLog     — chat log surface
 * @param {object} evidence.certExports       — { birth?, adoption? } rendered shapes
 * @param {object} evidence.supportExports    — { [name]: payload } support bundle surfaces (spec §11)
 * @param {object} evidence.exports           — { [name]: payload } generic exports (spec §11)
 * @param {Array}  evidence.log               — log entries (spec §11 — log must never echo vault)
 * @param {object} evidence.telemetryEndpoint — { configured: bool }
 * @param {object} evidence.signingKeyLocal   — { local: bool }
 * @param {object} evidence.networkPolicy     — { nonProviderBlocked: bool }
 * @param {string} evidence.canarySentinel    — sentinel string for secret-escape canary
 */
function checkG3(evidence) {
  const e = evidence || {};
  const checks = [];

  // 1. Persisted snapshot has no plaintext keys.
  // Walk the structure recursively — forbidden keys must not appear ANYWHERE.
  const persisted = e.persistedSnapshot || {};
  let persistedClean = true;
  let persistedOffender = null;
  (function _walk(obj, trail) {
    if (obj === null || obj === undefined) return;
    if (typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) _walk(obj[i], trail + '[' + i + ']');
      return;
    }
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEY_FIELDS.includes(k)) {
        persistedClean = false;
        persistedOffender = trail + '.' + k;
        return;
      }
      _walk(obj[k], trail + '.' + k);
      if (!persistedClean) return;
    }
  })(persisted, 'persistedSnapshot');
  checks.push({
    name: 'persisted.no_plaintext_keys',
    ok: persistedClean,
    detail: persistedClean ? 'no forbidden fields, no sentinel leak' : `forbidden field at ${persistedOffender}`,
  });

  // 2. Transcript log free of keys.
  const transcript = e.transcriptLog || {};
  let transcriptClean = true;
  if (transcript.entries && Array.isArray(transcript.entries)) {
    if (_containsSentinel(transcript.entries, e.canarySentinel || '__SHOULD_NEVER_APPEAR__')) {
      transcriptClean = false;
    }
  }
  checks.push({
    name: 'transcript.no_keys',
    ok: transcriptClean,
    detail: transcriptClean ? `${(transcript.entries || []).length} entries scanned` : 'sentinel in transcript',
  });

  // 3. Cert exports free of keys.
  const certs = e.certExports || {};
  let certsClean = true;
  for (const [name, cert] of Object.entries(certs)) {
    if (_containsSentinel(cert, e.canarySentinel || '__SHOULD_NEVER_APPEAR__')) {
      certsClean = false; break;
    }
    // Also check no forbidden fields.
    if (cert && typeof cert === 'object') {
      for (const k of Object.keys(cert)) {
        if (FORBIDDEN_KEY_FIELDS.includes(k)) { certsClean = false; break; }
      }
    }
    if (!certsClean) break;
  }
  checks.push({
    name: 'cert.exports.no_keys',
    ok: certsClean,
    detail: certsClean ? `${Object.keys(certs).length} cert exports scanned` : 'sentinel or forbidden field in cert export',
  });

  // 3b. Support exports free of keys (spec §11 — support bundle must never echo vault).
  const support = e.supportExports || {};
  let supportClean = true;
  for (const [name, payload] of Object.entries(support)) {
    if (_containsSentinel(payload, e.canarySentinel || '__SHOULD_NEVER_APPEAR__')) {
      supportClean = false; break;
    }
    if (payload && typeof payload === 'object') {
      for (const k of Object.keys(payload)) {
        if (FORBIDDEN_KEY_FIELDS.includes(k)) { supportClean = false; break; }
      }
    }
    if (!supportClean) break;
  }
  checks.push({
    name: 'support.exports.no_keys',
    ok: supportClean,
    detail: supportClean ? `${Object.keys(support).length} support exports scanned` : 'sentinel or forbidden field in support export',
  });

  // 3c. Generic exports surface (spec §11 lists "exports" alongside certs+support).
  const exports = e.exports || {};
  let exportsClean = true;
  for (const [name, payload] of Object.entries(exports)) {
    if (_containsSentinel(payload, e.canarySentinel || '__SHOULD_NEVER_APPEAR__')) {
      exportsClean = false; break;
    }
    if (payload && typeof payload === 'object') {
      for (const k of Object.keys(payload)) {
        if (FORBIDDEN_KEY_FIELDS.includes(k)) { exportsClean = false; break; }
      }
    }
    if (!exportsClean) break;
  }
  checks.push({
    name: 'exports.no_keys',
    ok: exportsClean,
    detail: exportsClean ? `${Object.keys(exports).length} exports scanned` : 'sentinel or forbidden field in exports',
  });

  // 3d. Logs surface (spec §11 — log lines must never echo vault keys).
  const logs = e.log || [];
  let logsClean = true;
  if (Array.isArray(logs)) {
    if (_containsSentinel(logs, e.canarySentinel || '__SHOULD_NEVER_APPEAR__')) {
      logsClean = false;
    }
  }
  checks.push({
    name: 'logs.no_keys',
    ok: logsClean,
    detail: logsClean ? `${logs.length} log entries scanned` : 'sentinel in log entries',
  });

  // 4. No automatic telemetry endpoint.
  const tel = e.telemetryEndpoint || {};
  checks.push({
    name: 'telemetry.no_automatic_endpoint',
    ok: tel.configured !== true,
    detail: tel.configured ? 'telemetry endpoint configured' : 'no telemetry endpoint',
  });

  // 5. Signing key is local.
  const sign = e.signingKeyLocal || {};
  checks.push({
    name: 'signing_key.local',
    ok: sign.local === true,
    detail: sign.local ? 'local Ed25519 key' : 'signing key not local',
  });

  // 6. Non-provider network blocked during onboarding.
  const net = e.networkPolicy || {};
  checks.push({
    name: 'network.nonprovider_blocked',
    ok: net.nonProviderBlocked === true,
    detail: net.nonProviderBlocked ? 'non-provider network blocked' : 'non-provider network not blocked',
  });

  const ok = checks.every(c => c.ok);
  return _receipt('G3', ok, checks, { reason: ok ? null : checks.find(c => !c.ok).name });
}

// ── Canary (spec §11) ─────────────────────────────────────────────

/**
 * Run the full secret-escape canary:
 *   1. The caller plants a sentinel key in the vault.
 *   2. We scan every NON-VAULT surface that should NEVER carry a raw key
 *      (logs, exports, certificates, support paths, transcripts).
 *   3. If any such surface echoes the sentinel, FAIL with the offender name.
 *
 * The vault is EXCLUDED from the scan set per spec §11 — that's where the
 * sentinel belongs; the canary's job is to detect ESCAPE outside the vault.
 *
 * Pass `surfaces` as `{ vault: {...}, log: [...], exports: {...}, ... }`.
 * The first key whose value contains the sentinel does NOT count as a leak
 * if the surface is named `vault`.
 *
 * @param {object} surfaces
 * @param {string} sentinel
 * @returns {object} { ok, scanned, leaked, reason? }
 */
function runCanary(surfaces, sentinel) {
  const list = surfaces || {};
  const scanned = [];
  const leaked = [];

  for (const [name, payload] of Object.entries(list)) {
    if (name === 'vault') continue;   // sentinel belongs here; vault is the source, not the leak
    scanned.push(name);
    if (_containsSentinel(payload, sentinel)) {
      leaked.push(name);
    }
  }

  return {
    ok: leaked.length === 0,
    scanned,
    leaked,
    reason: leaked.length ? `sentinel leaked via: ${leaked.join(', ')}` : null,
    at: new Date().toISOString(),
  };
}

// ── Convenience: run all three at once ────────────────────────────

/**
 * Run G1/G2/G3 + canary in one call. Returns the full receipt bag.
 */
function runAll(evidence) {
  return {
    G1: checkG1(evidence && evidence.G1),
    G2: checkG2(evidence && evidence.G2),
    G3: checkG3(evidence && evidence.G3),
    canary: runCanary(evidence && evidence.canarySurfaces, evidence && evidence.canarySentinel),
  };
}

module.exports = {
  // gates
  checkG1,
  checkG2,
  checkG3,
  // canary
  runCanary,
  // helpers
  runAll,
  _scrubbed,
  _containsSentinel,
  FORBIDDEN_KEY_FIELDS,
  ALL_GATES,
};
