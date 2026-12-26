'use strict';

/**
 * lib/control/drivers/websearch.js
 * ══════════════════════════════════════════════════════════════
 * Native web search + fetch driver — wraps HTTP/HTTPS GET
 * requests and Bing web search as a PurpClawDriver.
 *
 * Inspired by MiniMax Code's "Web Search & Data" support-system
 * capability and Hermes Harness's tool layer. No external API
 * keys required; uses Bing's public search endpoint and Node's
 * built-in `https` module.
 *
 * Capabilities:
 *   websearch.search    → Bing search, returns top N results
 *                          (title, url, snippet) as JSON
 *   websearch.fetch     → HTTP/HTTPS GET a URL, returns title +
 *                          stripped text content
 *   websearch.ping      → health-probe a URL (status + latency)
 *
 * Mutating: none (all read-only)
 * Destructive: none
 * MCP ranking: never
 */

const https = require('https');
const http = require('http');
const { URL } = require('url');
const { BaseDriver } = require('../sdk/driver');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BING_HOST = 'www.bing.com';
const DEFAULT_LIMIT = 10;
const DEFAULT_TIMEOUT_MS = 20000;

class WebsearchDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'websearch_native',
      application: 'websearch',
      surface: 'NATIVE_CLI', // HTTP-based; we run requests in-process, no external CLI
      version: '0.1.0',
      ...opts,
    });
    this.defaultTimeoutMs = opts.defaultTimeoutMs || DEFAULT_TIMEOUT_MS;
    this.userAgent = opts.userAgent || USER_AGENT;
  }

  // ── internal: HTTP GET, returns { statusCode, headers, body } ─────
  _httpGet(rawUrl, opts = {}) {
    return new Promise((resolve, reject) => {
      let url;
      try { url = new URL(rawUrl); } catch (e) { return reject(new Error(`Invalid URL: ${rawUrl}`)); }
      const lib = url.protocol === 'https:' ? https : http;
      const req = lib.request({
        method: 'GET',
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        headers: {
          'User-Agent': this.userAgent,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(opts.headers || {}),
        },
        timeout: opts.timeoutMs || this.defaultTimeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          // Handle common encodings: gzip / deflate / br
          const enc = (res.headers['content-encoding'] || '').toLowerCase();
          let body;
          try {
            if (enc === 'gzip' || enc === 'deflate') {
              const zlib = require('zlib');
              body = zlib.gunzipSync(buf).toString('utf8');
              if (enc === 'deflate') body = zlib.inflateSync(buf).toString('utf8');
            } else if (enc === 'br') {
              const zlib = require('zlib');
              body = zlib.brotliDecompressSync(buf).toString('utf8');
            } else {
              body = buf.toString('utf8');
            }
          } catch (e) {
            return reject(new Error(`Failed to decompress response (${enc}): ${e.message}`));
          }
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body,
            url: rawUrl,
            finalUrl: res.headers.location || rawUrl,
          });
        });
      });
      req.on('error', e => reject(new Error(`HTTP error: ${e.message}`)));
      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${opts.timeoutMs || this.defaultTimeoutMs}ms`));
      });
      req.end();
    });
  }

  // ── internal: strip HTML to readable text ───────────────────────
  _htmlToText(html) {
    if (!html) return '';
    let s = html;
    // Remove script/style
    s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
    s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
    // Replace block elements with newlines
    s = s.replace(/<\/(p|div|li|h[1-6]|tr|br|hr|article|section|header|footer|nav)>/gi, '\n');
    s = s.replace(/<br\s*\/?\s*>/gi, '\n');
    // Strip remaining tags
    s = s.replace(/<[^>]+>/g, '');
    // Decode common entities
    s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
         .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    // Collapse whitespace
    s = s.replace(/[ \t]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{2,}/g, '\n\n');
    return s.trim();
  }

  // ── internal: extract <title> from HTML ────────────────────────
  _extractTitle(html) {
    if (!html) return null;
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!m) return null;
    return m[1].replace(/\s+/g, ' ').trim();
  }

  // ── internal: parse Bing search results ────────────────────────
  // Bing's HTML uses <li class="b_algo"> for organic results.
  // Each contains an <h2><a> with the title + href, and a <p> with snippet.
  _parseBingResults(html) {
    const out = [];
    if (!html) return out;
    const itemRe = /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
    let m;
    while ((m = itemRe.exec(html)) !== null) {
      const block = m[1];
      // Title + href from first <h2><a href="...">TITLE</a></h2>
      const linkMatch = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h2>/i);
      if (!linkMatch) continue;
      // Decode HTML entities in the href (Bing emits &amp; between params)
      let url = linkMatch[1].replace(/&amp;/g, '&');
      const title = linkMatch[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      // Snippet from <p class="b_lineclamp..."> or first <p>
      const snipMatch = block.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
        || block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      let snippet = '';
      if (snipMatch) {
        snippet = snipMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      }
      // Bing's <a href> is a redirect — extract the real URL if present
      // Bing format: https://www.bing.com/ck/a?!&...&u=<encoded>&ntb=1
      // The `u=` value is typically base64 of the real URL with a 1-2 char
      // Bing-specific prefix (e.g. 'a1', 'a2'). The href attribute may also
      // have HTML-escaped ampersands (&amp;). Decode stepwise.
      const decoded = url.replace(/&amp;/g, '&');
      const uMatch = decoded.match(/[?&]u=([^&"]+)/);
      if (uMatch) {
        let real = uMatch[1];
        // Try base64 (with 1-2 char prefix stripped)
        for (let strip = 0; strip <= 3; strip++) {
          const candidate = strip === 0 ? real : real.slice(strip);
          if (candidate.length < 8) break;
          try {
            const b64 = Buffer.from(candidate, 'base64').toString('utf8');
            if (b64 && /^https?:\/\//.test(b64)) { real = b64; break; }
          } catch { /* try next strip */ }
        }
        // If still not a URL, try URL-decode
        if (!/^https?:\/\//.test(real)) {
          try {
            const dec = decodeURIComponent(real);
            if (/^https?:\/\//.test(dec)) real = dec;
          } catch { /* keep current */ }
        }
        url = real;
      }
      if (url.startsWith('/')) url = 'https://' + BING_HOST + url;
      if (title && url) {
        out.push({ title, url, snippet });
      }
    }
    return out;
  }

  // ── identify ──────────────────────────────────────────────────────
  async identify(ctx) {
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
      userAgent: this.userAgent,
      providers: ['bing-search', 'http-get'],
    };
  }

  // ── capabilities ──────────────────────────────────────────────────
  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'websearch.search', actions: ['run'], mutating: false },
        { id: 'websearch.fetch',  actions: ['run'], mutating: false },
        { id: 'websearch.ping',   actions: ['run'], mutating: false },
      ],
    };
  }

  // ── health ───────────────────────────────────────────────────────
  async health(ctx) {
    const start = Date.now();
    const problems = [];
    // Probe example.com — should always return 200
    try {
      const r = await this._httpGet('https://example.com/', { timeoutMs: 10000 });
      if (r.statusCode !== 200) {
        problems.push({
          code: 'PROBE_NON_OK',
          message: `example.com returned HTTP ${r.statusCode}`,
          severity: 'warn',
        });
      }
    } catch (e) {
      problems.push({
        code: 'NETWORK_UNREACHABLE',
        message: `Network probe failed: ${e.message}`,
        severity: 'error',
      });
    }
    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: true,
      version: this.version,
      userAgent: this.userAgent,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  // ── preflight ────────────────────────────────────────────────────
  async preflight(operation, ctx) {
    const issues = [];
    const cap = operation.capability;
    const args = operation.args || {};
    if (cap === 'websearch.search') {
      if (!args.query || typeof args.query !== 'string' || args.query.trim() === '') {
        issues.push('Missing required arg: query');
      }
    }
    if (cap === 'websearch.fetch' || cap === 'websearch.ping') {
      if (!args.url || typeof args.url !== 'string' || args.url.trim() === '') {
        issues.push('Missing required arg: url');
      } else {
        try { new URL(args.url); } catch { issues.push(`Invalid URL: ${args.url}`); }
      }
    }
    return { canExecute: issues.length === 0, issues, checkedAt: new Date().toISOString() };
  }

  // ── execute ──────────────────────────────────────────────────────
  async execute(operation, ctx) {
    const cap = operation.capability;
    const args = operation.args || {};
    const startedAt = new Date().toISOString();
    if (cap === 'websearch.search') return this._executeSearch(args, startedAt);
    if (cap === 'websearch.fetch')  return this._executeFetch(args, startedAt);
    if (cap === 'websearch.ping')   return this._executePing(args, startedAt);
    return {
      status: 'FAILURE', capability: cap, error: `Unknown capability: ${cap}`,
      startedAt, completedAt: new Date().toISOString(),
    };
  }

  async _executeSearch(args, startedAt) {
    const query = String(args.query).trim();
    const limit = Math.max(1, Math.min(args.limit || DEFAULT_LIMIT, 50));
    const url = `https://${BING_HOST}/search?q=${encodeURIComponent(query)}&count=${limit}`;
    const t = Date.now();
    try {
      const r = await this._httpGet(url, {
        timeoutMs: args.timeoutMs || this.defaultTimeoutMs,
        headers: { 'Accept-Language': 'en-US,en;q=0.9' },
      });
      if (r.statusCode !== 200) {
        return {
          status: 'FAILURE',
          capability: 'websearch.search',
          query, url, statusCode: r.statusCode,
          error: `Bing returned HTTP ${r.statusCode}`,
          startedAt, completedAt: new Date().toISOString(),
          durationMs: Date.now() - t,
        };
      }
      const results = this._parseBingResults(r.body);
      return {
        status: 'SUCCESS',
        capability: 'websearch.search',
        query,
        url,
        resultCount: results.length,
        results,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - t,
      };
    } catch (e) {
      return {
        status: 'FAILURE',
        capability: 'websearch.search',
        query, url,
        error: e.message,
        startedAt, completedAt: new Date().toISOString(),
        durationMs: Date.now() - t,
      };
    }
  }

  async _executeFetch(args, startedAt) {
    const url = args.url;
    const t = Date.now();
    try {
      const r = await this._httpGet(url, { timeoutMs: args.timeoutMs || this.defaultTimeoutMs });
      const html = r.body;
      const title = this._extractTitle(html);
      const text = this._htmlToText(html);
      const truncated = text.length > args.maxChars ? text.slice(0, args.maxChars) + '…' : text;
      return {
        status: r.statusCode >= 200 && r.statusCode < 400 ? 'SUCCESS' : 'FAILURE',
        capability: 'websearch.fetch',
        url,
        finalUrl: r.finalUrl,
        statusCode: r.statusCode,
        contentType: r.headers['content-type'] || null,
        title,
        text: truncated,
        textLength: text.length,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - t,
      };
    } catch (e) {
      return {
        status: 'FAILURE',
        capability: 'websearch.fetch',
        url,
        error: e.message,
        startedAt, completedAt: new Date().toISOString(),
        durationMs: Date.now() - t,
      };
    }
  }

  async _executePing(args, startedAt) {
    const url = args.url;
    const t = Date.now();
    try {
      const r = await this._httpGet(url, { timeoutMs: args.timeoutMs || 10000 });
      return {
        status: 'SUCCESS',
        capability: 'websearch.ping',
        url,
        finalUrl: r.finalUrl,
        statusCode: r.statusCode,
        latencyMs: Date.now() - t,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    } catch (e) {
      return {
        status: 'FAILURE',
        capability: 'websearch.ping',
        url,
        error: e.message,
        latencyMs: Date.now() - t,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }
  }

  // ── verify ───────────────────────────────────────────────────────
  async verify(operation, result, ctx) {
    if (result.status !== 'SUCCESS') {
      return { passed: false, reason: result.error || 'execute reported non-success', verifiedAt: new Date().toISOString() };
    }
    if (result.capability === 'websearch.search') {
      if (!Array.isArray(result.results) || result.results.length === 0) {
        return { passed: false, reason: 'search returned no results', verifiedAt: new Date().toISOString() };
      }
      for (const r of result.results) {
        if (!r.title || !r.url) {
          return { passed: false, reason: 'result missing title or url', verifiedAt: new Date().toISOString() };
        }
      }
    }
    if (result.capability === 'websearch.fetch') {
      if (!result.text || result.text.length < 10) {
        return { passed: false, reason: 'fetched text too short', verifiedAt: new Date().toISOString() };
      }
    }
    return { passed: true, verifiedAt: new Date().toISOString() };
  }

  async recover(failure, ctx) {
    return { recovered: false, reason: 'websearch operations are not auto-recoverable', attemptedAt: new Date().toISOString() };
  }

  async snapshot(ctx) {
    return {
      id: `snap-websearch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      driverId: this.id, createdAt: new Date().toISOString(),
      restorable: false, note: 'websearch is stateless',
    };
  }

  async restore(snapshot, ctx) {
    return { restored: false, reason: 'websearch is stateless' };
  }

  async shutdown(ctx) {
    return { shutdown: true, driverId: this.id, closedAt: new Date().toISOString() };
  }
}

module.exports = WebsearchDriver;
module.exports.WebsearchDriver = WebsearchDriver;
module.exports.default = WebsearchDriver;
