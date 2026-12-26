'use strict';

/**
 * PURPCLAW Memory Client
 * packages/memory/memory-client.js
 * Thin JS wrapper around memory_matrix_v2.py (port 7880).
 * Soft dependency — all methods degrade gracefully when the service is offline.
 *
 * Usage:
 *   const mem = require('./memory-client');
 *
 *   // Before spawning an agent:
 *   const ctx = await mem.recall('fix auth bug', { limit: 3 });
 *   // → inject ctx.formatted into agent system prompt
 *
 *   // After a task completes:
 *   await mem.ingest('Fixed JWT refresh bug in auth.js', { source: 'robot', importance: 0.8 });
 */

const http = require('http');

// Announce every memory operation on the event bus.
const announce = require('../../lib/events');

const PORT        = parseInt(process.env.MEMORY_PORT || '7880', 10);
const HOST        = process.env.MEMORY_HOST || '127.0.0.1';
const TIMEOUT_MS  = parseInt(process.env.MEMORY_TIMEOUT_MS || '15000', 10);
const ENABLED     = process.env.MEMORY_DISABLED !== '1';

// Simple in-process cache to avoid hammering memory matrix on every spawn
const RECALL_CACHE = new Map();
const CACHE_TTL_MS = 30000; // 30s

// ── Degraded-memory visibility ───────────────────────────────────────────────
let _degraded = null;
let _warnedAt = 0;
const WARN_INTERVAL_MS = parseInt(process.env.MEMORY_WARN_INTERVAL_MS || '300000', 10);

function noteFailure(op, error) {
  const message = (error && error.message) || String(error || 'unknown');
  _degraded = { op, error: message, at: new Date().toISOString(), count: (_degraded?.count || 0) + 1 };
  const now = Date.now();
  if (now - _warnedAt < WARN_INTERVAL_MS) return;
  _warnedAt = now;
  console.error(
    `[memory] DEGRADED: ${op} failed against ${HOST}:${PORT} — ${message}\n` +
    `  effect: recall returns nothing and new memories are NOT stored; the agent is running without memory.\n` +
    `  note: /cognitive/health can report "healthy" while the backend answers nothing — check it responds, not just that it listens.`
  );
}

/** Current memory health as observed by real calls, not by a self-reported health probe. */
function degraded() { return _degraded; }

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function post(path_, body, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname : HOST,
        port     : PORT,
        path     : path_,
        method   : 'POST',
        headers  : {
          'Content-Type'   : 'application/json',
          'Content-Length' : Buffer.byteLength(payload),
        },
      },
      res => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      }
    );
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('memory timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function get(path_, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: HOST, port: PORT, path: path_, method: 'GET' },
      res => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      }
    );
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('memory timeout')); });
    req.on('error', reject);
    req.end();
  });
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Recall memories relevant to a task.
 * Returns { results, formatted } where `formatted` is ready to inject into a system prompt.
 */
async function recall(query, opts = {}) {
  if (!ENABLED) return { results: [], formatted: '' };

  const { limit = 5, emotional_filter, useCache = true } = opts;
  const cacheKey = `${query}:${limit}`;

  if (useCache && RECALL_CACHE.has(cacheKey)) {
    const cached = RECALL_CACHE.get(cacheKey);
    if (Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  }

  try {
    const resp = await post('/memory/recall', { query, limit, emotional_filter });
    if (resp.status >= 400 || !resp.body?.results) {
      noteFailure('recall', new Error(`HTTP ${resp.status}${resp.body?.results ? '' : ' (no results field)'}`));
      return { results: [], formatted: '' };
    }
    _degraded = null;

    const results = resp.body.results || [];
    const formatted = formatForPrompt(results, query);
    const value = { results, formatted };

    if (useCache) RECALL_CACHE.set(cacheKey, { at: Date.now(), value });
    return value;
  } catch (e) {
    noteFailure('recall', e);
    return { results: [], formatted: '' };
  }
}

/**
 * Store a memory about a completed task.
 */
async function ingest(content, opts = {}) {
  if (!ENABLED || !content) return null;

  const {
    source    = 'orchestrator',
    importance = 0.5,
    valence   = 0.0,
    type      = 'task_result',
    metadata  = null,
  } = opts;

  announce.memory.thinking('ingest.started', { source, length: content.length });
  try {
    const resp = await post('/memory/ingest', { content, source, importance, valence, type, metadata }, TIMEOUT_MS);
    const id = resp.body?.memory_id || null;
    if (id) announce.memory.ingested(id, { source, importance, type });
    invalidateRecall();
    return id;
  } catch (e) {
    announce.memory.thinking('ingest.failed', { source, error: e.message });
    noteFailure('ingest', e);
    return null;
  }
}

/** Clear the recall cache so newly-ingested memory is recallable instantly. */
function invalidateRecall() { RECALL_CACHE.clear(); }

/**
 * React to a live stimulus.
 */
async function react(stimulus, source = 'orchestrator') {
  if (!ENABLED || !stimulus) return null;
  try {
    const resp = await post('/memory/react', { stimulus, source }, 5000);
    return resp.body || null;
  } catch {
    return null;
  }
}

/**
 * Get current active context from the matrix.
 */
async function getContext() {
  if (!ENABLED) return {};
  try {
    const resp = await get('/memory/context');
    return resp.body?.context || {};
  } catch {
    return {};
  }
}

/**
 * Get lifted symbolic facts.
 */
async function getLiftedFacts() {
  if (!ENABLED) return [];
  try {
    const resp = await get('/memory/lifted');
    return resp.body?.lifted_facts || [];
  } catch {
    return [];
  }
}

/**
 * Health check.
 */
async function isOnline() {
  if (_degraded) return false;
  try {
    const resp = await get('/cognitive/health', 7500);
    if (resp.status !== 200) return false;
    if (resp.body?.status !== 'healthy') return false;
    const memory = resp.body?.services?.memory;
    return !memory || memory.status === 'healthy';
  } catch {
    return false;
  }
}

/**
 * Get memory matrix stats.
 */
async function stats() {
  try {
    const resp = await get('/memory/stats', 3000);
    return resp.body || {};
  } catch {
    return {};
  }
}

// ── Prompt injection helper ───────────────────────────────────────────────────

function formatForPrompt(results, query) {
  if (!results || results.length === 0) return '';

  const lines = [
    `## Relevant Memory Context`,
    `(${results.length} recalled memories for: "${query.substring(0, 60)}")`,
    '',
  ];

  for (const [i, mem] of results.entries()) {
    const content = mem.content || mem.text || '';
    if (!content) continue;

    const score    = mem.score    !== undefined ? ` [${(mem.score * 100).toFixed(0)}%]`  : '';
    const source_  = mem.source   ? ` — from ${mem.source}` : '';
    const ts       = mem.timestamp ? ` (${new Date(mem.timestamp * 1000).toLocaleDateString()})` : '';

    lines.push(`${i + 1}. ${content.substring(0, 300)}${score}${source_}${ts}`);
  }

  lines.push('');
  lines.push('Use this context where relevant. Do not repeat it verbatim.');
  lines.push('');

  return lines.join('\n');
}

// ── Task lifecycle helpers ────────────────────────────────────────────────────

async function preTask(task, intent, agent) {
  const query   = `${intent} ${task}`.substring(0, 200);
  const { formatted } = await recall(query, { limit: 4 });
  return formatted;
}

async function postTask(task, result, agent, success = true) {
  const content = [
    `Task: ${task.substring(0, 200)}`,
    `Agent: ${agent}`,
    `Status: ${success ? 'completed' : 'failed'}`,
    result ? `Result: ${String(result).substring(0, 500)}` : '',
  ].filter(Boolean).join('\n');

  const importance = success ? 0.6 : 0.4;
  const valence    = success ? 0.2 : -0.3;

  const memId = await ingest(content, {
    source     : agent || 'orchestrator',
    importance,
    valence,
    type       : 'task_result',
  });

  if (!success) {
    await react(`Task failed: ${task.substring(0, 100)}`, agent || 'orchestrator');
  }

  return memId;
}

module.exports = {
  recall,
  ingest,
  degraded,
  react,
  getContext,
  getLiftedFacts,
  isOnline,
  stats,
  formatForPrompt,
  preTask,
  postTask,
  invalidateRecall,
  PORT,
};
