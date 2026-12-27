'use strict';
/**
 * lib/runtime/model-catalogue.js — §47 Models row backing.
 *
 * ONE canonical model catalogue, derived live from lib/provider-registry.js
 * (which owns provider profiles). This module NEVER invents endpoints or
 * models — it flattens registry truth and records resolution provenance.
 *
 * Spec §47 violation it fixes: lib/commands/model.js read bare
 * process.env.LLM_MODEL with no catalogue, no provenance, no configured flag.
 *
 * §55.3: adapter over provider-registry — no second provider table here.
 * (Known debt, NOT this module's to fix: provider-registry.js:67 silently
 * rewrites MiniMax-M3 → MiniMax-M2.7 — flagged as cross-cutting risk M3.)
 */

const PROVIDER_REGISTRY = require('../provider-registry');

function overrideFile() {
  const home = process.env.USERPROFILE || process.env.HOME || '.';
  try {
    return require('path').join(home, '.purpclaw', 'model-override.json');
  } catch (_) { return null; }
}

function readManualPin() {
  try {
    const raw = require('fs').readFileSync(overrideFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && parsed.model
      ? { model: parsed.model, provider: parsed.provider || null, setAt: parsed.setAt || null }
      : null;
  } catch (_) { return null; }
}

/**
 * All models the registry knows, flattened per provider.
 * @returns {Array<{provider: string, model: string, kind: 'default'|'fallback',
 *   apiMode: string, local: boolean, configured: boolean}>}
 */
function listModels() {
  const out = [];
  for (const p of PROVIDER_REGISTRY.listProviders()) {
    if (p.defaultModel) out.push({ provider: p.id, model: p.defaultModel, kind: 'default', apiMode: p.apiMode, local: !!p.local, configured: !!p.configured });
    for (const m of p.fallbackModels || []) {
      out.push({ provider: p.id, model: m, kind: 'fallback', apiMode: p.apiMode, local: !!p.local, configured: !!p.configured });
    }
  }
  return out;
}

/**
 * Current resolution truth. Fail-honest: if the runtime cannot resolve
 * (e.g. no credentials), the error is returned, never papered over.
 * @returns {{ok: true, provider: string, model: string, baseUrl: string,
 *            source: string, credentialSource: ?string, manualPin: ?object} |
 *           {ok: false, error: string, manualPin: ?object}}
 */
function current() {
  const manualPin = readManualPin();
  let resolved;
  try {
    resolved = PROVIDER_REGISTRY.resolveRuntime(manualPin && manualPin.provider ? { provider: manualPin.provider } : {});
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), manualPin };
  }
  return {
    ok: true,
    provider: resolved.provider,
    model: manualPin ? manualPin.model : resolved.model,
    baseUrl: resolved.baseUrl,
    source: manualPin ? 'manual-pin' : resolved.source,
    credentialSource: resolved.credentialSource,
    manualPin,
  };
}

/**
 * Resolution provenance for `purp route explain` — which candidates exist,
 * which are configured, and why the current one landed where it did.
 */
function explain() {
  const providers = PROVIDER_REGISTRY.listProviders().map(p => ({
    provider: p.id,
    defaultModel: p.defaultModel || null,
    apiMode: p.apiMode,
    local: !!p.local,
    configured: !!p.configured,
    source: p.source,
  }));
  const cur = current();
  return {
    schema: 'purpclaw.model-catalogue.explain/1',
    current: cur,
    candidates: providers,
    note: 'MiniMax-M3 requested→MiniMax-M2.7 served is a known provider-registry rewrite (risk M3, provider lane owns)',
  };
}

module.exports = { listModels, current, explain,
  community: require('./community').browse,
  communityModel: require('./community').describe,
};
