'use strict';

/**
 * lib/capability-registry.js — Canonical Capability Registry
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Single source of truth for every PurpClaw capability. Both the
 * Semantic Intent Router and the lightweight cockpit Tools drawer
 * consult this registry instead of hardcoding knowledge locally.
 *
 * Pattern per PURPCLAW_DRIVER_CONSOLIDATION_PACKAGE:
 *   - One canonical registry per concept.
 *   - JSON is the data; this module is the reader.
 *   - Capabilities are versioned via $schema_version.
 *
 * Architecture (per package 06 P0-004):
 *   - capability_id  stable dotted name e.g. device.bluetooth.disable
 *   - domain         coarse grouping (audio, git, window, …)
 *   - action         specific verb (disable, mute, focus, …)
 *   - eligible_drivers  ordered list of driver_ids that can fulfill
 *   - permission_class    rung required (read-only / review / agent-actions / full-system)
 *   - verification   policy used by Accuracy Fish for proof
 *   - aliases        alias → capability_id (LLM may name the alias directly)
 *
 * Usage:
 *   const reg = require('./capability-registry');
 *   const all = reg.list();
 *   const cap = reg.get('device.bluetooth.disable');
 *   const byDriver = reg.byDriver('windows_pc_native');
 *   const alias = reg.resolveAlias('bluetooth.off');
 *   const metadata = reg.metadataFor('window.list');
 */

const fs   = require('fs');
const path = require('path');

// Lazy load the JSON. The path is resolved relative to the project root so
// this works whether the require call comes from lib/, app/, or tests/.
let _data = null;

function load() {
  if (_data) return _data;
  // Try a few known locations before failing.
  const candidates = [
    path.resolve(__dirname, '..', 'registry', 'capabilities.json'),
    path.resolve(process.cwd(), 'registry', 'capabilities.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      _data = JSON.parse(fs.readFileSync(p, 'utf8'));
      return _data;
    }
  }
  throw new Error(`lib/capability-registry.js: registry/capabilities.json not found. Tried: ${candidates.join(', ')}`);
}

// Allow tests to inject a custom registry (e.g. a fixture).
function _setRegistry(data) {
  _data = data;
}

// ── Queries ───────────────────────────────────────────────────────────────

/**
 * Return the full list of capability records.
 * Each record is the JSON shape from registry/capabilities.json.
 */
function list() {
  return load().capabilities;
}

/**
 * Look up a capability by its canonical capability_id.
 * Returns the record, or null if not found.
 */
function get(capabilityId) {
  if (!capabilityId) return null;
  return list().find(c => c.capability_id === capabilityId) || null;
}

/**
 * Look up by alias. Returns the canonical capability_id, or null.
 * The alias map is the dotted-form shorthand that the LLM or a precise
 * user might speak (e.g. "bluetooth.off" -> device.bluetooth.disable).
 */
function resolveAlias(aliasOrName) {
  if (!aliasOrName) return null;
  const data = load();
  const lower = String(aliasOrName).toLowerCase().trim();

  // 1. Exact alias match
  if (data.aliases && data.aliases[lower]) return data.aliases[lower];

  // 2. capability_id exact match
  if (list().some(c => c.capability_id === lower)) return lower;

  // 3. Dot-bounded substring alias match (so "bluetooth.off" inside
  //    "device.bluetooth.disable" doesn't false-positive; only true
  //    alias entries match this way).
  if (data.aliases) {
    for (const [alias, canonical] of Object.entries(data.aliases)) {
      if (lower === alias) return canonical;
    }
  }
  return null;
}

/**
 * Return all capabilities a specific driver can fulfill.
 */
function byDriver(driverId) {
  if (!driverId) return [];
  return list().filter(c => (c.eligible_drivers || []).includes(driverId));
}

/**
 * Return all capabilities in a given domain.
 */
function byDomain(domain) {
  if (!domain) return [];
  return list().filter(c => c.domain === domain);
}

/**
 * Return the list of distinct domains.
 */
function domains() {
  const seen = new Set();
  for (const c of list()) seen.add(c.domain);
  return Array.from(seen).sort();
}

/**
 * Return the list of distinct drivers referenced by any capability.
 */
function drivers() {
  const seen = new Set();
  for (const c of list()) for (const d of (c.eligible_drivers || [])) seen.add(d);
  return Array.from(seen).sort();
}

/**
 * Lightweight metadata-only view of a capability. Returns null if not found.
 * Useful for the lightweight cockpit (smaller payload than the full record).
 */
function metadataFor(capabilityId) {
  const c = get(capabilityId);
  if (!c) return null;
  return {
    capability_id: c.capability_id,
    domain: c.domain,
    description: c.description,
    permission_class: c.permission_class,
    eligible_drivers: c.eligible_drivers || [],
    verification: c.verification,
  };
}

/**
 * Return the capabilities that have NO driver (backend gaps). Used by
 * the cockpit to surface "this would work if a driver existed" so the
 * operator can see what's missing.
 */
function backendGaps() {
  return list().filter(c => !c.eligible_drivers || c.eligible_drivers.length === 0);
}

/**
 * Group capabilities by domain. Useful for the Tools drawer sub-section
 * "Drivers/Capabilities" where the operator wants to see all audio.*
 * or window.* grouped together.
 */
function groupByDomain() {
  const out = {};
  for (const c of list()) {
    if (!out[c.domain]) out[c.domain] = [];
    out[c.domain].push(c);
  }
  return out;
}

/**
 * Alias map (alias → capability_id). Direct access for callers that want
 * the whole map.
 */
function aliases() {
  return load().aliases || {};
}

/**
 * Search capabilities by free-text. Matches description, capability_id,
 * domain, and any registered alias. Used by the intent router's alias
 * fallback and by the cockpit search box.
 */
function search(query) {
  if (!query || !query.trim()) return [];
  let q = String(query).toLowerCase().trim();
  // INTENT-ISOLATION LAW: short queries (greetings, typos like "hi") must
  // never substring-match inside unrelated capability descriptions
  // ("matcHIng a name" → process.kill_by_name @0.9). Short queries match on
  // exact id tokens / domain only — never description substrings.
  const shortQ = q.length < 4;
  if (!shortQ) q = q.replace(/[^a-z0-9. ]/g, '');
  const data = load();
  const results = [];
  for (const c of list()) {
    if (
      c.capability_id.toLowerCase() === q ||
      c.capability_id.toLowerCase().split(/[._-]/).includes(q) ||
      (!shortQ && (c.description || '').toLowerCase().split(/[^a-z0-9]+/).includes(q)) ||
      (c.domain || '').toLowerCase() === q
    ) {
      results.push(c);
      continue;
    }
    // Also match aliases. INTENT-ISOLATION LAW: short queries must never
    // substring-match inside aliases either ('?' → '.' inside dotted alias
    // names → filesystem.open_folder). Short queries need an exact segment hit.
    for (const [alias, canonical] of Object.entries(data.aliases || {})) {
      if (canonical !== c.capability_id || !alias.includes(q)) continue;
      if (!shortQ) { results.push(c); break; }
      if (alias.split(/[._\-\/]/).includes(q)) { results.push(c); break; }
    }
  }
  return results;
}

/**
 * Full summary for the cockpit UI / dashboards.
 */
function summary() {
  const data = load();
  const capabilities = list();
  const domainCounts = {};
  for (const capability of capabilities) {
    domainCounts[capability.domain] = (domainCounts[capability.domain] || 0) + 1;
  }
  return {
    schema_version: data.$schema_version,
    generated_at: data.generated_at,
    total_capabilities: capabilities.length,
    domains: Object.keys(domainCounts).sort(),
    capabilities_per_domain: domainCounts,
    drivers: drivers(),
    backend_gaps: backendGaps().map(c => c.capability_id),
    aliases_count: Object.keys(data.aliases || {}).length,
  };
}

// ── Module exports ────────────────────────────────────────────────────────

module.exports = {
  load,
  list,
  get,
  resolveAlias,
  byDriver,
  byDomain,
  domains,
  drivers,
  metadataFor,
  backendGaps,
  groupByDomain,
  aliases,
  search,
  summary,
  // Test-only:
  _setRegistry,
};
