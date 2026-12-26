'use strict';
/**
 * GoalCheckpointStore — atomic persistence (H1: schemaVersion + rev).
 */
const fs = require('fs');
const path = require('path');

class GoalCheckpointStore {
  constructor(dir) {
    this.dir = dir || path.join(process.cwd(), '.purpclaw', 'orchestrator', 'goals');
    fs.mkdirSync(this.dir, { recursive: true });
  }
  _file(goalId) { return path.join(this.dir, goalId + '.json'); }

  create(goalText, constraints, budgetLimits, originLease) {
    const goalId = 'goal_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const rec = {
      schemaVersion: 2,
      rev: 0,
      goalId,
      goal: String(goalText).slice(0, 4000),
      constraints: constraints || [],
      budgetLimits: budgetLimits || null,
      status: 'PLANNING',
      plan: null,
      evidence: [],
      verdict: null,
      error: null,
      originLeaseId: originLease && (originLease.executionId || originLease.id || originLease.createdAt) || null,
      leaseSource: originLease && originLease.source || null,
      leaseAction: originLease && originLease.action || null,
      replans: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.save(rec);
    return rec;
  }

  load(goalId) {
    try { return JSON.parse(fs.readFileSync(this._file(goalId), 'utf8')); }
    catch { return null; }
  }

  appendJournal(goalId, entry) {
    try {
      const jdir = path.join(path.dirname(this.dir), 'journals');
      fs.mkdirSync(jdir, { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
      fs.appendFileSync(path.join(jdir, goalId + '.journal.jsonl'), line);
    } catch (_) { /* journal never breaks execution */ }
  }
  journalTail(goalId, n = 50) {
    try {
      const jf = path.join(path.dirname(this.dir), 'journals', goalId + '.journal.jsonl');
      return fs.readFileSync(jf, 'utf8').trim().split('\n').slice(-n)
        .map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } });
    } catch { return []; }
  }
  save(rec) {
    const prev = this.load(rec.goalId);
    if (prev && prev.rev !== rec.rev) {
      const err = new Error(`state conflict for ${rec.goalId}`);
      err.code = 'ORCH_STATE_CONFLICT';
      throw err;
    }
    rec.rev = (rec.rev || 0) + 1;
    rec.updatedAt = new Date().toISOString();
    const tmp = this._file(rec.goalId) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(tmp, this._file(rec.goalId));
    return rec;
  }

  list() {
    try {
      return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'))
        .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }
}

module.exports = { GoalCheckpointStore };
