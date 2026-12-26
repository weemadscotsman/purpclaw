'use strict';
/**
 * packages/memory/adapters.js
 *
 * Shared base adapter + all seven layer adapters.
 * Single file avoids cross-require issues.
 * Phase 1: flat file-system storage per layer.
 * Phase 2: wire real sources (timeline, sessions, cognitive-spine).
 */

const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..', '..'); // → E:/PURPCLAW_WORKSPACE/purpclaw

// ── Base adapter ──────────────────────────────────────────────────────────────
class BaseAdapter {
  constructor(name) {
    this.name = name;
    this._dir = path.join(ROOT, 'var', 'memory', name);
    this._ensureDir();
  }

  _ensureDir() {
    try { fs.mkdirSync(this._dir, { recursive: true }); } catch {}
  }

  _fp(id) { return path.join(this._dir, `${id}.json`); }

  append(envelope) {
    fs.writeFileSync(this._fp(envelope.memoryId), JSON.stringify(envelope, null, 2), 'utf8');
    return envelope.memoryId;
  }

  get(memoryId) {
    try { return JSON.parse(fs.readFileSync(this._fp(memoryId), 'utf8')); }
    catch { return null; }
  }

  update(envelope) {
    fs.writeFileSync(this._fp(envelope.memoryId), JSON.stringify(envelope, null, 2), 'utf8');
  }

  search({ scope, filters, rank, query } = {}) {
    const results = [];
    let files;
    try { files = fs.readdirSync(this._dir); } catch { return results; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const item = JSON.parse(fs.readFileSync(path.join(this._dir, f), 'utf8'));
        if (!this._matchScope(item, scope)) continue;
        if (!this._matchFilters(item, filters)) continue;
        item._score = this._score(item, rank);
        results.push(item);
      } catch {}
    }
    return results.sort((a, b) => (b._score || 0) - (a._score || 0));
  }

  _matchScope(item, scope) {
    if (!scope) return true;
    if (scope.organisation) {
      const s = item.scope?.organisation ?? null;
      if (s !== scope.organisation && s !== null) return false;
    }
    if (scope.project) {
      const s = item.scope?.project ?? null;
      if (s !== scope.project && s !== null) return false;
    }
    if (scope.agent) {
      const s = item.scope?.agent ?? null;
      if (s !== scope.agent && s !== null) return false;
    }
    return true;
  }

  _matchFilters(item, filters = {}) {
    if (filters.minConfidence !== undefined && (item.truth?.confidence ?? 0) < filters.minConfidence) return false;
    if (filters.status && item.truth?.status !== filters.status) return false;
    if (filters.retention && item.policy?.retention !== filters.retention) return false;
    if (filters.tags?.length && !filters.tags.some(t => (item.content?.tags || []).includes(t))) return false;
    return true;
  }

  _score(item, rank = {}) {
    const w = {
      relevance: rank.relevance ?? 1.0,
      recency: rank.recency ?? 0.5,
      evidenceQuality: rank.evidenceQuality ?? 0.7,
      authority: rank.authority ?? 0.8,
    };
    let s = w.relevance * 0.4;
    if (item.time?.createdAt) {
      const age = (Date.now() - new Date(item.time.createdAt).getTime()) / 86400000;
      s += w.recency * Math.max(0, 1 - age / 30);
    }
    if (item.truth?.status === 'verified') s += w.evidenceQuality * 0.3;
    if (item.truth?.sourceType === 'proof' || item.truth?.sourceType === 'immutable_ledger') s += w.authority * 0.3;
    return s;
  }

  health() {
    try {
      const files = fs.readdirSync(this._dir).filter(f => f.endsWith('.json'));
      return { ok: true, name: this.name, dir: this._dir, items: files.length };
    } catch (err) {
      return { ok: false, name: this.name, dir: this._dir, error: err.message };
    }
  }
}

// ── Layer adapters ────────────────────────────────────────────────────────────
class EpisodicAdapter extends BaseAdapter {
  constructor() { super('episodic'); }
  search(opts) {
    let results = super.search(opts);
    // Filter by sessionId via lineage if specified
    if (opts.sessionId) {
      results = results.filter(item => item.lineage?.sessionId === opts.sessionId);
    }
    if (opts.taskId) {
      results = results.filter(item => item.lineage?.taskId === opts.taskId);
    }
    return results;
  }
}

class SemanticAdapter extends BaseAdapter {
  constructor() { super('semantic'); }
  search(opts = {}) {
    let results = super.search(opts);
    if (opts.query) {
      const q = opts.query.toLowerCase();
      results = results.filter(item =>
        (item.content?.summary || '').toLowerCase().includes(q) ||
        (item.content?.entities || []).some(e => e.toLowerCase().includes(q)) ||
        (item.content?.tags || []).some(t => t.toLowerCase().includes(q))
      );
    }
    return results;
  }
}

class ProceduralAdapter extends BaseAdapter {
  constructor() { super('procedural'); }
  search(opts = {}) {
    let results = super.search(opts);
    if (opts.query) {
      const q = opts.query.toLowerCase();
      results = results.filter(item =>
        (item.content?.summary || '').toLowerCase().includes(q) ||
        (item.content?.tags || []).some(t => t.toLowerCase().includes(q))
      );
    }
    return results;
  }
}

class SymbolicAdapter extends BaseAdapter {
  constructor() { super('symbolic'); }
  search(opts = {}) {
    let results = super.search(opts);
    if (opts.kinds?.length) {
      results = results.filter(item => opts.kinds.includes(item.kind));
    }
    return results;
  }
}

class TemporalAdapter extends BaseAdapter {
  constructor() { super('temporal'); }
  search(opts = {}) {
    const results = super.search(opts);
    // Sort newest first
    return results.sort((a, b) => new Date(b.time?.createdAt) - new Date(a.time?.createdAt));
  }
}

class CounterfactualAdapter extends BaseAdapter {
  constructor() { super('counterfactual'); }
  search(opts = {}) {
    let results = super.search(opts);
    if (opts.kinds?.length) {
      results = results.filter(item => opts.kinds.includes(item.kind));
    }
    return results;
  }
}

class AffectiveAdapter extends BaseAdapter {
  constructor() { super('affective'); }
  search(opts = {}) {
    let results = super.search(opts);
    // Never return inferred affective state — only explicit signals
    return results.filter(item =>
      item.truth?.sourceType === 'user_input' ||
      item.truth?.sourceType === 'manual' ||
      item.truth?.status === 'verified'
    );
  }
}

module.exports = {
  episodic:       new EpisodicAdapter(),
  semantic:       new SemanticAdapter(),
  procedural:     new ProceduralAdapter(),
  symbolic:       new SymbolicAdapter(),
  temporal:       new TemporalAdapter(),
  counterfactual: new CounterfactualAdapter(),
  affective:      new AffectiveAdapter(),
};
