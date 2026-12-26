'use strict';
/**
 * lib/plugin-isolator.js — Child-process plugin isolation for PURPCLAW.
 *
 * Codex parity: Codex runs plugins in separate processes.
 * This gives each plugin its own owned Node process. A worker thread shares
 * the parent cwd and cannot prevent reads of repository secrets under Node's
 * permission model, so it is not a security boundary.
 *
 * Usage in plugin-manager.js context:
 *   importPlugin: (manifest, root) => isolator.spawn(name, root, manifest)
 *   invokePluginTool: (name, args) => isolator.invoke(name, args)
 *   destroyPlugin: (name) => isolator.terminate(name)
 *
 * Plugin manifest:
 *   { "name": "my-plugin", "main": "index.js", "isolate": true }
 *
 * If "isolate" is false or absent, plugin runs in the main process.
 */

const { fork } = require('child_process');
const path = require('path');
const fs = require('fs');

const WORKER_ENTRY = path.resolve(__dirname, 'plugin-worker.js');

class PluginIsolator {
  constructor() {
    this._workers = new Map();  // name → { worker(child process), ready, pending }
    this._nextId = 1;
  }

  /**
   * Spawn an owned child process for a plugin.
   * @param {string} name
   * @param {string} root  — plugin root directory
   * @param {object} manifest
   * @returns {Promise<{ok, error?}>}
   */
  spawn(name, root, manifest, grants = []) {
    if (this._workers.has(name)) {
      return Promise.resolve({ ok: true }); // already running
    }
    return new Promise((resolve) => {
      let settled = false;
      const settle = result => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      try {
        const granted = new Set(Array.isArray(grants) ? grants : []);
        const dataRoot = path.join(root, '.purpclaw-data');
        if (granted.has('filesystem.write')) fs.mkdirSync(dataRoot, { recursive: true });
        const execArgv = [
          '--unhandled-rejections=strict',
          '--max-old-space-size=128',
          '--permission',
          `--allow-fs-read=${root}`,
        ];
        if (granted.has('filesystem.write')) execArgv.push(`--allow-fs-write=${dataRoot}`);
        if (granted.has('process.spawn')) execArgv.push('--allow-child-process');
        const childEnv = {};
        if (granted.has('environment.read') && granted.has('secrets.read')) {
          for (const item of manifest.requiresEnv || []) {
            const key = typeof item === 'string' ? item : item && item.name;
            if (key && process.env[key] != null) childEnv[key] = process.env[key];
          }
        }
        const worker = fork(WORKER_ENTRY, [], {
          cwd: root,
          env: childEnv,
          execArgv,
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          windowsHide: true,
        });

        const id = this._nextId++;
        const state = { worker, ready: false, pending: new Map() };
        this._workers.set(name, state);

        worker.on('message', (msg) => {
          if (msg.type === 'ready') {
            // Init the plugin
            const initId = this._nextId++;
            state.pending.set(initId, result => {
              state.ready = result.ok === true;
              settle(result);
            });
            worker.send({ id: initId, method: 'init', params: { root, manifest, grants: [...granted], dataRoot } });
          }

          // Deliver responses to pending calls
          if (msg.id !== undefined && state.pending.has(msg.id)) {
            const cb = state.pending.get(msg.id);
            state.pending.delete(msg.id);
            if (msg.error) {
              cb({ ok: false, error: msg.error });
            } else {
              cb({ ok: true, result: msg.result });
            }
          }
        });

        worker.on('error', (err) => {
          this._workers.delete(name);
          settle({ ok: false, error: err.message });
        });

        worker.on('exit', (code) => {
          this._workers.delete(name);
          for (const callback of state.pending.values()) {
            callback({ ok: false, error: `plugin process exited with code ${code}` });
          }
          state.pending.clear();
          settle({ ok: false, error: `plugin process exited before initialization (code ${code})` });
        });

      } catch (err) {
        settle({ ok: false, error: err.message });
      }
    });
  }

  /**
   * Invoke a tool in an isolated plugin.
   * @param {string} pluginName
   * @param {string} toolName
   * @param {object} args
   * @returns {Promise<{ok, result?, error?}>}
   */
  invoke(pluginName, toolName, args) {
    const state = this._workers.get(pluginName);
    if (!state || !state.ready) {
      return Promise.resolve({ ok: false, error: `plugin not running: ${pluginName}` });
    }
    return new Promise((resolve) => {
      const id = this._nextId++;
      state.pending.set(id, resolve);
      state.worker.send({
        id,
        method: 'invoke',
        params: { name: toolName, args },
      });
      // Timeout after 30s
      const timer = setTimeout(() => {
        if (state.pending.has(id)) {
          state.pending.delete(id);
          resolve({ ok: false, error: `tool timeout: ${toolName}` });
        }
      }, 30000);
      // Store timer for cleanup
      const originalCb = resolve;
      state.pending.set(id, (r) => {
        clearTimeout(timer);
        originalCb(r);
      });
    });
  }

  /**
   * Call a built-in method on a plugin worker (ping, listTools, etc.)
   */
  call(pluginName, method, args = {}) {
    const state = this._workers.get(pluginName);
    if (!state || !state.ready) {
      return Promise.resolve({ ok: false, error: `plugin not running: ${pluginName}` });
    }
    return new Promise((resolve) => {
      const id = this._nextId++;
      state.pending.set(id, resolve);
      state.worker.send({ id, method: 'call', params: { name: method, args } });
    });
  }

  /**
   * Terminate a plugin worker.
   */
  terminate(name) {
    const state = this._workers.get(name);
    if (!state) return;
    try { state.worker.kill(); } catch {}
    this._workers.delete(name);
  }

  /**
   * Terminate all plugin workers.
   */
  terminateAll() {
    for (const name of this._workers.keys()) {
      this.terminate(name);
    }
  }

  /**
   * List running isolated plugins.
   */
  list() {
    return [...this._workers.entries()].map(([name, state]) => ({
      name,
      ready: state.ready,
      pending: state.pending.size,
    }));
  }

  isRunning(name) {
    const s = this._workers.get(name);
    return s && s.ready;
  }
}

// Singleton
const isolator = new PluginIsolator();

module.exports = { PluginIsolator, isolator };
