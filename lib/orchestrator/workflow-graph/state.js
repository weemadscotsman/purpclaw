'use strict';
/**
 * WorkflowStateStore — atomic checkpoint store (H1: schemaVersion + rev + journal).
 */
const fs = require('fs');
const path = require('path');

class WorkflowStateStore {
  constructor(dir) {
    this.dir = dir || path.join(process.cwd(), '.purpclaw', 'orchestrator', 'workflows');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _file(runId) { return path.join(this.dir, runId + '.json'); }
  _journal(runId) { return path.join(this.dir, runId + '.journal.jsonl'); }

  _atomicWrite(file, data) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, file);
  }

  create(workflowId, originLease) {
    const runId = 'wfrun_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const rec = {
      schemaVersion: 2,
      rev: 0,
      runId,
      workflowId,
      originLeaseId: originLease && (originLease.id || originLease.createdAt) || null,
      leaseSource: originLease && originLease.source || null,
      leaseAction: originLease && originLease.action || null,
      status: 'RUNNING',
      nodes: {},
      context: {},
      humanInput: {},
      active: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.save(rec);
    return rec;
  }

  load(runId) {
    try { return JSON.parse(fs.readFileSync(this._file(runId), 'utf8')); }
    catch { return null; }
  }

  save(rec) {
    // H1 optimistic concurrency
    const prev = this.load(rec.runId);
    if (prev && prev.rev !== rec.rev) {
      const err = new Error(`state conflict for ${rec.runId}: rev ${rec.rev} vs ${prev.rev}`);
      err.code = 'ORCH_STATE_CONFLICT';
      throw err;
    }
    if (!prev && rec.rev !== 0) {
      const err = new Error(`state conflict for ${rec.runId}: record vanished`);
      err.code = 'ORCH_STATE_CONFLICT';
      throw err;
    }
    rec.rev = (rec.rev || 0) + 1;
    rec.updatedAt = new Date().toISOString();
    this._atomicWrite(this._file(rec.runId), JSON.stringify(rec, null, 2));
    return rec;
  }

  list() {
    return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'))
      .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')); } catch { return null; } })
      .filter(Boolean);
  }

  /** H1 append-only journal. One line per event. */
  journal(runId, event) {
    try {
      fs.appendFileSync(this._journal(runId), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'utf8');
    } catch {}
  }
}

module.exports = { WorkflowStateStore };
