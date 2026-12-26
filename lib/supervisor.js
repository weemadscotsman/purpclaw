'use strict';

/**
 * Compatibility supervisor over the canonical Core / Native / Worker
 * lifecycle. The former implementation imported process metadata from the
 * semantic capability registry and spawned one daemon per capability. That
 * mixed two unrelated registries and recreated the multi-daemon topology the
 * runtime contract removes.
 */
const EventEmitter = require('events');
const { RuntimeLifecycle } = require('./runtime-lifecycle');

class PurpclawSupervisor extends EventEmitter {
  constructor(options = {}) {
    super();
    this.lifecycle = options.lifecycle || new RuntimeLifecycle(options);
    this.isReady = false;
    this.startTime = Date.now();
    this.jobsCompleted = 0;
    this.jobsFailed = 0;
    this.leasesByTarget = new Map();
    for (const event of ['lease.acquired', 'lease.released', 'worker.stopped']) {
      this.lifecycle.on(event, payload => this.emit(event, payload));
    }
  }

  async boot() {
    this.isReady = true;
    this.emit('ready');
    return this.status();
  }

  async startCapability(target, jobContext = null) {
    try {
      const lease = await this.lifecycle.acquire(target, {
        reason: jobContext ? `job:${jobContext}` : 'supervisor-compatibility',
      });
      const current = this.leasesByTarget.get(target) || [];
      current.push(lease);
      this.leasesByTarget.set(target, current);
      this.emit('cap:started', target);
      return true;
    } catch (error) {
      this.jobsFailed++;
      this.emit('cap:failed', { target, error: error.message });
      return false;
    }
  }

  stopCapability(target) {
    const leases = this.leasesByTarget.get(target) || [];
    for (const lease of leases) lease.release();
    this.leasesByTarget.delete(target);
    this.lifecycle.reapIdle();
    this.emit('cap:stopped', target);
  }

  touch(target) {
    const role = this.lifecycle.classifyTarget(target);
    if (role) this.lifecycle.state[role].lastUsed = Date.now();
  }

  touchAll(targets) {
    for (const target of targets) this.touch(target);
  }

  async submitJob(job = {}) {
    const required = job.capabilities || [];
    if (!required.length) return { success: false, error: 'No capabilities required for job' };
    const started = [];
    for (const target of required) if (await this.startCapability(target, job.id || 'unknown')) started.push(target);
    const success = started.length === required.length;
    if (success) this.jobsCompleted++;
    else this.jobsFailed++;
    return {
      success,
      capabilities: started,
      supervisor: this.status(),
    };
  }

  housekeep() {
    return this.lifecycle.reapIdle();
  }

  startHousekeeping() {
    // RuntimeLifecycle schedules teardown from lease release. No second
    // permanent interval is needed merely to discover that nothing is active.
  }

  broadcast(message) {
    this.emit('broadcast', message);
  }

  status() {
    const runtime = this.lifecycle.status();
    return {
      isReady: this.isReady,
      uptime: Date.now() - this.startTime,
      jobsCompleted: this.jobsCompleted,
      jobsFailed: this.jobsFailed,
      running: Object.entries(runtime.roles).filter(([, state]) => state.status === 'running').map(([role]) => role),
      pending: [],
      roles: runtime.roles,
      leases: runtime.leases,
      persistentProcesses: runtime.persistentProcesses,
    };
  }

  fullStatus() {
    return { ...this.status(), parity: this.lifecycle.parityReport() };
  }

  async shutdown() {
    await this.lifecycle.shutdown();
    this.isReady = false;
    this.emit('shutdown');
  }
}

if (require.main === module) {
  const supervisor = new PurpclawSupervisor();
  process.on('message', async message => {
    if (!message) return;
    if (message.type === 'job') process.send?.({ type: 'job:result', result: await supervisor.submitJob(message.job) });
    if (message.type === 'status') process.send?.({ type: 'status', data: supervisor.status() });
    if (message.type === 'shutdown') await supervisor.shutdown();
    if (message.type === 'start') process.send?.({ type: 'cap:started', cap: message.capability, ok: await supervisor.startCapability(message.capability) });
  });
  supervisor.boot().catch(error => {
    process.stderr.write(`[supervisor] ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { PurpclawSupervisor };
