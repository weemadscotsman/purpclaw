'use strict';
/**
 * lib/prompt-cache.js — Tier 2 priority #4. Prompt cache discipline.
 *
 * Eddie audit ask 2026-07-17: "prompt caching — saves cost on long prompts."
 * Hermes pattern: mark a stable prefix (system prompt + first user turn)
 * so the provider's cache can reuse it across calls. Anthropic charges
 * 10% of input cost for cache reads vs 100% for uncached; OpenAI caches
 * prefixes >=1024 tokens automatically; Gemini has explicit cachedContent.
 *
 * This module:
 *   1. Splits a messages array into [stable, tail] where stable is the
 *      prefix we expect to repeat across turns (system + first user +
 *      possibly early assistant tool calls).
 *   2. Fingerprints the stable prefix with SHA-256 so we can detect
 *      when a new turn shares its prefix with a previous one.
 *   3. Emits the right cache_control marker per provider:
 *        - Anthropic: { type: 'ephemeral' } on the LAST block of the prefix
 *        - OpenAI: no marker needed (provider caches >=1024 token prefixes)
 *        - Gemini:  separate cachedContent body field
 *
 * USAGE:
 *   const PC = require('./lib/prompt-cache');
 *   const split = PC.split(messages, { providerName: 'anthropic', format: 'anthropic' });
 *   // split = { stable: [...], tail: [...], fingerprint: 'sha256:...' }
 *
 *   // When dispatching to chatAnthropic:
 *   const body = PC.markStableAnthropic(split);
 *   // body.messages[stableLen - 1].cache_control = { type: 'ephemeral' }
 *
 *   // Stats:
 *   PC.record(fingerprint, { provider, hit: true, tokens: 5000 });
 *   PC.summary();
 */

const crypto = require('crypto');

const VERSION = '1.0.0'; // Tier 2 priority #4 — prompt cache discipline (Eddie 2026-07-18)

// In-memory stats. Persist to disk via lib/cost-ledger.js.
const _stats = {
  fingerprints: new Map(),  // fp -> { firstSeen, hits, misses, totalTokens, providers: {} }
};

// Threshold: Anthropic caches ≥1024 token prefixes. Below this, marking is
// wasted overhead. OpenAI does the same threshold internally.
const MIN_STABLE_TOKENS = parseInt(process.env.PURPCLAW_CACHE_MIN_TOKENS || '1024', 10);

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4) + 8;
}

function fingerprintMessages(messages) {
  // Stable fingerprint = SHA-256 of role + content for the prefix messages.
  const hash = crypto.createHash('sha256');
  for (const m of messages) {
    hash.update(m.role || '');
    hash.update('\x00');
    hash.update(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''));
    hash.update('\x1e');
  }
  return 'sha256:' + hash.digest('hex').substring(0, 16);
}

/**
 * Split a messages array into [stable, tail].
 *
 * "Stable" is everything up to and including the first user message — the
 * parts that don't change turn-over-turn: system instructions, the initial
 * task statement, the agent identity, etc. Everything after that (tool
 * results, assistant replies) is the "tail" and shouldn't be cached as a
 * prefix because it changes every turn.
 *
 * If the call is the first turn (no prior assistant turn), the entire
 * messages array is "stable". If conversation history exists, stable ends
 * at the first user message — the assumption being that the user-defined
 * initial task is invariant across the session.
 */
function split(messages, opts = {}) {
  const providerName = opts.providerName || '';
  const format = opts.format || (providerName === 'anthropic' ? 'anthropic' : providerName === 'gemini' ? 'gemini' : 'openai');
  const out = { stable: [], tail: [], fingerprint: null, providerName, format };
  if (!Array.isArray(messages) || messages.length === 0) return out;

  // Find the cut point: include system + user, stop before assistant/tool.
  let stableEnd = 0;
  let lastUserIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system' || m.role === 'user') {
      stableEnd = i + 1;
      if (m.role === 'user') lastUserIdx = i;
    } else if (m.role === 'assistant' || m.role === 'tool') {
      // Stop at first assistant or tool message — those are turn-specific.
      break;
    }
  }
  out.stable = messages.slice(0, stableEnd);
  out.tail = messages.slice(stableEnd);
  // Fingerprint only the stable prefix.
  const stableText = out.stable.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
  out.tokenEstimate = estimateTokens(stableText);
  out.fingerprint = fingerprintMessages(out.stable);
  return out;
}

/**
 * For Anthropic: mark the LAST message in the stable prefix with
 * cache_control: { type: 'ephemeral' }. This tells Anthropic to cache
 * everything up to and including that message.
 *
 * Mutates the messages array in place. Returns the same array.
 */
function markStableAnthropic(messages, splitResult) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  // Find the index of the last stable message. In Anthropic shape, system
  // is separate; so stable maps to: system block + the first user message
  // (and any earlier system chunks). Anthropic attaches cache_control to
  // a content block, not a message — for our shape, attach to the LAST
  // block of the LAST stable message.
  const stable = splitResult.stable;
  if (stable.length === 0) return messages;
  // The last stable message corresponds to either the latest system chunk
  // or the first user message. Find its index in `messages`.
  let stableMsgIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i] === stable[stable.length - 1]) { stableMsgIdx = i; break; }
  }
  if (stableMsgIdx < 0) return messages;
  const target = messages[stableMsgIdx];
  // Attach cache_control as a top-level field (Anthropic accepts this on
  // message objects via the SDK; on raw HTTP, we put it on the content
  // block. Our messages have plain string content, so we attach to the
  // message object — Anthropic HTTP API supports this).
  target.cache_control = { type: 'ephemeral' };
  return messages;
}

/**
 * For Gemini: build cachedContent from the stable prefix. Gemini's API
 * takes a separate `cachedContent` field rather than per-message markers.
 *
 * Note: Gemini caching requires explicit `cachedContent` registration via
 * a separate REST endpoint; we emit the body fragment that the caller
 * can submit to POST /v1beta/cachedContents. This keeps the provider
 * adapter thin.
 */
function buildGeminiCachedContent(splitResult) {
  if (!splitResult.stable.length) return null;
  return {
    model: 'models/' + (splitResult.model || 'gemini-1.5-pro-002'),
    contents: splitResult.stable
      .filter(m => m.role === 'user' || m.role === 'system')
      .map(m => ({
        role: m.role === 'system' ? 'user' : 'user',  // Gemini treats system as user part
        parts: [{ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }],
      })),
    ttl: '3600s',
  };
}

/**
 * For OpenAI: no explicit marker needed (provider auto-caches prefixes
 * ≥1024 tokens). But we still record the fingerprint so cost-ledger
 * can attribute cache hits/misses.
 */
function markStableOpenAI(messages, splitResult) {
  // No-op marker-wise. Caller passes splitResult to record() for stats.
  return messages;
}

/**
 * Record a cache hit or miss after a model call returns.
 * `usage` should include input_tokens (Anthropic) or prompt_tokens (OpenAI).
 * `cached` should come from the response (Anthropic: usage.cache_read_input_tokens).
 */
function record(fingerprint, opts = {}) {
  const { provider = 'unknown', hit = false, cachedTokens = 0, freshTokens = 0 } = opts;
  if (!fingerprint) return;
  if (!_stats.fingerprints.has(fingerprint)) {
    _stats.fingerprints.set(fingerprint, {
      firstSeen: Date.now(),
      hits: 0,
      misses: 0,
      cachedTokens: 0,
      freshTokens: 0,
      providers: {},
    });
  }
  const e = _stats.fingerprints.get(fingerprint);
  if (hit) {
    e.hits++;
    e.cachedTokens += cachedTokens;
  } else {
    e.misses++;
    e.freshTokens += freshTokens;
  }
  if (!e.providers[provider]) e.providers[provider] = { hits: 0, misses: 0 };
  e.providers[provider][hit ? 'hits' : 'misses']++;
}

function summary() {
  let totalHits = 0, totalMisses = 0, totalCached = 0, totalFresh = 0;
  const fingerprints = [];
  for (const [fp, e] of _stats.fingerprints) {
    totalHits += e.hits;
    totalMisses += e.misses;
    totalCached += e.cachedTokens;
    totalFresh += e.freshTokens;
    fingerprints.push({ fp, ...e });
  }
  return {
    fingerprints: fingerprints.length,
    totalHits,
    totalMisses,
    totalCachedTokens: totalCached,
    totalFreshTokens: totalFresh,
    hitRate: totalHits + totalMisses > 0 ? totalHits / (totalHits + totalMisses) : 0,
    // Estimated savings: Anthropic charges 90% less for cache reads,
    // OpenAI charges 50% less, Gemini charges 75% less. Average to 70%.
    estimatedSavingsUsd: (totalCached * 0.7 * 0.000003), // ~$3/MTok average
  };
}

function reset() {
  _stats.fingerprints.clear();
}

/**
 * Provider-aware dispatcher: pick the right mark fn based on cfg.
 * Mutates messages in place; returns messages. For Gemini, also returns
 * a cachedContent fragment that the caller can use.
 */
function mark(messages, cfg = {}, splitResult = null) {
  if (!splitResult) splitResult = split(messages, cfg);
  // Below minimum token threshold, skip marking (waste of overhead).
  if (splitResult.tokenEstimate < MIN_STABLE_TOKENS) {
    return { messages, split: splitResult, cachedContent: null };
  }
  const format = cfg.format || (cfg.providerName === 'anthropic' ? 'anthropic' : cfg.providerName === 'gemini' ? 'gemini' : 'openai');
  if (format === 'anthropic') {
    return { messages: markStableAnthropic(messages, splitResult), split: splitResult, cachedContent: null };
  }
  if (format === 'gemini') {
    return { messages: markStableOpenAI(messages, splitResult), split: splitResult, cachedContent: buildGeminiCachedContent(splitResult) };
  }
  // OpenAI default — no marker, just track.
  return { messages: markStableOpenAI(messages, splitResult), split: splitResult, cachedContent: null };
}

module.exports = {
  split,
  mark,
  markStableAnthropic,
  markStableOpenAI,
  buildGeminiCachedContent,
  fingerprintMessages,
  record,
  summary,
  reset,
  estimateTokens,
  VERSION,
  MIN_STABLE_TOKENS,
  // Test-only
  _stats,
};
