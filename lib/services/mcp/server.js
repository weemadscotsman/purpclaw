'use strict';
/**
 * lib/services/mcp/server.js — MCP server and session classes.
 *
 * @todo [MEDIUM] Build out full McpServer/McpSession implementation.
 *   The HTTP MCP surface (lib/routes/mcp.js → buildMcpRouter) is dead code
 *   — it is never wired into bin/purpclaw.js. The working MCP entry is
 *   lib/mcp-server.js (stdio JSON-RPC). Once HTTP MCP is wired in,
 *   this stub should be replaced with a full implementation.
 */

const path = require('path');
const PKG = require(path.join(__dirname, '..', '..', '..', 'package.json'));

class McpSession {
  constructor(id, server, transport) {
    this.id = id;
    this._server = server;
    this._transport = transport;
    this._capabilities = null;
    this._initialized = false;
  }
  send(result) { throw new Error('McpSession.send() not implemented — HTTP MCP not wired'); }
  notify(method, params) { throw new Error('McpSession.notify() not implemented — HTTP MCP not wired'); }
  close() {}
}

class McpServer {
  constructor(opts = {}) {
    this._opts = opts;
    this._sessions = new Map();
    this._capabilities = {
      protocolVersion: '2024-11-05',
      capabilities: {
        tools:    { listChanged: true },
        resources: { subscribe: false, listChanged: false },
        prompts:  { listChanged: false },
      },
      serverInfo: {
        name:    'purpclaw',
        version: PKG.version || '0.1.0',
      },
    };
  }

  createSession(transport) {
    const id = Math.random().toString(36).slice(2);
    const session = new McpSession(id, this, transport);
    this._sessions.set(id, session);
    return session;
  }

  getSession(id) { return this._sessions.get(id) || null; }
  closeSession(id) { this._sessions.delete(id); }
  closeAllSessions() { this._sessions.clear(); }
}

module.exports = { McpServer, McpSession };
