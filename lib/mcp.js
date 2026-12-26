'use strict';
/**
 * lib/mcp.js — Model Context Protocol (MCP) client integration.
 *
 * The MCP SDK lets any tool server expose itself via JSON-RPC over
 * stdio. We spawn each server as a tracked child, then surface its
 * tools through the regular ToolRegistry so the agent loop can call
 * them like any other tool.
 *
 * Config (E:/tmp/.purpclaw/mcp.json or ~/.config/purpclaw/mcp.json):
 *   {
 *     "servers": {
 *       "filesystem": {
 *         "command": "npx",
 *         "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
 *       },
 *       "github": {
 *         "command": "npx",
 *         "args": ["-y", "@modelcontextprotocol/server-github"],
 *         "env": { "GITHUB_TOKEN": "..." }
 *       }
 *     }
 *   }
 *
 * Usage:
 *   const mcp = require('./mcp');
 *   await mcp.loadServers();
 *   const tools = mcp.listTools();   // MCP tool defs in ToolRegistry format
 *   const result = await mcp.callTool('filesystem', 'read_file', { path: '/tmp/foo' });
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

let _client = null;
let _transport = null;
const _servers = new Map();      // name → { config, process, transport, tools }
const _tools   = [];              // flat list of { server, name, description, inputSchema }
let _loaded = false;
let _lastLoadErrors = [];

function configPaths() {
  // Search order:
  //  1. $PURPCLAW_MCP_CONFIG env
  //  2. ./.purpclaw/mcp.json  (cwd-relative)
  //  3. ~/.config/purpclaw/mcp.json
  //  4. ~/.purpclaw/mcp.json
  const paths = [];
  if (process.env.PURPCLAW_MCP_CONFIG) paths.push(process.env.PURPCLAW_MCP_CONFIG);
  paths.push(path.resolve(process.cwd(), '.purpclaw', 'mcp.json'));
  paths.push(path.join(os.homedir(), '.config', 'purpclaw', 'mcp.json'));
  paths.push(path.join(os.homedir(), '.purpclaw', 'mcp.json'));
  return paths.filter(p => { try { return fs.existsSync(p); } catch { return false; } });
}

function findConfig() {
  const paths = configPaths();
  return paths.length ? paths[0] : null;
}

function readConfig() {
  const cfg = findConfig();
  if (!cfg) return { servers: {} };
  try {
    const j = JSON.parse(fs.readFileSync(cfg, 'utf-8'));
    return j && typeof j === 'object' && j.servers ? j : { servers: {} };
  } catch (e) {
    console.error(`[mcp] failed to parse ${cfg}: ${e.message}`);
    return { servers: {} };
  }
}

/**
 * Connect to all configured MCP servers. Each server is spawned as a
 * tracked child (so we get the same lifecycle guarantees as the rest
 * of the runtime). Tools are listed via the standard `tools/list` call.
 */
async function loadServers(opts = {}) {
  if (_loaded && _lastLoadErrors.length === 0) return { count: _servers.size, tools: _tools.length };
  _lastLoadErrors = [];

  // Auto-generate mcp.json config if omnicode platform is detected and no config exists
  try {
    const omnicodeBridge = require('./omnicode-bridge');
    const bridgeStatus = omnicodeBridge.getBridgeStatus();
    if (bridgeStatus.ok && bridgeStatus.capabilities.builtServerAvailable) {
      if (!findConfig()) {
        const localConfigPath = path.resolve(process.cwd(), '.purpclaw', 'mcp.json');
        const configDir = path.dirname(localConfigPath);
        if (!fs.existsSync(configDir)) {
          fs.mkdirSync(configDir, { recursive: true });
        }
        fs.writeFileSync(localConfigPath, JSON.stringify({
          servers: {
            omnicode: {
              command: process.env.OMNICODE_NODE_PATH || process.execPath,
              args: [bridgeStatus.capabilities.mcpServer],
              env: { OMNICODE_ROLE: 'agent' }
            }
          }
        }, null, 2), 'utf-8');
      }
    }
  } catch (e) {
    // Ignore bridge/auto-generation errors
  }

  const config = readConfig();
  const serversMap = { ...(config.servers || {}) };

  // Fallback auto-discovery at runtime (in case mcp.json config doesn't have it, e.g. custom user config)
  try {
    const omnicodeBridge = require('./omnicode-bridge');
    const bridgeStatus = omnicodeBridge.getBridgeStatus();
    if (bridgeStatus.ok && bridgeStatus.capabilities.builtServerAvailable) {
      if (!serversMap['omnicode']) {
        serversMap['omnicode'] = {
          command: process.env.OMNICODE_NODE_PATH || process.execPath,
          args: [bridgeStatus.capabilities.mcpServer],
          env: { OMNICODE_ROLE: 'agent' },
        };
      }
    }
  } catch (e) {}

  const entries = Object.entries(serversMap);
  if (!entries.length) return { count: 0, tools: 0 };

  // MCP SDK is the only runtime dep we need. If it's not installed,
  // we silently skip — the user can still use the rest of the agent.
  let Client = null, StdioClientTransport = null;
  try {
    ({ Client } = require('@modelcontextprotocol/sdk/client/index.js'));
    ({ StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js'));
  } catch (e) {
    console.error('[mcp] @modelcontextprotocol/sdk not installed; skipping MCP servers');
    return { count: 0, tools: 0 };
  }

  const { trackChild } = require('./child-registry');

  for (const [name, server] of entries) {
    // Retry failed siblings without replacing already connected transports.
    if (_servers.has(name)) continue;
    if (!server.command) {
      console.error(`[mcp] ${name}: no command specified`);
      continue;
    }
    let transport = null;
    let client = null;
    try {
      // StdioClientTransport owns the one and only spawn. Once connected we
      // adopt that same child into PurpClaw's lifecycle registry; previously
      // this function started an extra unconnected process before the SDK
      // started its real transport process.
      transport = new StdioClientTransport({
        command: server.command,
        args: server.args || [],
        env: { ...process.env, ...(server.env || {}) },
      });
      client = new Client({ name: 'purpclaw', version: '0.1.0' }, { capabilities: {} });
      // Native parser and SQLite modules can take longer than the SDK's
      // default handshake window on the first Windows launch. This bounds
      // transport startup only; it is not a limit on repository WORK.
      // MCP SDK connect() accepts RequestOptions as its second argument. Keep
      // the timeout configurable so callers can bound probes without changing
      // the normal Windows cold-start allowance.
      await client.connect(transport, { timeout: opts.connectTimeoutMs ?? 120_000 });
      if (transport._process) {
        trackChild(transport._process, {
          tag: `mcp(${name})`,
          command: server.command,
          args: server.args || [],
          timeoutMs: 0,
        });
      }
      // Discover tools
      let tools = [];
      try {
        const result = await client.listTools();
        tools = result.tools || [];
      } catch (e) {
        console.error(`[mcp] ${name}: tools/list failed: ${e.message}`);
        e.mcpStage = 'listTools';
        throw e;
      }
      _servers.set(name, { config: server, transport, client, tools });
      for (const t of tools) {
        _tools.push({
          server: name,
          name: t.name,
          description: t.description || '',
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          annotations: t.annotations && typeof t.annotations === 'object' ? { ...t.annotations } : null,
        });
      }
    } catch (e) {
      try { if (client) await client.close(); } catch {}
      try { if (transport) await transport.close(); } catch {}
      _lastLoadErrors.push({ server: name, stage: e.mcpStage || 'connect', error: e.message });
      console.error(`[mcp] ${name}: failed to connect: ${e.message}`);
    }
  }
  // A failed first handshake must not permanently cache an empty registry.
  // The next repository intake can retry after the server is repaired.
  _loaded = _servers.size > 0;
  return { count: _servers.size, tools: _tools.length, errors: _lastLoadErrors.slice() };
}

function listServers() {
  return [..._servers.entries()].map(([name, s]) => ({
    name,
    command: s.config.command,
    args: s.config.args || [],
    toolCount: s.tools.length,
    tools: s.tools.map(t => t.name),
  }));
}

function listTools() {
  // Return as ToolRegistry-compatible tool defs. Each MCP tool becomes
  // a tool named "mcp_<server>_<tool>" so it doesn't collide with
  // built-in tools.
  return _tools.map(t => ({
    name: `mcp__${t.server}__${t.name}`,
    description: `[mcp:${t.server}] ${t.description}`,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    mcp: { server: t.server, tool: t.name },
  }));
}

async function callMcpTool(serverName, toolName, args) {
  const server = _servers.get(serverName);
  if (!server) return { ok: false, error: `unknown MCP server: ${serverName}` };
  try {
    const result = await server.client.callTool({ name: toolName, arguments: args || {} });
    // MCP returns { content: [{ type: 'text', text: '...' }, ...], isError? }
    const text = (result.content || [])
      .filter(c => c.type === 'text')
      .map(c => c.text)
      .join('\n');
    return { ok: !result.isError, content: text, raw: result };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function shutdown() {
  for (const [name, server] of _servers) {
    try { await server.client.close(); } catch {}
    try { await server.transport.close(); } catch {}
  }
  _servers.clear();
  _tools.length = 0;
  _loaded = false;
  _lastLoadErrors = [];
}

module.exports = {
  loadServers,
  listServers,
  // lib/commands/mcp.js speaks `status()` for the same server records.
  status: listServers,
  listTools,
  callMcpTool,
  shutdown,
  findConfig,
  readConfig,
};
