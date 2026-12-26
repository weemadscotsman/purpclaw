// runtime-lease.js — shared runtime-operation lease for parallel CLI agents.
// LAW: any lifecycle mutation (START/STOP/RESTART/DELETE/RELOAD/KILL_PID/REPLACE_PROCESS)
// on a service must hold the lease for `runtime:<service>`. Reads are always concurrent.
// Locks are file-based under var/runtime-leases/ with TTL expiry so a crashed owner
// cannot deadlock the machine. Every mutation writes a full audit chain to
// var/runtime-lease-events.jsonl.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEASE_DIR = path.join(__dirname, '..', 'var', 'runtime-leases');
const EVENTS_FILE = path.join(__dirname, '..', 'var', 'runtime-lease-events.jsonl');
const MUTATIONS = new Set(['START', 'STOP', 'RESTART', 'DELETE', 'RELOAD', 'KILL_PID', 'REPLACE_PROCESS']);
const DEFAULT_TTL_MS = 120000; // lease expires 2 min after last heartbeat

function ensureDir() { fs.mkdirSync(LEASE_DIR, { recursive: true }); }

function lockPath(service) {
  return path.join(LEASE_DIR, `${service.replace(/[^a-z0-9_-]/gi, '_')}.lock`);
}

function agentId() {
  return process.env.PURP_AGENT_ID || `agent-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
}

function readLock(service) {
  try {
    return JSON.parse(fs.readFileSync(lockPath(service), 'utf8'));
  } catch {
    return null;
  }
}

function isExpired(lock) {
  return !lock || Date.now() - lock.heartbeatAt > (lock.ttlMs || DEFAULT_TTL_MS);
}

function appendEvent(ev) {
  try {
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(Object.assign({ observed_at: new Date().toISOString() }, ev)) + '\n');
  } catch { /* never crash the caller over the audit log */ }
}

/**
 * Acquire the mutation lease for a service.
 * Returns { ok:true, operation_id, release(), heartbeat() } or { ok:false, blockedBy }.
 */
function acquire(service, operation, opts = {}) {
  if (!MUTATIONS.has(operation)) throw new Error(`Not a mutation op: ${operation}`);
  ensureDir();
  const me = opts.agentId || agentId();
  const ttlMs = opts.ttlMs || DEFAULT_TTL_MS;
  const existing = readLock(service);
  if (existing && !isExpired(existing) && existing.agentId !== me) {
    appendEvent({ kind: 'LEASE_BLOCKED', service, agentId: me, operation,
      lockedBy: existing.agentId, lockedOp: existing.operation, since: existing.acquiredAt });
    return { ok: false, blockedBy: existing };
  }
  const operation_id = `op-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const lock = {
    service, agentId: me, operation, operation_id,
    acquiredAt: new Date().toISOString(),
    heartbeatAt: Date.now(), ttlMs,
    pid: process.pid,
  };
  // Atomic-ish claim: exclusive create fails if another agent won the race.
  let claimed = false;
  try {
    const fd = fs.openSync(lockPath(service), 'wx');
    fs.writeSync(fd, JSON.stringify(lock));
    fs.closeSync(fd);
    claimed = true;
  } catch {
    // lost the race — re-check holder
    const winner = readLock(service);
    if (winner && !isExpired(winner) && winner.agentId !== me) {
      appendEvent({ kind: 'LEASE_BLOCKED', service, agentId: me, operation,
        lockedBy: winner.agentId, lockedOp: winner.operation, since: winner.acquiredAt });
      return { ok: false, blockedBy: winner };
    }
    // stale/expired — overwrite
    fs.writeFileSync(lockPath(service), JSON.stringify(lock));
    claimed = true;
  }
  if (!claimed) return { ok: false, blockedBy: readLock(service) };
  appendEvent({ kind: 'LEASE_ACQUIRED', service, agentId: me, operation, operation_id });
  const hb = setInterval(() => {
    try {
      const cur = readLock(service);
      if (cur && cur.operation_id === operation_id) { cur.heartbeatAt = Date.now(); fs.writeFileSync(lockPath(service), JSON.stringify(cur)); }
    } catch { /* ignore */ }
  }, Math.floor(ttlMs / 4));
  hb.unref();
  return {
    ok: true, operation_id,
    heartbeat: () => {
      try {
        const cur = readLock(service);
        if (cur && cur.operation_id === operation_id) { cur.heartbeatAt = Date.now(); fs.writeFileSync(lockPath(service), JSON.stringify(cur)); return true; }
      } catch { /* ignore */ }
      return false;
    },
    release: () => {
      clearInterval(hb);
      try {
        const cur = readLock(service);
        if (!cur || cur.operation_id === operation_id) fs.rmSync(lockPath(service), { force: true });
        appendEvent({ kind: 'LEASE_RELEASED', service, agentId: me, operation, operation_id });
      } catch { /* ignore */ }
    },
  };
}

/** Read/probe helper — records an observation with PID + start-time stamps. Never blocks. */
function observe(service, detail = {}) {
  const obs = {
    service,
    agentId: agentId(),
    observed_at: new Date().toISOString(),
    pid: detail.pid ?? null,
    process_start_time: detail.process_start_time ?? null,
    generation: detail.generation ?? null,
    ...detail,
  };
  appendEvent({ kind: 'OBSERVE', ...obs });
  return obs;
}

/** Current lock state for a service (or all services if omitted). */
function status(service) {
  if (service) return readLock(service);
  try {
    return fs.readdirSync(LEASE_DIR).filter(f => f.endsWith('.lock'))
      .map(f => readLock(f.replace(/\.lock$/, '')));
  } catch { return []; }
}

module.exports = { acquire, observe, status, MUTATIONS, DEFAULT_TTL_MS, EVENTS_FILE, LEASE_DIR };
