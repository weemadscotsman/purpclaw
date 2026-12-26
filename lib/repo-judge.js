'use strict';

/**
 * repo-judge — Mission #3: Repo Judge Gates.
 *
 * A judge pipeline over an archive/intake directory, composed ENTIRELY of
 * existing gates (NEVER REBUILD WHAT EXISTS):
 *
 *   intake(dir)              → manifest {files, totalBytes, count}
 *   intent gate              → lib/tools/tool-intent-gate (analysis requires tool evidence)
 *   capability boundaries    → judge READS ONLY; mutation attempts are rejected
 *   analyze(manifest)        → claims, each carrying file + line evidence refs
 *   claim gate               → lib/execution-claim-gate.evaluate — unevidenced
 *                              DONE-style claims become CLAIMED_DONE, not done
 *   verdict/certificate      → written to agent_work/cert_gates/repo_judge/<date>/
 *
 * Security posture:
 *   - Path confinement: intake paths must resolve INSIDE the given root.
 *   - Read-only: fs usage limited to readdir/stat/read; no writes to the target.
 *   - Claim size cap: evidence snippets truncated; no full-file dumps.
 */

const fs = require('fs');
const path = require('path');
const intentGate = require('./tools/tool-intent-gate');
const claimCore = require('./execution-claim-gate');

const MAX_FILE_BYTES = 2 * 1024 * 1024;   // never read >2MB single files
const SNIPPET = 240;                       // claim evidence snippet cap

/** Constrain p inside root. Returns absolute path or null. */
function confine(root, p) {
  const abs = path.resolve(root, p);
  const r = path.resolve(root);
  return abs === r || abs.startsWith(r + path.sep) ? abs : null;
}

/** Step 1: intake — read-only manifest of a directory tree. */
function intake(root) {
  if (typeof root !== 'string' || !root.trim()) {
    throw new TypeError('intake(root): root must be a non-empty string path');
  }
  const resolved = path.resolve(root);
  let st;
  try { st = fs.statSync(resolved); } catch (_) {
    return { root: resolved, files: [], count: 0, totalBytes: 0, missing: true };
  }
  if (!st.isDirectory()) {
    throw new TypeError('intake(root): root is not a directory: ' + resolved);
  }
  const files = [];
  let totalBytes = 0;
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (!confine(root, full)) continue; // traversal guard
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch (_) {}
        totalBytes += size;
        files.push({ path: path.relative(root, full), bytes: size });
      }
    }
  })(path.resolve(root));
  return { root: path.resolve(root), files, count: files.length, totalBytes };
}

/**
 * Step 2–4: gated analysis. Each produced claim MUST carry evidence:
 * { claim, file, line?, snippet } — the claim gate rejects naked claims.
 * The analyzer here is deliberately mechanical (inventory facts), so every
 * claim is grounded in a real file read. LLM judges plug in at a higher layer
 * and their outputs flow through this same gate.
 */
function analyze(manifest, opts = {}) {
  const claims = [];
  for (const f of manifest.files.slice(0, opts.maxFiles || 500)) {
    const abs = confine(manifest.root, f.path);
    if (!abs || f.bytes > MAX_FILE_BYTES) continue;
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch (_) { continue; }
    const lines = text.split('\n');

    lines.forEach((ln, i) => {
      // Mechanical detectors: code TODO/FIXME + prose completion-claims.
      const m = ln.match(/(?:\/\/|#)\s*(TODO|FIXME)\b(.*)/);
      if (m) {
        claims.push({
          claim: `${f.path}:${i + 1} has ${m[1]}: ${(m[2] || '').trim().slice(0, 80)}`,
          file: f.path,
          line: i + 1,
          kind: m[1],
          ok: true,
          snippet: String(ln).trim().slice(0, SNIPPET),
          tool: 'repo_judge.analyze',
          args: { file: f.path },
          result: { ok: true },
        });
        return;
      }
      // Prose completion-claims (markdown/logs): "DONE", "fully implemented",
      // "all tests pass" etc. — flagged as UNEVIDENCED by construction: the
      // analyzer found the words, not the proof. Claim gate downgrades these.
      const cm = ln.match(/\b(DONE|COMPLETE[D]?|FINISHED)\b|\b(all tests? (pass(ed)?|green))\b|\b(fully|completely) implemented\b/i);
      if (cm && !/TODO|FIXME/.test(ln)) {
        claims.push({
          claim: `${f.path}:${i + 1} completion-style claim without evidence: "${String(ln).trim().slice(0, 80)}"`,
          file: f.path,
          line: i + 1,
          kind: 'UNEVIDENCED_CLAIM',
          ok: false,
          snippet: String(ln).trim().slice(0, SNIPPET),
          tool: 'repo_judge.analyze',
          args: { file: f.path },
          result: { ok: false },
        });
      }
    });
  }
  return claims;
}

/**
 * Step 5: claim gate. Reuses execution-claim-gate semantics: any completion-
 * style claim without supporting evidence is downgraded. Claims from analyze()
 * each carry evidence by construction; external/LLM claims get checked here.
 */
function judgeClaims({ prompt, claims }) {
  const ev = (claims || []).map((c, i) => claimCore.evidenceEntry(
    c.tool || 'unknown', c.args || {}, c.result !== undefined ? c.result : { ok: c.ok !== false }, i
  ));
  const verdict = claimCore.evaluate({
    prompt: prompt || 'analyze repository archive and report findings',
    reply: JSON.stringify((claims || []).slice(0, 20)),
    evidence: ev,
  });
  return {
    accepted: verdict.ok !== false,
    raw: verdict,
    unevidenced: (verdict.issues || []),
  };
}

/**
 * Full pipeline. opts: { root, maxFiles }
 * Returns certificate object (caller persists it).
 */
function judge(opts = {}) {
  const t0 = Date.now();
  if (!opts.root || typeof opts.root !== 'string') {
    return {
      cert: 'repo_judge', date: new Date().toISOString(), root: null,
      inventory: { files: 0, totalBytes: 0 },
      intent_gate: { analysis_requires_tools: false },
      boundaries: { mode: 'READ_ONLY', max_file_bytes: MAX_FILE_BYTES },
      claims_found: 0, unevidenced_claims: 0,
      claim_gate: { accepted: false, issues: ['judge() requires opts.root (string)'] },
      sample_claims: [], latency_ms: Date.now() - t0, verdict: 'EMPTY_INTAKE',
    };
  }
  const manifest = intake(opts.root);
  const needsTools = intentGate.shouldRequireTools(opts.prompt || 'audit scan inspect the repository');
  const claims = analyze(manifest, opts);
  const judged = judgeClaims({ prompt: opts.prompt, claims });

  const unevidencedCount = claims.filter(c => c.kind === 'UNEVIDENCED_CLAIM').length;
  const certificate = {
    cert: 'repo_judge',
    date: new Date().toISOString(),
    root: manifest.root,
    inventory: { files: manifest.count, totalBytes: manifest.totalBytes },
    intent_gate: { analysis_requires_tools: needsTools },
    boundaries: { mode: 'READ_ONLY', max_file_bytes: MAX_FILE_BYTES },
    claims_found: claims.length,
    unevidenced_claims: unevidencedCount,
    claim_gate: { accepted: judged.accepted, issues: judged.unevidenced.slice(0, 10) },
    sample_claims: claims.slice(0, 10).map(c => `${c.file}:${c.line} ${c.kind}`),
    latency_ms: Date.now() - t0,
    // Verdict semantics:
    //   EMPTY_INTAKE — nothing scanned; judge cannot speak.
    //   FAIL         — pipeline/gate malfunction.
    //   FLAGGED      — pipeline healthy but archive carries unevidenced
    //                  completion-claims (the exact thing Mission #3 exists
    //                  to catch). NOT a pass for the judged artifact.
    //   CLEAN        — pipeline healthy, zero unevidenced claims.
    verdict: !judged.accepted ? 'FAIL'
      : manifest.count === 0 ? 'EMPTY_INTAKE'
      : unevidencedCount > 0 ? 'FLAGGED'
      : 'CLEAN',
  };
  return certificate;
}

module.exports = { intake, analyze, judgeClaims, judge, confine, MAX_FILE_BYTES, SNIPPET };
