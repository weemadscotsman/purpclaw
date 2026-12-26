'use strict';
/**
 * lib/web-search-rate-limit.js — Round 2/A: web_search rate limiter.
 *
 * Eddie audit ask 2026-07-17 / 2026-07-18: "web_search handles rate limits
 * and changed HTML." Default DuckDuckGo HTML backend has no formal rate
 * limit but the site WILL throttle or 503 if you scrape too aggressively.
 * This module enforces a per-process budget.
 *
 * Defaults: 30 requests/minute, sliding window. Override with
 * PURPCLAW_WEBSEARCH_PER_MIN env var.
 *
 * USAGE:
 *   const WSR = require('./lib/web-search-rate-limit');
 *   const { allowed, retryAfterMs, remaining } = WSR.allow();
 *   if (!allowed) return error;
 *   ...
 */

const PER_MIN = parseInt(process.env.PURPCLAW_WEBSEARCH_PER_MIN || '30', 10);

// Sliding window: track timestamps of recent calls.
const _calls = [];
const WINDOW_MS = 60_000;

function allow(now = Date.now()) {
  // Drop entries outside the window.
  while (_calls.length && _calls[0] < now - WINDOW_MS) _calls.shift();
  if (_calls.length >= PER_MIN) {
    const retryAfterMs = (_calls[0] + WINDOW_MS) - now;
    return { allowed: false, retryAfterMs: Math.max(retryAfterMs, 100), remaining: 0 };
  }
  _calls.push(now);
  return { allowed: true, remaining: PER_MIN - _calls.length, retryAfterMs: 0 };
}

function reset() { _calls.length = 0; }

function summary() {
  const now = Date.now();
  while (_calls.length && _calls[0] < now - WINDOW_MS) _calls.shift();
  return {
    per_min: PER_MIN,
    used: _calls.length,
    remaining: PER_MIN - _calls.length,
    window_seconds: WINDOW_MS / 1000,
  };
}

module.exports = {
  allow,
  reset,
  summary,
  PER_MIN,
  VERSION: '1.0.0',
};
