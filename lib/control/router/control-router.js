'use strict';

/**
 * lib/control/router/control-router.js
 * ══════════════════════════════════════════════════════
 * PurpClaw Control Surface Router
 *
 * Per PURPCLAW_INTEGRATION_MANIFEST.md §0 and §3:
 *   - MCP is NOT the default control surface
 *   - Priority is: native CLI → SDK/API → direct process → PurpClaw driver → MCP
 *   - This router is deterministic capability selection, NOT another LLM
 *
 * The router:
 *   1. Loads the control-surface registry (registry/control-surfaces.json)
 *   2. For a given application, walks the priority list
 *   3. Picks the first surface whose driver exists AND is healthy
 *   4. Executes via that driver with the canonical contract
 *   5. On failure, transparently falls back to the next surface per fallback-policy
 *
 * Drivers are loaded from `lib/control/drivers/<surface>/` and must implement
 * the PurpClawDriver contract — see lib/control/sdk/driver.js.
 *
 * MCP is the final fallback surface and lives at `lib/control/drivers/mcp/`.
 *
 * Per-operation scoring: capability-resolver.js
 * Per-failure fallback:    fallback-policy.js
 *
 * Usage:
 *   const router = require('./lib/control/router');
 *   const result = await router.execute('node', 'run_script', { script: 'foo.js' });
 */

const fs = require('fs');
const path = require('path');
const { CapabilityResolver } = require('./capability-resolver');
const { FallbackPolicy } = require('./fallback-policy');

const PURP_DIR = path.resolve(__dirname, '..', '..', '..');
const REGISTRY_FILE = path.join(PURP_DIR, 'registry', 'control-surfaces.json');
const DRIVERS_DIR = path.join(__dirname, '..', 'drivers');

class ControlSurfaceRouter {
  constructor(opts = {}) {
    this.registryPath = opts.registryPath || REGISTRY_FILE;
    this.driversDir = opts.driversDir || DRIVERS_DIR;
    this.drivers = new Map(); // surface_name -> driver instance (cached)
    this.registry = this._loadRegistry();
    this._lastHealth = new Map(); // surface_name -> { ok, ts }
    this.resolver = new CapabilityResolver();
    this.fallback = new FallbackPolicy();
    // Live-driver registry: drivers registered at runtime (for the bridge).
    // Each entry: { id, application, surface, priority, driver }
    this._liveDrivers = [];
  }

  /**
   * Register a driver for capability-first routing.
   * Used by the live-repo integration bridge to attach native + fallback drivers.
   */
  register(driver) {
    if (!driver || !driver.id) {
      throw new Error('register() requires a driver with .id');
    }
    // Replace if same id re-registered
    this._liveDrivers = this._liveDrivers.filter(d => d.id !== driver.id);
    this._liveDrivers.push({
      id: driver.id,
      application: driver.application,
      surface: driver.surface,
      priority: driver.priority || 0,
      driver,
    });
    return this;
  }

  /**
   * List drivers that claim the given capability AND are healthy.
   * Used by the bridge to pick the top candidate.
   *
   * @param {string} capability  e.g. "filesystem.read"
   * @returns {Promise<Array>}   sorted candidates (best first)
   */
  async candidates(capability, ctx = {}) {
    const out = [];
    for (const entry of this._liveDrivers) {
      const d = entry.driver;
      // The generic MCP transport only exposes namespaced mcp.<server>.<tool>
      // capabilities. Do not wake MCP servers while resolving native semantic
      // work; besides being wasteful, that turned a harmless process/window
      // query into a long-lived fallback process. A future semantic MCP
      // adapter must explicitly register those semantic capability IDs.
      if (entry.surface === 'MCP' && !String(capability).startsWith('mcp.')) continue;
      // Capability match: ask the driver
      let supports = false;
      try {
        const manifest = await d.capabilities(ctx);
        supports = (manifest.capabilities || []).some(c => c.id === capability && c.actions.includes('run'));
      } catch {
        supports = false;
      }
      if (!supports) continue;
      // Health check
      let healthy = true;
      try {
        const h = await d.health(ctx);
        healthy = h.status === 'HEALTHY' || h.status === 'DEGRADED';
      } catch {
        healthy = false;
      }
      if (!healthy) continue;
      out.push(d);
    }
    // Sort by priority desc, then native surfaces first
    const surfaceWeight = { NATIVE_CLI: 700, NATIVE_SDK: 600, NATIVE_API: 500, DIRECT_PROCESS: 400, DIRECT_FILESYSTEM: 350, PURPCLAW_DRIVER: 300, MCP: 10 };
    return out.sort((a, b) => {
      const sa = (surfaceWeight[a.surface] || 0) + (a.priority || 0);
      const sb = (surfaceWeight[b.surface] || 0) + (b.priority || 0);
      return sb - sa;
    });
  }

  /**
   * Execute one semantic capability through the live driver set.
   *
   * This is the canonical capability-first path. Callers may resolve intent,
   * but they do not select or invoke a driver themselves. The router owns the
   * complete boundary: permission rank, health-based selection, preflight,
   * recovery, fallback and behavioural verification.
   */
  async executeCapability(operation, ctx = {}, opts = {}) {
    if (!operation || !operation.capability) {
      return this._capabilityFailure(operation, 'INVALID_ARGUMENT', 'operation.capability is required');
    }

    const permission = this._authorizeCapability(operation, ctx);
    if (!permission.allowed) {
      return this._capabilityFailure(operation, 'PERMISSION_DENIED', permission.reason, {
        authorization: permission,
      });
    }

    const candidates = await this.candidates(operation.capability, ctx);
    if (!candidates.length) {
      return this._capabilityFailure(
        operation,
        'CAPABILITY_UNAVAILABLE',
        `no healthy driver claims ${operation.capability}`,
        { attempts: [] },
      );
    }

    const attempts = [];
    for (const driver of candidates) {
      const attempt = { driverId: driver.id, surface: driver.surface, preflight: null, recovery: null };
      attempts.push(attempt);

      let preflight;
      try {
        preflight = typeof driver.preflight === 'function'
          ? await driver.preflight(operation, ctx)
          : { canExecute: true, checkedAt: new Date().toISOString() };
      } catch (error) {
        preflight = { canExecute: false, problems: [error.message || String(error)] };
      }
      attempt.preflight = preflight;
      if (!preflight || preflight.canExecute === false) {
        attempt.failureKind = 'CAPABILITY_UNAVAILABLE';
        attempt.error = this._problemText(preflight && preflight.problems) || 'preflight refused operation';
        continue;
      }

      let result;
      try {
        result = await driver.execute(operation, ctx);
      } catch (error) {
        result = this._driverException(operation, driver, error);
      }
      attempt.status = result && result.status;
      attempt.failureKind = result && result.failureKind;
      attempt.error = result && result.error;

      if (result && (result.status === 'SUCCESS' || result.status === 'PARTIAL')) {
        const verification = await this._verifyCapability(driver, operation, result, ctx);
        attempt.verification = verification;
        if (!verification.passed) {
          // Verification fraud is never a reason to try a weaker transport.
          return this._capabilityFailure(operation, 'VERIFICATION_FAILURE', 'behavioural verification failed', {
            driver: { id: driver.id, surface: driver.surface }, verification, attempts,
          });
        }
        return {
          ...result,
          driverId: driver.id,
          surface: driver.surface,
          driver: { id: driver.id, surface: driver.surface },
          verification,
          authorization: permission,
          attempts,
          fallbackCount: Math.max(0, attempts.length - 1),
        };
      }

      const failureKind = (result && result.failureKind) || 'UNKNOWN';
      const action = this.fallback.actionBeforeFallback(failureKind);
      if (action === 'recover' && typeof driver.recover === 'function') {
        try {
          const recovery = await driver.recover(result, ctx);
          attempt.recovery = recovery;
          if (recovery && recovery.recovered) {
            let retried;
            try { retried = await driver.execute(operation, ctx); }
            catch (error) { retried = this._driverException(operation, driver, error); }
            attempt.retryStatus = retried && retried.status;
            if (retried && (retried.status === 'SUCCESS' || retried.status === 'PARTIAL')) {
              const verification = await this._verifyCapability(driver, operation, retried, ctx);
              attempt.verification = verification;
              if (!verification.passed) {
                return this._capabilityFailure(operation, 'VERIFICATION_FAILURE', 'behavioural verification failed after recovery', {
                  driver: { id: driver.id, surface: driver.surface }, verification, attempts,
                });
              }
              return {
                ...retried,
                driverId: driver.id,
                surface: driver.surface,
                driver: { id: driver.id, surface: driver.surface },
                verification,
                authorization: permission,
                attempts,
                fallbackCount: Math.max(0, attempts.length - 1),
              };
            }
            result = retried;
          }
        } catch (error) {
          attempt.recovery = { recovered: false, error: error.message || String(error) };
        }
      }

      if (!this.fallback.shouldFallback((result && result.failureKind) || failureKind)) {
        return this._capabilityFailure(operation, (result && result.failureKind) || failureKind, (result && result.error) || 'driver failed', {
          driver: { id: driver.id, surface: driver.surface }, attempts,
        });
      }
      if (opts.onFallback && attempts.length < candidates.length) {
        opts.onFallback({ from: driver.id, to: candidates[attempts.length].id, failureKind });
      }
    }

    const last = attempts[attempts.length - 1] || {};
    return this._capabilityFailure(operation, last.failureKind || 'CAPABILITY_UNAVAILABLE', last.error || `all drivers failed for ${operation.capability}`, { attempts });
  }

  _authorizeCapability(operation, ctx) {
    if (ctx.permissionGranted === true) {
      return { allowed: true, source: 'canonical-gate', access: ctx.access || null };
    }
    const ranks = { 'read-only': 0, review: 1, 'agent-actions': 2, 'full-system': 3 };
    const required = operation.requiredPermission || 'review';
    const access = ctx.access || (ctx.envelope && ctx.envelope.access) || 'review';
    if (!(required in ranks) || !(access in ranks)) {
      return { allowed: false, source: 'router', access, required, reason: `unknown permission rung: ${required} / ${access}` };
    }
    if (ranks[access] < ranks[required]) {
      return { allowed: false, source: 'router', access, required, reason: `${operation.capability} requires ${required}; current access is ${access}` };
    }
    if (operation.confirmRequired && ctx.operatorConfirmed !== true) {
      return { allowed: false, source: 'router', access, required, reason: `${operation.capability} requires explicit operator confirmation` };
    }
    return { allowed: true, source: 'router', access, required };
  }

  async _verifyCapability(driver, operation, result, ctx) {
    try {
      if (typeof driver.verify !== 'function') {
        return { passed: false, failedChecks: ['driver has no verify() contract'], verifiedAt: new Date().toISOString() };
      }
      const verification = await driver.verify(operation, result, ctx);
      return verification && typeof verification.passed === 'boolean'
        ? verification
        : { passed: false, failedChecks: ['driver returned an invalid verification envelope'], verifiedAt: new Date().toISOString() };
    } catch (error) {
      return { passed: false, failedChecks: [error.message || String(error)], verifiedAt: new Date().toISOString() };
    }
  }

  _driverException(operation, driver, error) {
    return {
      operationId: operation && operation.id,
      driverId: driver && driver.id,
      surface: driver && driver.surface,
      status: 'FAILURE',
      failureKind: error && error.kind || error && error.failureKind || 'UNKNOWN',
      error: error && error.message || String(error),
    };
  }

  _capabilityFailure(operation, failureKind, error, extra = {}) {
    return {
      operationId: operation && operation.id || null,
      status: 'FAILURE',
      failureKind,
      error,
      verification: failureKind === 'VERIFICATION_FAILURE' ? extra.verification : null,
      ...extra,
    };
  }

  _problemText(problems) {
    if (!Array.isArray(problems)) return problems ? String(problems) : '';
    return problems.map(p => p && (p.detail || p.message || p.code) || String(p)).filter(Boolean).join('; ');
  }

  _loadRegistry() {
    try {
      const raw = fs.readFileSync(this.registryPath, 'utf8');
      return JSON.parse(raw);
    } catch (e) {
      throw new Error(`Failed to load control-surfaces registry at ${this.registryPath}: ${e.message}`);
    }
  }

  /**
   * Select the highest-priority healthy surface for an application.
   * @param {string} app  Application name (e.g. 'node', 'python', 'unreal')
   * @returns {string}    The chosen surface name
   */
  select(app) {
    const config = this.registry[app];
    if (!config) {
      throw new Error(`No control-surface config for application: ${app}`);
    }
    if (!Array.isArray(config.priority) || config.priority.length === 0) {
      throw new Error(`Empty priority list for application: ${app}`);
    }

    return this.resolver.selectHealthy({
      priority: config.priority,
      healthCheck: (surface) => this._isHealthy(surface),
    });
  }

  /**
   * Execute an operation via the best available surface, with automatic fallback.
   * Per manifest §4 retry sequence: try recovery → next native surface → MCP.
   *
   * @param {string} app          Application name
   * @param {string} operation    Operation name (driver-specific)
   * @param {object} args         Operation arguments
   * @param {object} [opts]       { maxAttempts, timeoutMs, onFallback }
   * @returns {Promise<object>}   Canonical response (see manifest §2)
   */
  async execute(app, operation, args, opts = {}) {
    const config = this.registry[app];
    if (!config) {
      throw new Error(`No control-surface config for application: ${app}`);
    }

    const surfaces = config.priority;
    const lastError = { value: null };

    for (let i = 0; i < surfaces.length; i++) {
      const surface = surfaces[i];
      if (!this._isHealthy(surface)) {
        continue;
      }

      let driver;
      try {
        driver = this._getDriver(surface);
      } catch (e) {
        // Driver not implemented yet — skip to next surface
        lastError.value = e;
        continue;
      }

      try {
        const result = await driver.execute(operation, args, opts);
        const st = String(result.status || '').toLowerCase();
        if (st === 'success' || st === 'partial') {
          return { ...result, surface_used: surface, fallback_count: i };
        }
        // Driver returned failure — decide whether to fallback
        const failureKind = result.failureKind || 'UNKNOWN';
        if (!this.fallback.shouldFallback(failureKind)) {
          // Don't fall back on things like INVALID_ARGUMENT
          return { ...result, surface_used: surface, fallback_count: i };
        }
        lastError.value = result;
      } catch (e) {
        lastError.value = e;
        const failureKind = e.failureKind || 'UNKNOWN';
        if (!this.fallback.shouldFallback(failureKind)) {
          throw e;
        }
        // Continue to next surface per manifest §4
        if (opts.onFallback && i < surfaces.length - 1) {
          opts.onFallback({ from: surface, to: surfaces[i + 1], error: e });
        }
      }
    }

    throw new Error(
      `All control surfaces failed for ${app}.${operation}: ${lastError.value?.message || 'no driver available'}`
    );
  }

  /**
   * Health check for a specific surface.
   * Caches result for 5 seconds to avoid spamming.
   */
  health(surface) {
    this._lastHealth.delete(surface); // force re-check
    return this._isHealthy(surface);
  }

  _isHealthy(surface) {
    const cached = this._lastHealth.get(surface);
    if (cached && Date.now() - cached.ts < 5000) {
      return cached.ok;
    }

    let ok = false;
    if (surface === 'mcp') {
      // MCP is "always available" but unreliable — that's why it's last
      ok = this._checkMcpAvailable();
    } else {
      // Native surfaces: check if a driver module is loadable
      try {
        const driver = this._getDriver(surface);
        if (driver && typeof driver.health === 'function') {
          const h = driver.health();
          ok = h && (h.ok !== false);
        } else {
          ok = driver !== null;
        }
      } catch {
        ok = false;
      }
    }

    this._lastHealth.set(surface, { ok, ts: Date.now() });
    return ok;
  }

  _checkMcpAvailable() {
    // Stub: real implementation checks MCP server health
    // For now, MCP is "available" if the driver module exists
    try {
      this._loadDriver('mcp');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get a cached driver instance, loading it on first access.
   */
  _getDriver(surface) {
    if (!this.drivers.has(surface)) {
      const driver = this._loadDriver(surface);
      if (driver) {
        this.drivers.set(surface, typeof driver === 'function' ? new driver() : driver);
      }
    }
    return this.drivers.get(surface) || null;
  }

  _loadDriver(surface) {
    // Try to load lib/control/drivers/<surface>/index.js or <surface>.js
    const candidates = [
      path.join(this.driversDir, surface, 'index.js'),
      path.join(this.driversDir, `${surface}.js`),
    ];
    for (const driverPath of candidates) {
      if (fs.existsSync(driverPath)) {
        try {
          return require(driverPath);
        } catch (e) {
          throw new Error(`Driver ${surface} exists at ${driverPath} but failed to load: ${e.message}`);
        }
      }
    }
    throw new Error(`No driver module found for surface: ${surface} (looked in ${this.driversDir})`);
  }

  /**
   * Reload the registry (e.g. after editing control-surfaces.json).
   */
  reload() {
    this.registry = this._loadRegistry();
    this.drivers.clear();
    this._lastHealth.clear();
  }
}

module.exports = ControlSurfaceRouter;
