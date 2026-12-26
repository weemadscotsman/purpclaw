'use strict';
/**
 * lib/mcp-http-bridge.js — the "77" endpoint service.
 *
 * Exposes PURPCLAW's canonical MCP ToolRuntime over HTTP for the phone
 * (PurpClaw Mobile computer-use / CUA). Wraps the same ToolRuntime the stdio
 * MCP server (lib/mcp-server.js) uses — one tool registry, one permission
 * manager, no second brain.
 *
 * Wire:
 *   GET  /mcp/tools            → { tools: [ {name, description, inputSchema} ] }
 *   POST /mcp/call             → { name, arguments } executed via ToolRuntime
 *   GET  /health               → { ok: true, tools: N }
 *
 * Auth: `Authorization: Bearer <HOME_API_KEY>` on every route. The key must
 * match the HOME_API_KEY the phone already stores in its vault, so the phone
 * reuses its existing bridge credential — no new secret to rotate.
 *
 * Run:  node lib/mcp-http-bridge.js   (listens on :7777, LAN only by default)
 */

const http = require('http');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.MCP_HTTP_PORT || 7777);
const HOST = process.env.MCP_HTTP_HOST || '0.0.0.0';
const HOME_API_KEY = process.env.HOME_API_KEY ||
  (() => {
    try { return require('fs').readFileSync(require('path').join(__dirname, '../keys/home-api-key.txt'), 'utf8').trim(); } catch (_) { return ''; }
  })();

const { ToolRuntime } = require('./tool-runtime');
const RUNTIME = new ToolRuntime({ permissionProfile: process.env.MCP_PROFILE || 'standard' });

function timingSafeEqual(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function authorized(req) {
  if (!HOME_API_KEY) return true; // no key configured on PC → operator accepted open-LAN mode
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return token && timingSafeEqual(token, HOME_API_KEY);
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limitBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

let pendingPairing = null; // one code shared across requests; consumed once
const server = http.createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  try {
    const pairingRoute = url === '/pair/start' || url === '/pair/claim';
    if (!pairingRoute && !authorized(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED: bad or missing Bearer HOME_API_KEY' });

    if (req.method === 'GET' && (url === '/health' || url === '/mcp/health')) {
      const tools = RUNTIME.catalog();
      return json(res, 200, { ok: true, service: 'purpclaw-mcp-http-bridge', tools: tools.length, host: os.hostname() });
    }

    if (req.method === 'GET' && (url === '/mcp/tools' || url === '/mcp/tools/list')) {
      const tools = RUNTIME.catalog().map(t => ({
        name: t.name, description: t.description, inputSchema: t.inputSchema || t.input_schema
      }));
      return json(res, 200, { ok: true, count: tools.length, tools });
    }

    // ── SECURE PAIRING (2026-10-27) ─────────────────────────────────────────
    // The operator starts pairing AT the PC (localhost only — a remote request
    // can never mint a code). The phone claims the code once over the LAN; the
    // bridge returns HOME_API_KEY a single time and invalidates the code.
    if (req.method === 'GET' && url === '/pair/start') {
      const local = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (local !== '127.0.0.1' && local !== '::1') {
        return json(res, 403, { ok: false, error: 'PAIRING_STARTS_ON_THE_PC_ONLY' });
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      pendingPairing = { code, expiresAtMs: Date.now() + 5 * 60_000 };
      console.log(`[pairing] code ${code} valid 5 minutes — enter it on the phone`);
      return json(res, 200, { ok: true, code, expiresInSeconds: 300 });
    }
    if (req.method === 'POST' && url === '/pair/claim') {
      const u = new URL(req.url, 'http://x');
      const code = (u.searchParams.get('code') || '').trim();
      if (!pendingPairing || pendingPairing.code !== code || Date.now() > pendingPairing.expiresAtMs) {
        return json(res, 403, { ok: false, error: 'INVALID_OR_EXPIRED_PAIRING_CODE' });
      }
      pendingPairing = null; // single use
      if (!HOME_API_KEY) return json(res, 500, { ok: false, error: 'NO_HOME_API_KEY_CONFIGURED_ON_PC' });
      console.log('[pairing] ✅ claimed — HOME_API_KEY transferred to the phone');
      return json(res, 200, { ok: true, secretName: 'HOME_API_KEY', secretValue: HOME_API_KEY });
    }

    if (req.method === 'POST' && (url === '/mcp/call' || url === '/mcp/tools/call')) {
      const raw = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(raw || '{}'); } catch (_) { return json(res, 400, { ok: false, error: 'INVALID_JSON' }); }
      const name = String(parsed.name || '').trim();
      if (!name) return json(res, 400, { ok: false, error: 'TOOL_NAME_REQUIRED' });
      const args = parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {};
      const callId = parsed.callId || `cua-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await RUNTIME.invoke(name, args, { callId, source: 'purpclaw-mobile-cua' });
      return json(res, 200, { ok: !!result.ok, callId, name, ...result });
    }

    return json(res, 404, { ok: false, error: 'UNKNOWN_ROUTE', routes: ['/health', '/mcp/tools', '/mcp/call'] });
  } catch (error) {
    return json(res, 500, { ok: false, error: error.message || 'BRIDGE_INTERNAL_ERROR' });
  }
});

server.listen(PORT, HOST, () => {
  const tools = RUNTIME.catalog();
  console.log(`[mcp-http-bridge] listening on ${HOST}:${PORT} — ${tools.length} canonical tools, auth=${HOME_API_KEY ? 'Bearer HOME_API_KEY' : 'OPEN (no key configured)'}`);
  console.log(`[mcp-http-bridge] tools: ${tools.map(t => t.name).join(', ')}`);
});
