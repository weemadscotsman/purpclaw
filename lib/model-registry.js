'use strict';

/**
 * CANONICAL MODEL REGISTRY — one schema for every model in the system.
 *
 * WRAPS the existing proven adapters; does not replace them:
 *   - lib/openrouter-catalog.js  → dynamic OpenRouter discovery (rich schema)
 *   - lib/llm-provider.js        → PROVIDERS config (baseUrl/defaultModel/auth)
 *
 * Canonical record shape (superset of openrouter-catalog.normalize):
 *   {
 *     id, canonical_slug, provider, name, description,
 *     context_length, pricing, supported_parameters,
 *     input_modalities, output_modalities,
 *     toolCalling, reasoning, vision, free, deprecated,
 *     source: 'dynamic' | 'static',
 *     defaultForProvider: boolean,
 *   }
 *
 * Consumers (scored router, cockpit selector, health taxonomy) read ONLY this
 * module — never the raw catalogs. The current request path is untouched:
 * streamChatAuto keeps using its own ranking until parity gates pass.
 */

const fs = require('fs');
const path = require('path');
const LLM_PROVIDERS = require('./llm-provider').PROVIDERS;
const OR = require('./openrouter-catalog');

/* ── Live discovery for OpenAI-compatible providers ─────────────────────────
 * Law: NO hardcoded model lists, ever. Providers whose APIs expose the
 * OpenAI-shaped GET /models endpoint (longcat, deepseek, …) are discovered
 * live. The FIRST registry read in every process (every app boot) hits the
 * network; later reads share that result. A failed refresh NEVER wipes the
 * last-known-good cache (records are marked stale instead). Fields the
 * endpoint doesn't publish (context, pricing, tools) stay honestly empty —
 * never invented.
 * MiniMax is NOT here: it exposes no /models endpoint (probed 404 2026-08-24)
 * and is fed by minimax-native.canonicalRecords(). */

const DISCOVERY_TTL_MS = 30 * 60 * 1000;
const _discovery = {}; // pid → { at, records } in-process result

function discoveryCacheFile(pid) {
  return path.join(__dirname, '..', 'var', 'cache', 'providers', `${pid}-models.json`);
}

function readDiscoveryCache(pid) {
  try { return JSON.parse(fs.readFileSync(discoveryCacheFile(pid), 'utf8')); } catch { return null; }
}

function writeDiscoveryCache(pid, rec) {
  try {
    fs.mkdirSync(path.dirname(discoveryCacheFile(pid)), { recursive: true });
    fs.writeFileSync(discoveryCacheFile(pid), JSON.stringify(rec));
  } catch { /* cache write is best-effort */ }
}

function providerApiKey(pid) {
  const alias = {
    longcat: ['LONGCAT_API_KEY'],
    deepseek: ['DEEPSEEK_API_KEY'],
  }[pid] || [`${pid.toUpperCase()}_API_KEY`];
  for (const k of alias) { const v = process.env[k]; if (v) return v; }
  return null;
}

/** Probe GET {baseUrl}/models for one OpenAI-compatible provider.
 *  Returns [] when unconfigured (no key) or unreachable-with-no-cache. */
async function discoverOpenAICompatible(pid) {
  const p = LLM_PROVIDERS[pid];
  if (!p || !p.baseUrl || p.format !== 'openai') return [];
  const key = providerApiKey(pid);
  if (!key) return []; // provider not configured — no invented records

  // In-process: serve the boot refresh (or a TTL-window re-read)
  const mem = _discovery[pid];
  if (mem && Date.now() - mem.at < DISCOVERY_TTL_MS) return mem.records;

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/models`, {
      headers: { Authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) throw new Error(`http_${res.status}`);
    const body = await res.json();
    const list = Array.isArray(body && body.data) ? body.data : [];
    const records = list
      .filter((m) => m && m.id)
      .map((m) => ({
        id: m.id,
        canonical_slug: m.id,
        provider: pid,
        name: m.id,
        description: '',
        context_length: 0, // endpoint doesn't publish — honestly unknown
        pricing: {},
        supported_parameters: [],
        input_modalities: ['text'],
        output_modalities: ['text'],
        top_provider: null,
        expires_at: null,
        deprecated: false,
        free: false, // these are paid APIs
        toolCalling: false, // unknown until probed — never invented
        reasoning: false,
        vision: false,
        source: 'dynamic',
        stale: false,
        defaultForProvider: m.id === p.defaultModel,
      }));
    const payload = { at: new Date().toISOString(), records };
    writeDiscoveryCache(pid, payload);
    _discovery[pid] = { at: Date.now(), records };
    return records;
  } catch (_) {
    // Network failed → last-known-good cache, marked stale; never wiped
    const cache = readDiscoveryCache(pid);
    const records = (cache && Array.isArray(cache.records) ? cache.records : [])
      .map((r) => ({ ...r, stale: true }));
    if (records.length) _discovery[pid] = { at: Date.now(), records };
    return records;
  }
}

/** Build canonical records from llm-provider PROVIDERS defaults. */
function providerDefaults() {
  const out = [];
  for (const [pid, p] of Object.entries(LLM_PROVIDERS)) {
    if (!p || !p.defaultModel) continue;
    // These providers have authoritative adapters below. A remembered default
    // must not survive beside a live catalogue and become an invented AUTO
    // candidate when the provider has removed that model.
    if (pid === 'nvidia' || pid === 'openrouter' || pid === 'minimax') continue;
    out.push({
      id: p.defaultModel,
      canonical_slug: p.defaultModel,
      provider: pid,
      name: `${pid} default (${p.defaultModel})`,
      description: '',
      context_length: 0,
      pricing: {},
      supported_parameters: [],
      input_modalities: ['text'],
      output_modalities: ['text'],
      top_provider: null,
      expires_at: null,
      deprecated: false,
      free: pid === 'ollama' || pid === 'lmstudio' || pid === 'cloudflare',
      toolCalling: false,
      reasoning: false,
      vision: false,
      source: 'static',
      defaultForProvider: true,
    });
  }
  return out;
}

let _merged = null;

/** One merged, canonical list. Dynamic OpenRouter wins over static on id clash. */
async function getAllModels() {
  let dynamic = [];
  try {
    const cat = await OR.getCatalog();
    dynamic = (cat && Array.isArray(cat.models) ? cat.models : [])
      .filter((m) => m)
      .map((m) => ({ ...m, provider: 'openrouter', source: 'dynamic', defaultForProvider: m.id === (LLM_PROVIDERS.openrouter || {}).defaultModel }));
  } catch (_) { /* offline → static-only registry */ }

  const byKey = new Map(); // `${provider}::${id}` → record
  for (const rec of providerDefaults()) {
    byKey.set(`${rec.provider}::${rec.id}`, rec);
  }
  // Live /models discovery for OpenAI-compatible providers (longcat, deepseek…)
  for (const pid of ['longcat', 'deepseek']) {
    for (const rec of await discoverOpenAICompatible(pid)) {
      byKey.set(`${rec.provider}::${rec.id}`, rec); // live wins over remembered default
    }
  }
  // NIM + MiniMax Native feeds (dynamic adapters, last-known-good cached)
  try {
    const nim = await Promise.resolve(require('./nim-catalog').discover());
    for (const m of (nim && nim.models) || []) {
      const rec = { ...m, stale: Boolean(nim.stale || m.stale) };
      byKey.set(`${rec.provider}::${rec.id}`, rec);
    }
  } catch (_) { /* NIM offline → registry continues without it */ }
  try {
    for (const m of require('./minimax-native').canonicalRecords()) {
      byKey.set(`${m.provider}::${m.id}`, m);
    }
  } catch (_) {}

  for (const rec of dynamic) {
    byKey.set(`${rec.provider}::${rec.id}`, rec); // dynamic overrides static
  }
  _merged = [...byKey.values()];
  return _merged;
}

function getCachedModels() { return _merged || []; }

async function getModel(provider, id) {
  const all = await getAllModels();
  const key = `${provider}::${id}`;
  return all.find((m) => `${m.provider}::${m.id}` === key) || null;
}

/** Task classes (Eddie's audit task #6 vocabulary). */
const TASK_CLASSES = ['CHAT', 'CODE', 'VISION', 'TOOL_CALL', 'LONG_CONTEXT', 'IMAGE_GENERATION', 'VIDEO_GENERATION', 'AUDIO'];

/** Hard compatibility gate: can this model serve this task class AT ALL?
 *  Returns false for models that structurally cannot (no vision for VISION…).
 *  This is gate-keeping only — scoring/quality is the router's job (task 2). */
function supportsTask(model, taskClass) {
  // Adapter records use `modalities`; OpenRouter records use input/output_modalities.
  const inM = model.input_modalities || model.modalities || [];
  const outM = model.output_modalities || model.modalities || ['text'];
  switch (taskClass) {
    case 'CHAT': case 'CODE': case 'LONG_CONTEXT':
      return !model.deprecated && inM.includes('text');
    case 'VISION': return inM.includes('image') || Boolean(model.vision);
    case 'TOOL_CALL': return Boolean(model.toolCalling ?? model.tool_calling);
    case 'IMAGE_GENERATION': return outM.includes('image') || Boolean(model.image_generation);
    case 'VIDEO_GENERATION': return outM.includes('video') || Boolean(model.video_generation);
    case 'AUDIO': return outM.includes('audio') || Boolean(model.audio);
    default: return false;
  }
}

/** All models compatible with a task class, optionally scoped to a provider. */
async function modelsForTask(taskClass, provider) {
  const all = await getAllModels();
  return all.filter((m) =>
    (!provider || m.provider === provider) && supportsTask(m, taskClass));
}

module.exports = {
  TASK_CLASSES,
  getAllModels,
  getCachedModels,
  getModel,
  modelsForTask,
  supportsTask,
};
