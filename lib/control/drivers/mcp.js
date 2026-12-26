'use strict';

/**
 * lib/control/drivers/mcp.js
 * ══════════════════════════════════════════════════════
 * MCP fallback driver — wraps lib/mcp.js as a PurpClawDriver.
 *
 * Per PURPCLAW_INTEGRATION_MANIFEST.md §0:
 *   MCP is the LAST FALLBACK transport.
 *   It is selected only when no healthier native surface exists.
 *
 * Per the live-repo audit:
 *   "Current lib/mcp.js remains useful. Change its architectural status
 *    from: agent → tool registry → MCP tool toward: Forge typed operation
 *    → deterministic control router → native driver when possible →
 *    MCP driver only when native capability is unavailable/unhealthy."
 *
 * This driver implements the same PurpClawDriver contract as native
 * drivers but routes everything through MCP's JSON-RPC over stdio.
 */

const { BaseDriver } = require('../sdk/driver');

class McpFallbackDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'mcp_fallback',
      application: 'mcp',
      surface: 'MCP',
      version: '0.1.0',
      ...opts,
    });
    this._mcp = null;
    this._tools = []; // populated by identify() / capabilities()
    this._loadAttempted = false;
  }

  _ensureLoaded() {
    if (this._loadAttempted) return;
    this._loadAttempted = true;
    try {
      this._mcp = require('../../mcp');
    } catch (e) {
      this._mcp = null;
    }
  }

  async identify(ctx) {
    this._ensureLoaded();
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
    };
  }

  async capabilities(ctx) {
    this._ensureLoaded();
    if (!this._mcp) {
      return {
        application: this.application,
        driverId: this.id,
        capabilities: [],
      };
    }
    try {
      if (!this._mcp._loaded) {
        await this._mcp.loadServers();
      }
      this._tools = this._mcp.listTools() || [];
    } catch {
      this._tools = [];
    }
    return {
      application: this.application,
      driverId: this.id,
      capabilities: this._tools.map(t => ({
        id: `mcp.${t.server}.${t.name}`,
        actions: ['run'],
        mutating: false,
      })),
    };
  }

  async health(ctx) {
    this._ensureLoaded();
    const start = Date.now();
    const problems = [];
    if (!this._mcp) {
      problems.push({ code: 'MCP_MODULE_UNAVAILABLE', message: 'lib/mcp.js failed to load', severity: 'error' });
    } else {
      try {
        if (!this._mcp._loaded) await this._mcp.loadServers();
        const toolCount = (this._mcp.listTools() || []).length;
        if (toolCount === 0) {
          problems.push({ code: 'NO_MCP_TOOLS', message: 'No MCP tools registered (check mcp.json config)', severity: 'warn' });
        }
      } catch (e) {
        problems.push({ code: 'MCP_LOAD_FAILED', message: e.message, severity: 'error' });
      }
    }
    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'UNAVAILABLE' : (problems.length ? 'DEGRADED' : 'HEALTHY'),
      applicationFound: this._mcp !== null,
      version: this.version,
      capabilityCount: this._tools.length,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    // MCP is always "available" — its job is to be the fallback.
    return { canExecute: true, checkedAt: new Date().toISOString() };
  }

  async execute(operation, ctx) {
    const opId = operation.id || `mcp-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    this._ensureLoaded();
    if (!this._mcp) {
      return this.fail(opId, new Error('MCP module unavailable'), { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
    }
    // Parse operation.capability like "mcp.<server>.<tool>"
    const parts = operation.capability.split('.');
    if (parts.length < 3 || parts[0] !== 'mcp') {
      return this.fail(opId, new Error(`MCP driver cannot handle capability: ${operation.capability}`), { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
    }
    const [, server, ...rest] = parts;
    const toolName = rest.join('.');
    try {
      const r = await this._mcp.callTool(server, toolName, operation.args || {});
      return this.ok(opId, {
        data: r,
        stateChanged: false,
        durationMs: Date.now() - t0,
        startedAt, finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      return this.fail(opId, e, { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
    }
  }

  async verify(operation, result, ctx) {
    return { passed: result.status === 'SUCCESS', verifiedAt: new Date().toISOString() };
  }

  async recover(failure, ctx) {
    return { recovered: false, attemptedAt: new Date().toISOString() };
  }

  async snapshot(ctx) {
    return { id: `snap-mcp-${Date.now()}`, driverId: this.id, createdAt: new Date().toISOString(), restorable: false };
  }

  async restore(snap, ctx) {
    return { restored: false, restoredAt: new Date().toISOString() };
  }

  async shutdown(ctx, policy) {
    return { shutdown: true, shutdownAt: new Date().toISOString() };
  }
}

module.exports = new McpFallbackDriver();
module.exports.McpFallbackDriver = McpFallbackDriver;
