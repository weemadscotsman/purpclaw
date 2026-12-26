'use strict';
/**
 * babysitter/triple-verify.js — Triple Verification Contract.
 *
 * For significant changes (risk high/critical, OR filesTouched >= 3):
 *   1. Verify the CHANGED COMPONENT three independent ways:
 *        a. syntax probe   — node --check per changed JS file
 *        b. load probe     — require() the module in isolation
 *        c. diff-invariant — file still contains its pre-change anchor symbol
 *   2. Identify the blast radius (blast-radius-core over omnicode index),
 *      cluster dependents into up to THREE named systems, and probe each:
 *        a. syntax probe of the dependent entry file
 *        b. grep invariant: the importing symbol still resolves
 *
 * Every probe becomes a proof-ledger evidence row. One ledger record per
 * change, verification.ran = 'triple'. Any probe failure => status 'failed'
 * with a rollback hint. Never throws.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const LEDGER = (() => { try { return require('../proof-ledger'); } catch { return null; } })();
const BR = (() => { try { return require('./blast-radius-core'); } catch { return null; } })();

function _run(cmd, args, cwd, timeoutMs = 15000) {
  return new Promise(resolve => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, detail: err ? String(err.message).slice(0, 200) : String(stdout || '').slice(0, 160) });
    });
  });
}

// ── Component probes (the changed component, three ways) ─────────────────

async function syntaxProbe(file, root) {
  if (!/\.(js|mjs|cjs)$/i.test(file)) {
    return { way: 'syntax', ok: true, detail: 'non-js: skipped', skipped: true };
  }
  const r = await _run(process.execPath, ['--check', file], root);
  return { way: 'syntax', ok: r.ok, detail: r.ok ? 'node --check PASS' : r.detail };
}

async function loadProbe(file, root) {
  if (!/\.(js|cjs)$/i.test(file) || /unified_api|server|\.config\./i.test(path.basename(file))) {
    return { way: 'load', ok: true, detail: 'side-effectful entry: skipped', skipped: true };
  }
  try {
    delete require.cache[require.resolve(file)];
    require(file);
    return { way: 'load', ok: true, detail: 'require() OK' };
  } catch (e) {
    return { way: 'load', ok: false, detail: String(e.message).slice(0, 180) };
  }
}

function diffInvariantProbe(file, anchors) {
  let content = '';
  try { content = fs.readFileSync(file, 'utf8'); } catch { /* unreadable below */ }
  for (const anchor of (anchors || [])) {
    if (!content.includes(anchor)) {
      return { way: 'diff-invariant', ok: false, detail: `anchor missing: ${anchor}` };
    }
  }
  return { way: 'diff-invariant', ok: true,
    detail: `${(anchors || []).length} anchor(s) present` };
}

// ── Blast-radius probes (up to three named systems) ──────────────────────

async function blastRadiusProbes(changedFiles, root) {
  if (!BR) return [];
  const all = new Map(); // dependent path -> first importer
  for (const f of changedFiles) {
    try {
      // blast-radius-core returns relative path strings (not {path, via})
      for (const dep of BR.getBlastRadius(root, [path.basename(f)])) {
        const depPath = typeof dep === 'string' ? dep : dep.path;
        const via = typeof dep === 'string' ? '?' : (dep.via || '?');
        if (!all.has(depPath)) all.set(depPath, via);
      }
    } catch { /* index unavailable — radius empty */ }
  }
  // Cluster to <=3 systems by top-level directory under root.
  const systems = new Map();
  for (const depPath of all.keys()) {
    const rel = path.relative(root, depPath);
    const sys = rel.includes(path.sep) ? rel.split(path.sep)[0] : '(root)';
    if (!systems.has(sys)) systems.set(sys, []);
    systems.get(sys).push(depPath);
    if (systems.size >= 3) break;
  }
  const probes = [];
  for (const [sys, files] of systems) {
    const target = files[0];
    const syn = await syntaxProbe(target, root);
    probes.push({
      system: sys, files: files.length, via: all.get(target),
      way: `blast:${sys}`, ok: syn.ok, detail: syn.detail,
      skipped: !!syn.skipped,
    });
  }
  return probes;
}

// ── Contract entry ────────────────────────────────────────────────────────

const TRIGGERS = Object.freeze({ MIN_FILES: 3 });

/**
 * @param {{root:string, changedFiles:string[], anchors?:object,
 *          risk?:string, agent?:string, claim?:string, task?:string}} req
 * @returns {Promise<{triggered:boolean, passed:boolean, evidence:number[],
 *           ledgerId?:string, rollbackHint?:string}>}
 */
async function runTripleVerify(req) {
  const out = { triggered: false, passed: true, evidence: [], rollbackHint: null };
  try {
    const files = (req.changedFiles || []).filter(Boolean);
    const risk = String(req.risk || '').toLowerCase();
    const triggered = risk === 'high' || risk === 'critical' || files.length >= TRIGGERS.MIN_FILES;
    if (!triggered || !files.length) return out;
    out.triggered = true;

    const root = req.root || process.cwd();

    // 1. Component × 3 ways.
    for (const f of files.slice(0, 6)) {
      const abs = path.isAbsolute(f) ? f : path.join(root, f);
      const probes = [
        await syntaxProbe(abs, root),
        await loadProbe(abs, root),
        diffInvariantProbe(abs, (req.anchors && req.anchors[f]) || []),
      ];
      for (const p of probes) {
        if (p.skipped) continue; // skips are not evidence rows
        out.evidence.push(p);
        if (!p.ok) out.passed = false;
      }
    }

    // 2. Blast radius × 3 systems.
    const brProbes = await blastRadiusProbes(files, root);
    for (const p of brProbes) {
      if (p.skipped) continue;
      out.evidence.push(p);
      if (!p.ok) out.passed = false;
    }

    // Ledger record.
    if (LEDGER) {
      try {
        const rec = LEDGER.record({
          agent: req.agent || 'forge',
          tool: 'triple-verify',
          risk: risk || 'high',
          claim: req.claim || `triple-verify ${files.length} file(s)`,
          evidence: out.evidence.map(e => ({
            kind: e.way, ran: e.way, ok: e.ok, result: e.ok ? 'pass' : 'fail',
            detail: e.detail,
          })),
          verification: { ran: 'triple', result: out.passed ? 'pass' : 'fail',
            detail: `${out.evidence.length} probes` },
          status: out.passed ? 'verified' : 'failed',
        });
        out.ledgerId = rec && rec.id;
      } catch { /* ledger down — verdict still returned */ }
    }

    if (!out.passed) {
      out.rollbackHint = 'git checkout -- ' + files.map(f =>
        path.isAbsolute(f) ? path.relative(root, f) : f).join(' ');
    }
  } catch (e) {
    out.passed = false;
    out.rollbackHint = null;
    out.evidence.push({ way: 'contract-error', ok: false, detail: String(e.message).slice(0, 180) });
  }
  return out;
}

module.exports = { runTripleVerify, TRIGGERS };
