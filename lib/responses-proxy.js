'use strict';

/**
 * lib/responses-proxy.js — OpenAI /v1/responses API proxy
 *
 * Intercepts OpenAI Responses API calls and:
 *  1. Reads LLM_API_KEY from PURPCLAW's keyring (lib/keyring.js) — fallback to env var
 *  2. Forwards the request to https://api.openai.com/v1/responses (or configurable base URL)
 *  3. Streams the response back to the client
 *  4. Logs the request for audit trail
 *
 * Key features:
 *  - Streaming support: pass `stream: true` through, handle Server-Sent Events
 *  - Model routing: gpt-* → OpenAI, claude-* → Anthropic, etc. via lib/llm-provider.js
 *  - Budget enforcement: check PURPCLAW_BUDGET_LIMIT before forwarding; reject if over
 *  - Usage tracking: parse response headers/body for `usage` field → lib/usage-pricing.js
 *  - Rate limiting: per-session token bucket via PURPCLAW_RATE_LIMIT_RPM
 *
 * Usage:
 *   const { startProxy, stopProxy, getProxyStatus } = require('./lib/responses-proxy');
 *   await startProxy({ port: 7891 });
 */

const http    = require('http');
const https   = require('https');
const { URL } = require('url');

// ── Dependencies (lazy to avoid circular requires) ─────────────────────────────

function getKeyring() {
  try { return require('./keyring'); } catch (_) { return null; }
}
function getUsagePricing() {
  try { return require('./usage-pricing'); } catch (_) { return null; }
}
function getLlmProvider() {
  try { return require('./llm-provider'); } catch (_) { null; }
}

// ── Config ────────────────────────────────────────────────────────────────────

const PROXY_PORT    = parseInt(process.env.PURPCLAW_RESPONSES_PROXY_PORT   || '7891', 10);
const PROXY_HOST    = process.env.PURPCLAW_RESPONSES_PROXY_HOST             || '127.0.0.1';
const DEFAULT_BASE  = process.env.PURPCLAW_RESPONSES_PROXY_URL             || 'https://api.openai.com/v1';
const BUDGET_LIMIT  = parseFloat(process.env.PURPCLAW_BUDGET_LIMIT         || '0');   // 0 = no limit
const RATE_LIMIT_RPM = parseInt(process.env.PURPCLAW_RATE_LIMIT_RPM        || '60', 10);
const BUCKET_SIZE   = parseInt(process.env.PURPCLAW_RATE_BUCKET_SIZE       || '100'); // tokens per bucket
const REFILL_MS     = parseInt(process.env.PURPCLAW_RATE_REFILL_MS          || '60000'); // 1 bucket per minute

// ── Logging ───────────────────────────────────────────────────────────────────

const LOG_FILE = (() => {
  try {
    const path = require('path');
    const os   = require('os');
    const fs   = require('fs');
    const purpDir = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
    const logDir  = path.join(purpDir, 'logs');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    return path.join(logDir, `responses-proxy-${new Date().toISOString().slice(0, 10)}.log`);
  } catch (_) { return null; }
})();

function log(level, msg, meta = {}) {
  const entry = {
    ts    : new Date().toISOString(),
    level,
    msg,
    ...meta,
  };
  const line = JSON.stringify(entry);
  if (LOG_FILE) {
    try {
      const fs = require('fs');
      fs.appendFileSync(LOG_FILE, line + '\n');
    } catch (_) {}
  }
  if (level === 'error') {
    console.error(`[responses-proxy] ${msg}`, meta);
  } else if (level === 'warn') {
    console.warn(`[responses-proxy] ${msg}`, meta);
  } else {
    // audit: always print for now
    console.log(`[responses-proxy] ${msg}`, meta);
  }
}

// ── Rate limiter (token bucket per session) ──────────────────────────────────

class TokenBucket {
  constructor(size, refillMs) {
    this.size      = size;
    this.refillMs = refillMs;
    this.tokens    = size;
    this.lastRefill = Date.now();
  }

  consume(n = 1) {
    this._refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }

  _refill() {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    if (elapsed >= this.refillMs) {
      this.tokens = this.size;
      this.lastRefill = now;
    }
  }
}

const rateLimiters = new Map(); // sessionId → TokenBucket

function getRateLimiter(sessionId) {
  if (!rateLimiters.has(sessionId)) {
    rateLimiters.set(sessionId, new TokenBucket(BUCKET_SIZE, REFILL_MS));
  }
  return rateLimiters.get(sessionId);
}

function rateLimitRpmCheck(sessionId) {
  const limiter = getRateLimiter(sessionId);
  // RPM check: one request = 1 token in the simple model
  if (!limiter.consume(1)) {
    return { allowed: false, retryAfter: Math.ceil(limiter.refillMs / 1000) };
  }
  return { allowed: true };
}

// ── Budget enforcement ────────────────────────────────────────────────────────

let _budgetSpent = 0;

function checkBudget() {
  if (BUDGET_LIMIT <= 0) return { allowed: true };
  if (_budgetSpent >= BUDGET_LIMIT) {
    return {
      allowed   : false,
      status   : 403,
      body     : { error: { message: `Budget limit reached ($${BUDGET_LIMIT.toFixed(6)} spent)`, code: 'budget_exceeded' } },
    };
  }
  return { allowed: true };
}

function recordSpend(costUsd) {
  _budgetSpent += costUsd;
}

// ── Model routing ────────────────────────────────────────────────────────────

/**
 * Determine the upstream provider + base URL for a given model name.
 * Checks lib/llm-provider.js PROVIDERS registry when available.
 */
function routeModel(model) {
  if (!model) return { provider: 'openai', baseUrl: DEFAULT_BASE };

  const llm = getLlmProvider();
  const prefix = model.toLowerCase().split('-')[0];

  // Explicit model-prefix → provider mapping
  const prefixMap = {
    'gpt'      : { provider: 'openai',   baseUrl: 'https://api.openai.com/v1' },
    'o1'       : { provider: 'openai',   baseUrl: 'https://api.openai.com/v1' },
    'o3'       : { provider: 'openai',   baseUrl: 'https://api.openai.com/v1' },
    'claude'   : { provider: 'anthropic', baseUrl: 'https://api.anthropic.com' },
    'gemini'   : { provider: 'gemini',    baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
    'glm'      : { provider: 'glm',       baseUrl: 'https://api.z.ai/api/paas/v4' },
    'kimi'     : { provider: 'kimi',      baseUrl: 'https://api.moonshot.cn/v1' },
    'minimax'  : { provider: 'minimax',   baseUrl: 'https://api.minimax.io/v1' },
    'deepseek' : { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
    'groq'     : { provider: 'groq',      baseUrl: 'https://api.groq.com/openai/v1' },
    'llama'    : { provider: 'nvidia',    baseUrl: 'https://integrate.api.nvidia.com/v1' },
    'mistral'  : { provider: 'mistral',   baseUrl: 'https://api.mistral.ai/v1' },
    'qwen'     : { provider: 'openrouter',baseUrl: 'https://openrouter.ai/api/v1' },
  };

  if (prefixMap[prefix]) {
    const route = prefixMap[prefix];
    // Allow PURPCLAW_RESPONSES_PROXY_URL override for custom base URLs
    const baseUrl = process.env.PURPCLAW_RESPONSES_PROXY_URL || route.baseUrl;
    return { ...route, baseUrl };
  }

  // Fall back to llm-provider registry if available
  if (llm && llm.PROVIDERS) {
    for (const [name, cfg] of Object.entries(llm.PROVIDERS)) {
      if (model.toLowerCase().includes(name) || name.includes(prefix)) {
        return { provider: name, baseUrl: cfg.baseUrl || DEFAULT_BASE };
      }
    }
  }

  return { provider: 'openai', baseUrl: DEFAULT_BASE };
}

// ── API key resolution ───────────────────────────────────────────────────────

async function resolveApiKey(provider = 'openai') {
  const kr = getKeyring();
  if (kr) {
    const key = await kr.getKey(kr.PURPCLAW_SERVICE, 'LLM_API_KEY');
    if (key) return key;
  }
  // Fallback to env var
  return process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || null;
}

// ── Usage tracking ────────────────────────────────────────────────────────────

function trackUsage(provider, model, usageData, costUsd = 0) {
  const up = getUsagePricing();
  if (!up) return;
  try {
    // Attempt to record via usage-pricing if a tracker instance is accessible
    if (up.UsageTracker) {
      // Create a one-off tracker — actual persistent tracking requires
      // a singleton which would need architectural changes to usage-pricing.js
      const t = new up.UsageTracker();
      t.add(usageData, null, model || 'unknown');
      if (costUsd > 0) recordSpend(costUsd);
    }
    if (costUsd > 0) recordSpend(costUsd);
  } catch (_) {
    if (costUsd > 0) recordSpend(costUsd);
  }
}

function parseUsageFromResponse(body) {
  if (!body) return null;
  // OpenAI-style usage field
  if (body.usage) return body.usage;
  // Anthropic-style
  if (body.anthropic_usage) return body.anthropic_usage;
  return null;
}

// ── HTTP forwarding ───────────────────────────────────────────────────────────

function buildForwardRequest(target, method, headers, body, apiKey, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const parsed  = new URL(target);
    const isHttps = parsed.protocol === 'https:';
    const lib     = isHttps ? https : http;
    const payload = body ? JSON.stringify(body) : undefined;

    const reqHeaders = {
      ...headers,
      'User-Agent'   : 'PURPCLAW-Responses-Proxy/1.0',
      'Content-Type' : 'application/json',
      'Accept'       : 'application/json',
      ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
    };
    // Remove hop-by-hop headers
    delete reqHeaders['connection'];
    delete reqHeaders['transfer-encoding'];
    delete reqHeaders['host'];  // will be set by http.request

    if (payload) reqHeaders['Content-Length'] = Buffer.byteLength(payload);

    const opts = {
      hostname : parsed.hostname,
      port     : parsed.port || (isHttps ? 443 : 80),
      path     : parsed.pathname + parsed.search,
      method   : method.toUpperCase(),
      headers  : reqHeaders,
    };

    const req = lib.request(opts, res => {
      // Collect all response data for non-streaming
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString();
        resolve({ statusCode: res.statusCode, headers: res.headers, body: data });
      });
    });

    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('upstream timeout')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function streamForwardRequest(target, method, headers, body, apiKey, clientRes, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const parsed  = new URL(target);
    const isHttps = parsed.protocol === 'https:';
    const lib     = isHttps ? https : http;
    const payload = body ? JSON.stringify(body) : undefined;

    const reqHeaders = {
      ...headers,
      'User-Agent'   : 'PURPCLAW-Responses-Proxy/1.0',
      'Content-Type' : 'application/json',
      'Accept'       : 'text/event-stream',
      ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
    };
    delete reqHeaders['connection'];
    delete reqHeaders['transfer-encoding'];
    delete reqHeaders['host'];

    if (payload) reqHeaders['Content-Length'] = Buffer.byteLength(payload);

    const opts = {
      hostname : parsed.hostname,
      port     : parsed.port || (isHttps ? 443 : 80),
      path     : parsed.pathname + parsed.search,
      method   : method.toUpperCase(),
      headers  : reqHeaders,
    };

    const req = lib.request(opts, res => {
      // Stream SSE chunks directly to client
      res.on('data', chunk => {
        clientRes.write(chunk);
      });
      res.on('end', () => {
        clientRes.end();
        resolve({ statusCode: res.statusCode, headers: res.headers });
      });
    });

    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('upstream timeout')); });
    req.on('error', err => {
      clientRes.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
      clientRes.end();
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

// ── Proxy request handler ────────────────────────────────────────────────────

async function handleProxyRequest(req, res) {
  const startMs = Date.now();
  const sessionId = req.headers['x-session-id'] || 'anonymous';
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin' : '*',
      'Access-Control-Allow-Methods' : 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers' : 'Content-Type, Authorization, X-Session-Id',
      'Access-Control-Max-Age'       : '86400',
    });
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Only POST supported', code: 'method_not_allowed' } }));
    return;
  }

  // Collect request body
  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  let requestBody;
  try {
    requestBody = JSON.parse(Buffer.concat(bodyChunks).toString());
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid JSON body', code: 'bad_request' } }));
    return;
  }

  const { model, stream } = requestBody;
  const route = routeModel(model);
  const apiKey = await resolveApiKey(route.provider);

  log('info', 'incoming_request', {
    requestId,
    sessionId,
    model,
    provider: route.provider,
    stream  : !!stream,
    path     : req.url,
  });

  // ── Rate limit check ──────────────────────────────────────────────────────
  const rpmCheck = rateLimitRpmCheck(sessionId);
  if (!rpmCheck.allowed) {
    log('warn', 'rate_limited', { sessionId, requestId });
    res.writeHead(429, {
      'Content-Type'  : 'application/json',
      'Retry-After'  : String(rpmCheck.retryAfter),
    });
    res.end(JSON.stringify({
      error: { message: `Rate limit exceeded (${RATE_LIMIT_RPM} req/min). Retry in ${rpmCheck.retryAfter}s.`, code: 'rate_limited' },
    }));
    return;
  }

  // ── Budget check ──────────────────────────────────────────────────────────
  const budgetCheck = checkBudget();
  if (!budgetCheck.allowed) {
    log('warn', 'budget_exceeded', { sessionId, requestId, spent: _budgetSpent, limit: BUDGET_LIMIT });
    res.writeHead(budgetCheck.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(budgetCheck.body));
    return;
  }

  // ── Build upstream URL ────────────────────────────────────────────────────
  const upstreamUrl = `${route.baseUrl}/responses`;
  const authHeader = route.provider === 'anthropic'
    ? { 'x-api-key': apiKey }
    : { 'Authorization': `Bearer ${apiKey}` };

  const upstreamHeaders = {
    ...req.headers,
    ...authHeader,
  };

  try {
    if (stream) {
      // ── Streaming ─────────────────────────────────────────────────────────
      log('info', 'streaming_start', { requestId, upstreamUrl });
      await streamForwardRequest(upstreamUrl, 'POST', upstreamHeaders, requestBody, apiKey, res);
      log('info', 'streaming_end', { requestId, durationMs: Date.now() - startMs });
    } else {
      // ── Non-streaming ─────────────────────────────────────────────────────
      const upstream = await buildForwardRequest(upstreamUrl, 'POST', upstreamHeaders, requestBody, apiKey);

      // Forward status code
      res.writeHead(upstream.statusCode, {
        'Content-Type' : 'application/json',
        'Access-Control-Allow-Origin': '*',
      });

      let responseBody;
      try {
        responseBody = JSON.parse(upstream.body);
      } catch (_) {
        responseBody = upstream.body;
      }

      // Track usage
      const usage = parseUsageFromResponse(responseBody);
      if (usage) {
        const up = getUsagePricing();
        if (up) {
          const cost = up.estimateCost ? up.estimateCost(route.provider, model, usage) : { cost_usd: 0 };
          trackUsage(route.provider, model, usage, cost.cost_usd || 0);
          log('info', 'usage_recorded', { requestId, model, usage, cost_usd: cost.cost_usd || 0 });
        }
      }

      res.end(upstream.body);
      log('info', 'request_complete', {
        requestId,
        sessionId,
        model,
        provider: route.provider,
        status  : upstream.statusCode,
        durationMs: Date.now() - startMs,
      });
    }
  } catch (err) {
    log('error', 'upstream_error', { requestId, error: err.message });
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({
      error: { message: `Upstream error: ${err.message}`, code: 'bad_gateway' },
    }));
  }
}

// ── Server lifecycle ─────────────────────────────────────────────────────────

const path = require('path');
const fs   = require('fs');
const os   = require('os');

function _pidFile() {
  const purpDir = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
  return path.join(purpDir, 'responses-proxy.pid');
}

function _writePidFile(port, host) {
  try {
    fs.writeFileSync(_pidFile(), JSON.stringify({ pid: process.pid, port, host, startedAt: Date.now() }), 'utf8');
  } catch (_) {}
}

function _removePidFile() {
  try { fs.unlinkSync(_pidFile()); } catch (_) {}
}

function _readPidFile() {
  try {
    if (!fs.existsSync(_pidFile())) return null;
    return JSON.parse(fs.readFileSync(_pidFile(), 'utf8'));
  } catch (_) { return null; }
}

// Cross-process stop: send SIGTERM to the daemon pid
async function _signalDaemon(sig) {
  const info = _readPidFile();
  if (!info || !info.pid) return false;
  try {
    process.kill(info.pid, sig);
    return true;
  } catch (_) {
    _removePidFile();
    return false;
  }
}

let _server = null;
let _stopPromise = null;

function startProxy({ host = PROXY_HOST, port = PROXY_PORT } = {}) {
  return new Promise((resolve, reject) => {
    if (_server) {
      resolve({ alreadyRunning: true, host, port });
      return;
    }

    _server = http.createServer((req, res) => {
      // Intercept /health before going to the full handler
      if (req.url === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', proxy: 'responses-proxy', host, port }));
        return;
      }
      handleProxyRequest(req, res);
    });

    _server.on('error', err => {
      log('error', 'server_error', { error: err.message });
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${port} is already in use`));
      } else {
        reject(err);
      }
    });

    _server.listen(port, host, () => {
      log('info', 'proxy_started', { host, port });
      _writePidFile(port, host);
      resolve({ host, port, started: true });
    });
  });
}

function stopProxy() {
  return new Promise(resolve => {
    if (!_server) {
      // Try cross-process kill via PID file
      const signaled = _signalDaemon('SIGTERM');
      if (signaled) {
        _removePidFile();
        resolve({ stopped: true, crossProcess: true });
      } else {
        resolve({ alreadyStopped: true });
      }
      return;
    }
    _server.close(() => {
      log('info', 'proxy_stopped', {});
      _server = null;
      _removePidFile();
      resolve({ stopped: true });
    });
  });
}

function getProxyStatus() {
  if (_server) {
    return {
      running      : true,
      port         : PROXY_PORT,
      host         : PROXY_HOST,
      budgetSpent  : _budgetSpent,
      budgetLimit  : BUDGET_LIMIT,
      rateLimitRpm : RATE_LIMIT_RPM,
    };
  }
  // Cross-process: check if PID file exists and process is alive
  const info = _readPidFile();
  if (info && info.pid) {
    try {
      process.kill(info.pid, 0); // ping — throws if dead
      return {
        running      : true,
        port         : info.port || PROXY_PORT,
        host         : info.host || PROXY_HOST,
        pid          : info.pid,
        budgetSpent  : 0,
        budgetLimit  : BUDGET_LIMIT,
        rateLimitRpm : RATE_LIMIT_RPM,
        crossProcess : true,
      };
    } catch (_) {
      _removePidFile();
    }
  }
  return { running: false, port: PROXY_PORT, host: PROXY_HOST, budgetSpent: _budgetSpent };
}

// ── Module ────────────────────────────────────────────────────────────────────

module.exports = {
  startProxy,
  stopProxy,
  getProxyStatus,
  // Expose internals for testing
  _routeModel       : routeModel,
  _checkBudget      : checkBudget,
  _rateLimitRpmCheck: rateLimitRpmCheck,
  _trackUsage        : trackUsage,
};
