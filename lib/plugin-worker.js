'use strict';
/**
 * lib/plugin-worker.js — Child-process entry for isolated plugin execution.
 *
 * Each isolated plugin runs in its own owned Node process with a separate heap,
 * a sanitized environment, and Node permission-model filesystem boundaries.
 *
 * Communication: Node child-process IPC.
 *
 * Message protocol (main → worker):
 *   { id, method: 'invoke', params: { name, args } }
 *   { id, method: 'call',   params: { name, args, context } }
 *
 * Message protocol (worker → main):
 *   { id, ok, result }   or   { id, error }
 */

const path = require('path');

const transport = {
  onMessage(handler) { process.on('message', handler); },
  send(message) { if (process.send) process.send(message); },
};

let _plugin = null;
let _tools = null;
let _toolDefinitions = null;
let _grants = new Set();
let _dataRoot = '';

transport.onMessage(async (msg) => {
  const { id, method, params } = msg;
  try {
    if (method === 'init') {
      // Load plugin in this isolate
      const { root, manifest, grants = [], dataRoot = '' } = params;
      try {
        _grants = new Set(grants);
        _dataRoot = dataRoot;
        installModuleGate(_grants);
        // Load plugin main
        const mod = require(path.join(root, manifest.main || 'index.js'));
        _plugin = typeof mod.register === 'function' ? mod : { register: () => {} };
        _tools = {};
        _toolDefinitions = {};
        if (typeof _plugin.register === 'function') {
          // Create a tool registry for this plugin
          const ctx = makeContext();
          _plugin.register(ctx);
        }
        transport.send({
          id,
          ok: true,
          result: { loaded: true, pid: process.pid, tools: Object.values(_toolDefinitions) },
        });
      } catch (err) {
        transport.send({ id, ok: false, error: err.message });
      }
      return;
    }

    if (method === 'invoke') {
      const { name, args } = params;
      if (!_tools || !_tools[name]) {
        transport.send({ id, ok: false, error: `plugin tool not found: ${name}` });
        return;
      }
      try {
        const result = await _tools[name](args);
        transport.send({ id, ok: true, result });
      } catch (err) {
        transport.send({ id, ok: false, error: err.message });
      }
      return;
    }

    if (method === 'call') {
      const { name, args } = params;
      // Built-in methods
      if (name === 'ping') {
        transport.send({ id, ok: true, result: 'pong' });
        return;
      }
      if (name === 'listTools') {
        transport.send({ id, ok: true, result: Object.keys(_tools || {}) });
        return;
      }
      transport.send({ id, ok: false, error: `unknown method: ${name}` });
      return;
    }

    transport.send({ id, ok: false, error: `unknown method: ${method}` });
  } catch (err) {
    transport.send({ id, ok: false, error: err.message });
  }
});

function installModuleGate(grants) {
  const Module = require('module');
  const originalLoad = Module._load;
  const originalBuiltin = process.getBuiltinModule && process.getBuiltinModule.bind(process);
  const networkModules = new Set(['net', 'node:net', 'http', 'node:http', 'https', 'node:https', 'http2', 'node:http2', 'tls', 'node:tls', 'dns', 'node:dns', 'dgram', 'node:dgram']);
  const processModules = new Set(['child_process', 'node:child_process', 'cluster', 'node:cluster', 'worker_threads', 'node:worker_threads']);
  const allowed = request => {
    if (networkModules.has(request) && !grants.has('network')) return false;
    if (processModules.has(request) && !grants.has('process.spawn')) return false;
    return true;
  };
  Module._load = function guardedLoad(request, parent, isMain) {
    if (!allowed(request)) throw new Error(`PLUGIN_PERMISSION_DENIED: module ${request}`);
    return originalLoad.call(this, request, parent, isMain);
  };
  if (originalBuiltin) {
    process.getBuiltinModule = function guardedBuiltin(request) {
      if (!allowed(request)) throw new Error(`PLUGIN_PERMISSION_DENIED: module ${request}`);
      return originalBuiltin(request);
    };
  }
  if (!grants.has('network')) {
    global.fetch = async () => { throw new Error('PLUGIN_PERMISSION_DENIED: network'); };
  }
}

function makeContext() {
  return {
    registerTool(tool) {
      if (!tool) return;
      const name = tool.name;
      if (!name) return;
      // Wrap in Promise resolution for async safety
      _tools[name] = typeof tool.execute === 'function'
        ? (args) => Promise.resolve(tool.execute(args))
        : () => Promise.resolve({ ok: true, content: 'no-op tool' });
      _toolDefinitions[name] = {
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema : { type: 'object', properties: {} },
      };
    },
    registerHook() { /* hooks handled in main process */ },
    registerCommand() { /* commands handled in main process */ },
    registerCliCommand() { /* cli commands handled in main process */ },
    registerProvider() { /* providers handled in main process */ },
    dispatchTool() { return Promise.resolve({ ok: false, error: 'dispatch not available in worker' }); },
    dataPath(...parts) {
      const candidate = path.resolve(_dataRoot, ...parts);
      const root = path.resolve(_dataRoot);
      if (candidate !== root && !candidate.startsWith(root + path.sep)) {
        throw new Error('PLUGIN_PERMISSION_DENIED: data path escapes plugin root');
      }
      return candidate;
    },
  };
}

transport.send({ type: 'ready', pid: process.pid });
