'use strict';
/**
 * packages/task-store — Shared task state for all PURPCLAW surfaces
 * ==================================================================
 * All surfaces share the same task state via the state service (7783).
 * No surface owns private task state.
 */

const EventEmitter = require('events');
const http = require('http');

const DEFAULT_HOST = process.env.PURPCLAW_STATE_HOST || '127.0.0.1';
const DEFAULT_PORT = parseInt(process.env.PURPCLAW_STATE_PORT || '7783', 10);

function getStateUrl() {
  const host = process.env.PURPCLAW_STATE_HOST || DEFAULT_HOST;
  const port = parseInt(process.env.PURPCLAW_STATE_PORT || String(DEFAULT_PORT), 10);
  return { host, port };
}

/**
 * Get a value from the state store.
 */
async function stateGet(key) {
  const { host, port } = getStateUrl();
  return new Promise((resolve) => {
    const req = http.get({ hostname: host, port, path: `/state/${key}` }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * Set a value in the state store.
 */
async function stateSet(key, value) {
  const { host, port } = getStateUrl();
  return new Promise((resolve) => {
    const body = JSON.stringify(value);
    const req = http.request({ hostname: host, port, path: `/state/${key}`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

/**
 * Get all state keys.
 */
async function stateKeys() {
  const { host, port } = getStateUrl();
  return new Promise((resolve) => {
    const req = http.get({ hostname: host, port, path: '/state/' }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * TaskStore class — manages task state with local cache and event sync.
 * All surfaces use this to read/write task state.
 */
class TaskStore extends EventEmitter {
  constructor() {
    super();
    this._cache = new Map();
    this._pollingInterval = null;
  }

  /**
   * Load a task from the state store.
   * @param {string} taskId
   * @returns {Promise<Object|null>}
   */
  async load(taskId) {
    const key = `task:${taskId}`;
    const cached = this._cache.get(key);
    if (cached) return cached;
    const data = await stateGet(key);
    if (data) this._cache.set(key, data);
    return data;
  }

  /**
   * Save a task to the state store.
   * @param {string} taskId
   * @param {Object} taskState
   */
  async save(taskId, taskState) {
    const key = `task:${taskId}`;
    this._cache.set(key, taskState);
    await stateSet(key, taskState);
    this.emit('taskUpdated', { taskId, taskState });
  }

  /**
   * List all known task IDs.
   */
  async listTaskIds() {
    const keys = await stateKeys();
    if (!keys || !keys.keys) return [];
    return keys.keys.filter(k => k.startsWith('task:')).map(k => k.slice(5));
  }

  /**
   * Start polling for task updates (for surfaces that don't have SSE).
   */
  startPolling(intervalMs = 2000) {
    if (this._pollingInterval) return;
    this._pollingInterval = setInterval(async () => {
      const taskIds = await this.listTaskIds();
      for (const taskId of taskIds) {
        const data = await stateGet(`task:${taskId}`);
        if (data) {
          const cached = this._cache.get(`task:${taskId}`);
          if (!cached || JSON.stringify(cached) !== JSON.stringify(data)) {
            this._cache.set(`task:${taskId}`, data);
            this.emit('taskUpdated', { taskId, taskState: data });
          }
        }
      }
    }, intervalMs);
  }

  /**
   * Stop polling.
   */
  stopPolling() {
    if (this._pollingInterval) {
      clearInterval(this._pollingInterval);
      this._pollingInterval = null;
    }
  }
}

module.exports = {
  stateGet,
  stateSet,
  stateKeys,
  TaskStore,
};
