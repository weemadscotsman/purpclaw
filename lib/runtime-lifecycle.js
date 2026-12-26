'use strict';

/**
 * Canonical three-role runtime lifecycle.
 *
 * Core is the one persistent PurpClaw process. Native capabilities are loaded
 * in-process when routed. Worker is the only child-process role and exists only
 * while a lease needs it (plus a short idle drain window).
 */
const EventEmitter = require('events');
const path = require('path');
const crypto = require('crypto');
const INSTANCE = require('./instance-state');
const CAPABILITIES = require('./capability-registry');
const SERVICES = require('../service_registry');

const ROLES = Object.freeze(['Core', 'Native', 'Worker']);

function defaultWorkerLauncher() {
  const { trackedSpawn } = require('./child-registry');
  return trackedSpawn(process.execPath, [path.join(INSTANCE.ROOT, 'worker_service.js')], {
    cwd: INSTANCE.ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PURPCLAW_RUNTIME_ROLE: 'Worker' },
  });
}

class RuntimeLifecycle extends EventEmitter {
  constructor(options = {}) {
    super();
    this.workerLauncher = options.workerLauncher || defaultWorkerLauncher;
    this.workerIdleMs = options.workerIdleMs ?? Number(process.env.PURPCLAW_WORKER_IDLE_MS || 30_000);
    this.nativeIdleMs = options.nativeIdleMs ?? Number(process.env.PURPCLAW_NATIVE_IDLE_MS || 5_000);
    this.clock = options.clock || (() => Date.now());
    this.leases = new Map();
    this.workerProcess = null;
    this.workerTimer = null;
    this.nativeTimer = null;
    this.state = {
      Core: { status: 'running', pid: process.pid, startedAt: new Date().toISOString(), lastUsed: this.clock() },
      Native: { status: 'standby', pid: process.pid, startedAt: null, lastUsed: 0 },
      Worker: { status: 'standby', pid: null, startedAt: null, lastUsed: 0 },
    };
    this._persist();
  }

  classifyTarget(target) {
    if (ROLES.includes(target)) return target;
    if (CAPABILITIES.get(target)) return 'Native';
    const service = SERVICES.getService(target);
    if (service) return service.group === 'core' ? 'Core' : 'Worker';
    return null;
  }

  async acquire(target, context = {}) {
    const role = this.classifyTarget(target);
    if (!role) throw new Error(`unknown runtime target: ${target}`);
    if (role === 'Native') this._wakeNative();
    if (role === 'Worker') await this._wakeWorker();
    this.state[role].lastUsed = this.clock();
    const lease = {
      leaseId: `lease_${crypto.randomUUID()}`,
      role,
      target,
      reason: context.reason || null,
      missionId: context.missionId || null,
      acquiredAt: new Date().toISOString(),
    };
    this.leases.set(lease.leaseId, lease);
    this._persist();
    this.emit('lease.acquired', lease);
    return { ...lease, release: () => this.release(lease.leaseId) };
  }

  release(leaseId) {
    const lease = this.leases.get(leaseId);
    if (!lease) return false;
    this.leases.delete(leaseId);
    this.state[lease.role].lastUsed = this.clock();
    this.emit('lease.released', { ...lease, releasedAt: new Date().toISOString() });
    this._scheduleIdle(lease.role);
    this._persist();
    return true;
  }

  _wakeNative() {
    if (this.nativeTimer) clearTimeout(this.nativeTimer);
    this.state.Native.status = 'running';
    this.state.Native.startedAt ||= new Date().toISOString();
  }

  async _wakeWorker() {
    if (this.workerTimer) clearTimeout(this.workerTimer);
    if (this.workerProcess && this.workerProcess.exitCode == null) return;
    const child = await this.workerLauncher();
    this.workerProcess = child;
    this.state.Worker = {
      status: 'running',
      pid: child && child.pid || null,
      startedAt: new Date().toISOString(),
      lastUsed: this.clock(),
    };
    if (child && typeof child.once === 'function') {
      child.once('exit', () => {
        if (this.workerProcess !== child) return;
        this.workerProcess = null;
        this.state.Worker.status = 'standby';
        this.state.Worker.pid = null;
        this._persist();
      });
    }
  }

  _scheduleIdle(role) {
    if (this._roleLeaseCount(role) > 0) return;
    const ms = role === 'Worker' ? this.workerIdleMs : role === 'Native' ? this.nativeIdleMs : -1;
    if (ms < 0) return;
    const key = role === 'Worker' ? 'workerTimer' : 'nativeTimer';
    if (this[key]) clearTimeout(this[key]);
    this[key] = setTimeout(() => this.reapIdle(), ms);
    if (this[key].unref) this[key].unref();
  }

  reapIdle(now = this.clock()) {
    if (this._roleLeaseCount('Native') === 0 && this.state.Native.status === 'running'
        && now - this.state.Native.lastUsed >= this.nativeIdleMs) {
      this.state.Native.status = 'standby';
      this.state.Native.startedAt = null;
    }
    if (this._roleLeaseCount('Worker') === 0 && this.state.Worker.status === 'running'
        && now - this.state.Worker.lastUsed >= this.workerIdleMs) {
      const child = this.workerProcess;
      this.workerProcess = null;
      if (child && typeof child.kill === 'function') {
        try { child.kill('SIGTERM'); } catch {}
      }
      this.state.Worker.status = 'standby';
      this.state.Worker.pid = null;
      this.state.Worker.startedAt = null;
      this.emit('worker.stopped', { reason: 'idle' });
    }
    this._persist();
    return this.status();
  }

  _roleLeaseCount(role) {
    let count = 0;
    for (const lease of this.leases.values()) if (lease.role === role) count++;
    return count;
  }

  status() {
    return {
      schema: 'purpclaw.runtime-lifecycle.v1',
      persistentProcesses: 1,
      roles: Object.fromEntries(ROLES.map(role => [role, {
        ...this.state[role],
        leases: this._roleLeaseCount(role),
      }])),
      leases: [...this.leases.values()].map(lease => ({ ...lease })),
    };
  }

  parityReport() {
    const capabilities = CAPABILITIES.list().map(capability => ({
      target: capability.capability_id,
      owner: 'Native',
      eligibleDrivers: capability.eligible_drivers || [],
      parity: (capability.eligible_drivers || []).length ? 'mapped' : 'unavailable-explicit',
    }));
    const legacyServices = SERVICES.SERVICES.map(service => ({
      target: service.key,
      oldProcess: service.pm2,
      owner: service.group === 'core' ? 'Core' : 'Worker',
      parity: 'mapping-only',
      shutdownAuthorized: false,
    }));
    return {
      schema: 'purpclaw.runtime-parity.v1',
      oldDefinedProcessCount: legacyServices.length,
      canonicalPersistentProcessCount: 1,
      capabilityCount: capabilities.length,
      unavailableCapabilities: capabilities.filter(item => item.parity === 'unavailable-explicit').map(item => item.target),
      capabilities,
      legacyServices,
      note: 'A role mapping is not parity certification. Legacy process removal remains forbidden until its row is proof-backed.',
    };
  }

  async shutdown() {
    for (const leaseId of [...this.leases.keys()]) this.release(leaseId);
    this.state.Native.lastUsed = 0;
    this.state.Worker.lastUsed = 0;
    this.reapIdle(Number.MAX_SAFE_INTEGER);
    this._persist();
  }

  _persist() {
    try {
      INSTANCE.writeJson('runtimeLeases', {
        schema: 'purpclaw.runtime-leases.v1',
        updatedAt: new Date().toISOString(),
        roles: this.state,
        leases: [...this.leases.values()],
      });
    } catch {}
  }
}

let singleton = null;
function getRuntimeLifecycle() {
  if (!singleton) singleton = new RuntimeLifecycle();
  return singleton;
}

module.exports = { RuntimeLifecycle, ROLES, getRuntimeLifecycle };
