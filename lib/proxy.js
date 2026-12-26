'use strict';

/**
 * lib/proxy.js — SOCKS5 + HTTP/HTTPS proxy routing
 *
 * Supports:
 * - socks5://  (via https-proxy-agent which wraps socks)
 * - http://   (direct)
 * - https://  (direct with TLS)
 *
 * Env: PURPCLAW_PROXY_URL=socks5://user:pass@host:port
 *      PURPCLAW_PROXY_POOL=["socks5://...","http://..."]  (JSON array)
 *
 * Usage:
 *   const { proxyAgent, setProxy, clearProxy } = require('./proxy');
 *   const response = await fetch(url, { agent: proxyAgent() });
 */

const { Agent: HttpAgent } = require('http');
const { Agent: HttpsAgent } = require('https');
const { URL } = require('url');

// Try to load https-proxy-agent (handles socks5:// and http://)
let HttpsProxyAgent;
try {
  HttpsProxyAgent = require('https-proxy-agent');
} catch {
  HttpsProxyAgent = null;
}

// ── Proxy Config ──────────────────────────────────────────────────────────────

let _proxyUrl   = process.env.PURPCLAW_PROXY_URL || null;
let _proxyPool  = [];
let _poolIndex  = 0;
let _proxyStats = { used: 0, failed: 0, successes: 0 };

try {
  if (process.env.PURPCLAW_PROXY_POOL) {
    _proxyPool = JSON.parse(process.env.PURPCLAW_PROXY_POOL);
  }
} catch { /* ignore */ }

/**
 * Parse a proxy URL and validate its scheme.
 */
function parseProxy(urlStr) {
  try {
    const url = new URL(urlStr);
    const scheme = url.protocol.replace(/:$/, '');
    if (!['socks5', 'socks', 'http', 'https'].includes(scheme)) {
      return { valid: false, reason: `Unsupported scheme: ${scheme}` };
    }
    return { valid: true, url, scheme };
  } catch (e) {
    return { valid: false, reason: e.message };
  }
}

/**
 * Create an HTTP/HTTPS agent for a given proxy URL.
 * Works with: socks5://, socks://, http://, https://
 */
function createAgent(proxyUrl) {
  if (!HttpsProxyAgent) {
    throw new Error('https-proxy-agent not installed. Run: npm install https-proxy-agent --no-fund --no-audit');
  }
  return new HttpsProxyAgent(proxyUrl);
}

/**
 * Get the current proxy agent, or null if no proxy configured.
 */
function proxyAgent() {
  if (!_proxyUrl) return undefined; // undefined = use default (no proxy)
  return createAgent(_proxyUrl);
}

/**
 * Get the next proxy from the pool (round-robin).
 */
function poolAgent() {
  if (_proxyPool.length === 0) return undefined;
  const url = _proxyPool[_poolIndex % _proxyPool.length];
  _poolIndex++;
  return createAgent(url);
}

/**
 * Set the active proxy URL.
 */
function setProxy(url) {
  if (!url) {
    _proxyUrl = null;
    return;
  }
  const parsed = parseProxy(url);
  if (!parsed.valid) throw new Error(`Invalid proxy URL: ${parsed.reason}`);
  _proxyUrl = url;
}

/**
 * Add a URL to the proxy pool.
 */
function addToPool(url) {
  const parsed = parseProxy(url);
  if (!parsed.valid) throw new Error(`Invalid proxy URL: ${parsed.reason}`);
  _proxyPool.push(url);
}

/**
 * Clear proxy pool.
 */
function clearPool() {
  _proxyPool = [];
  _poolIndex = 0;
}

/**
 * Clear the active proxy (direct mode).
 */
function clearProxy() {
  _proxyUrl = null;
}

/**
 * Get proxy status.
 */
function getProxyStatus() {
  return {
    active: _proxyUrl || null,
    poolSize: _proxyPool.length,
    poolIndex: _poolIndex,
    stats: { ..._proxyStats },
  };
}

/**
 * Record a proxy success/failure (for pool rotation).
 */
function recordResult(success) {
  if (success) {
    _proxyStats.successes++;
  } else {
    _proxyStats.failed++;
    // Rotate to next proxy in pool on failure
    if (_proxyPool.length > 0) {
      _poolIndex = (_poolIndex + 1) % _proxyPool.length;
    }
  }
  _proxyStats.used++;
}

/**
 * Wrap an HTTP request options object with proxy agent.
 * Sets agent for both http: and https: URLs.
 */
function wrapRequestOptions(opts, proxyUrl) {
  if (!proxyUrl) return opts;
  const agent = createAgent(proxyUrl);
  const parsed = new URL(opts.url || opts.path || 'http://localhost');
  if (parsed.protocol === 'https:') {
    return { ...opts, agent: agent };
  }
  return { ...opts, agent: agent };
}

/**
 * Fetch with proxy — drop-in for fetch() with proxy support.
 */
async function fetchWithProxy(url, opts = {}) {
  const agent = _proxyUrl ? createAgent(_proxyUrl) : undefined;
  const urlObj = new URL(url);
  const isHttps = urlObj.protocol === 'https:';

  const fetchOpts = {
    ...opts,
    ...(isHttps ? { agent } : {}),
    ...(!isHttps && agent ? { agent } : {}),
  };

  return fetch(url, fetchOpts);
}

/**
 * Proxy-aware LLM fetch wrapper.
 * Uses configured proxy for all outbound LLM API calls.
 */
async function llmFetch(url, opts = {}) {
  return fetchWithProxy(url, opts);
}

/**
 * Get an HTTP agent configured for proxy.
 * Returns { httpAgent, httpsAgent } for use with http.request/https.request.
 */
function getAgents() {
  if (!_proxyUrl) {
    return { httpAgent: new HttpAgent(), httpsAgent: new HttpsAgent() };
  }
  const agent = createAgent(_proxyUrl);
  return { httpAgent: agent, httpsAgent: agent };
}

/**
 * Config file helpers — load/save proxy config from PURP_DIR/config.json
 */
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const PURP_DIR = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const CONFIG_PATH = path.join(PURP_DIR, 'config.json');

function loadProxyConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch { return {}; }
}

function saveProxyConfig(cfg) {
  const full = loadProxyConfig();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...full, ...cfg }, null, 2));
}

function persistProxy() {
  if (_proxyUrl) saveProxyConfig({ proxy_url: _proxyUrl });
}

function persistPool() {
  if (_proxyPool.length) saveProxyConfig({ proxy_pool: _proxyPool });
}

module.exports = {
  proxyAgent,
  poolAgent,
  setProxy,
  clearProxy,
  addToPool,
  clearPool,
  getProxyStatus,
  recordResult,
  wrapRequestOptions,
  fetchWithProxy,
  llmFetch,
  getAgents,
  parseProxy,
  persistProxy,
  persistPool,
};
