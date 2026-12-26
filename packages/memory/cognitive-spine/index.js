'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Node.js bridge to Python cognitive spine (HTTP). Graceful degradation if Python unavailable.
 */

/**
 * packages/memory/cognitive-spine/index.js
 * ========================================
 * Node.js adapter that bridges the memory gateway to the Python cognitive spine.
 *
 * The Python spine (services/cognitive/spine.py) already provides:
 *   - /memory/ingest   — store a memory atom
 *   - /memory/recall  — retrieve similar atoms
 *   - /memory/react    — grounded reasoning with the memory matrix
 *   - /memory/ground   — ground a claim against stored facts
 *   - /rules/assert    — add a symbolic rule
 *   - /rules/query     — query symbolic rules
 *   - /spring/validate — fact trust scoring (SPRING doctrine)
 *
 * This adapter:
 *   1. Converts memory envelopes into the Python ingest format
 *   2. Sends episodic/semantic items to Python for grounding
 *   3. Receives SPRING-validated trust scores back
 *   4. Updates envelope truth status with the validated result
 *
 * Failure mode: if Python spine is unavailable, operations are
 * idempotent and the Node.js layer continues without it (graceful degradation).
 */

const http = require('http');
const { URL } = require('url');

// Configuration — matches services/cognitive/gateway.js
const SPINE_HOST = process.env.COGNITIVE_HOST || '127.0.0.1';
const SPINE_PORT = Number(process.env.COGNITIVE_PUBLIC_PORT || process.env.COGNITIVE_PORT || 7880);
const TIMEOUT_MS = Number(process.env.COGNITIVE_TIMEOUT_MS || 5000);

/**
 * Make an HTTP request to the Python spine.
 * Returns parsed JSON or throws.
 */
function _request(method, path, body = null, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const url = new URL(`http://${SPINE_HOST}:${SPINE_PORT}${path}`);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method,
      headers: {
        'Content-Type': 'application/json',
        'Connection': 'close',
      },
      timeout: timeoutMs,
    };

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) {
          reject(new Error(`spine HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve({ raw });
        }
      });
    });

    req.on('timeout', () => { req.destroy(); reject(new Error(`spine timeout after ${timeoutMs}ms`)); });
    req.on('error', err => reject(new Error(`spine connection error: ${err.message}`)));

    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Ingest a memory envelope into the Python cognitive spine.
 * Converts envelope to the spine's atom format and sends for storage.
 *
 * @param {Object} envelope  - Full memory envelope
 * @returns {Promise<{ ok, memoryId, spring?, error? }>}
 */
async function ingest(envelope) {
  try {
    const payload = {
      content: typeof envelope.content === 'string' ? envelope.content
                : envelope.content?.summary || '',
      type: envelope.layer === 'episodic' ? 'conversation'
          : envelope.layer === 'semantic'  ? 'document'
          : envelope.layer === 'procedural' ? 'procedure'
          : envelope.layer === 'symbolic'  ? 'rule'
          : 'text',
      valence: _emotionalValence(envelope),
      source: envelope.truth?.sourceType || 'agent_reasoning',
      importance: envelope.truth?.confidence ?? 0.5,
      metadata: {
        memoryId: envelope.memoryId,
        layer: envelope.layer,
        kind: envelope.kind,
        scope: envelope.scope,
        lineage: envelope.lineage,
      },
    };

    const result = await _request('POST', '/memory/ingest', payload);
    return {
      ok: true,
      memoryId: result.memory_id || envelope.memoryId,
      spring: result.spring || null,
    };
  } catch (err) {
    // Graceful degradation — Python spine is unavailable
    return { ok: false, memoryId: envelope.memoryId, error: err.message };
  }
}

/**
 * Retrieve grounded recall from the Python memory matrix.
 * Used for deep semantic retrieval beyond the adapter's keyword search.
 *
 * @param {string} query       - Natural language query
 * @param {Object} [opts]
 * @param {number} [opts.limit=5]
 * @param {string} [opts.emotionalFilter]
 * @returns {Promise<{ ok, results: Object[] }>}
 */
async function recall(query, opts = {}) {
  try {
    const result = await _request('POST', '/memory/recall', {
      query,
      limit: opts.limit || 5,
      emotional_filter: opts.emotionalFilter || null,
    });
    return {
      ok: true,
      results: Array.isArray(result.results) ? result.results : [],
    };
  } catch (err) {
    return { ok: false, results: [], error: err.message };
  }
}

/**
 * Apply grounded reasoning to a query using the memory matrix.
 * The react endpoint uses the full neuro-symbolic pipeline.
 *
 * @param {string} query
 * @param {Object} [opts]
 * @returns {Promise<{ ok, grounded?, react? }>}
 */
async function react(query, opts = {}) {
  try {
    const result = await _request('POST', '/memory/react', {
      query,
      context: opts.context || null,
      top_k: opts.topK || 5,
    }, 8000); // react can take longer
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Ground a claim against stored facts using symbolic reasoning.
 * Returns the SPRING trust score and validation result.
 *
 * @param {Object} claim  - { statement, source }
 * @returns {Promise<{ ok, springScore?, status?, label? }>}
 */
async function ground(claim) {
  try {
    const result = await _request('POST', '/spring/validate', {
      source: claim.source || 'agent_reasoning',
      origin: claim.origin || null,
      evidence: claim.evidence || [],
      created_at: claim.createdAt ? new Date(claim.createdAt).getTime() / 1000 : Date.now() / 1000,
    });
    return {
      ok: true,
      springScore: result.spring_rank ?? result.trust_score ?? null,
      status: result.status || 'asserted',
      label: result.spring_label || null,
      detail: result.detail || null,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Assert a symbolic rule in the Datalog rules engine.
 * Used for symbolic layer: permissions, invariants, policies.
 *
 * @param {string} ruleStr   - Datalog rule string, e.g. "may_write(X) :- is_agent(X), not blocked(X)"
 * @param {string} [provenance]
 * @returns {Promise<{ ok, factId?, error? }>}
 */
async function assertRule(ruleStr, provenance = 'memory_gateway') {
  try {
    const result = await _request('POST', '/rules/assert', {
      fact: ruleStr,
      provenance,
    });
    return { ok: true, factId: result.id || null };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Query the symbolic rules engine.
 *
 * @param {string} queryStr
 * @returns {Promise<{ ok, results: string[] }>}
 */
async function queryRules(queryStr) {
  try {
    const result = await _request('POST', '/rules/query', { query: queryStr });
    return { ok: true, results: Array.isArray(result.results) ? result.results : [] };
  } catch (err) {
    return { ok: false, results: [], error: err.message };
  }
}

/**
 * Health check — is the Python spine reachable and warmed up?
 * @returns {Promise<{ ok, status: string, detail?: string }>}
 */
async function healthCheck() {
  try {
    const result = await _request('GET', '/health', null, 3000);
    const ready = result.status === 'healthy' || result.status === 'warming';
    return {
      ok: ready,
      status: result.status || 'unknown',
      detail: result.ready === false ? 'still warming' : (result.detail || null),
      uptime: result.uptime || null,
    };
  } catch (err) {
    return { ok: false, status: 'unreachable', detail: err.message };
  }
}

// ── Internal ──────────────────────────────────────────────────────────────────

/**
 * Map an envelope's affective content to a [-1, 1] emotional valence score.
 * Used by the Python memory matrix for emotional tone indexing.
 */
function _emotionalValence(envelope) {
  if (envelope.layer !== 'affective') return 0.0;
  const kind = envelope.kind;
  const valenceMap = {
    frustration:   -0.7,
    urgency:       -0.3,
    disagreement:  -0.5,
    satisfaction:   0.8,
    excitement:    0.9,
    calm:          0.2,
    neutral:       0.0,
  };
  return valenceMap[kind] ?? 0.0;
}

module.exports = { ingest, recall, react, ground, assertRule, queryRules, healthCheck };
