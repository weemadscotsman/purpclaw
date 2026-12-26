'use strict';
/**
 * lib/audit/audit-engine.js — RUN-ON AUDIT / SELF-REPAIR MODE (engine).
 *
 * Ratified pipeline (Eddie 2026-08-29):
 *   RUN AUDIT → discover defects with evidence → write AUDIT_REPORT.md
 *   as an EXECUTABLE REPAIR MANIFEST → classify by autonomy tier →
 *   (repair-engine takes over: snapshot → repair → verify → rollback-or-persist)
 *
 * NON-NEGOTIABLE ORDER: evidence first, manifest second, snapshot third,
 * mutation fourth, verification fifth. This module ONLY does steps 1–2.
 * It never edits, never mutates, never invents a finding without a
 * file:line / log line / probe result attached.
 *
 * Finding shape (canonical — repair-engine reads this exact contract):
 *   {
 *     finding_id:   "AUD-YYYY-MM-DD-NNN",
 *     subsystem:    string,
 *     severity:     "P0"|"P1"|"P2",
 *     title:        string,
 *     evidence:     string[],   // RAW: file:line, log lines, probe stdout
 *     autonomy_tier:"AUTO-REPAIR"|"AUTO-REPAIR+SNAPSHOT"|"APPROVAL_REQUIRED"|"FORBIDDEN",
 *     proposed_repair: {
 *       type:      "docs-sync"|"wire-caller"|"noop-guard"|string,
 *       target:    string,       // file:line or glob
 *       patch_hint: string       // human/agent readable hint, NOT a patch
 *     },
 *     status: "open"             // mutated by repair-engine
 *   }
 *
 * Manifest is written to:
 *   agent_work/audit/manifest.json   (machine-readable, executable state)
 *   agent_work/audit/AUDIT_REPORT.md (human-readable, EXECUTABLE not docs)
 */

const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AUDIT_DIR = path.join(REPO_ROOT, 'agent_work', 'audit');
const MANIFEST_FILE  = path.join(AUDIT_DIR, 'manifest.json');
const REPORT_FILE    = path.join(AUDIT_DIR, 'AUDIT_REPORT.md');

// Autonomy tiers — hard law, do not soften.
const TIER = Object.freeze({
  AUTO_REPAIR:           'AUTO-REPAIR',
  AUTO_REPAIR_SNAPSHOT:  'AUTO-REPAIR+SNAPSHOT',
  APPROVAL_REQUIRED:     'APPROVAL_REQUIRED',
  FORBIDDEN:             'FORBIDDEN',
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

let _findingSeq = 0;
function nextFindingId() {
  _findingSeq += 1;
  return `AUD-${todayStamp()}-${String(_findingSeq).padStart(3, '0')}`;
}

function resetSeq() { _findingSeq = 0; }

/** Read a file as lines, return [] on miss. Never throws. */
function readLines(absPath) {
  try {
    return fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
  } catch { return []; }
}

/** Resolve a repo-relative path to absolute. */
function repo(p) { return path.resolve(REPO_ROOT, p); }

/**
 * Grep a file for a regex, return [{line, text}] evidence rows.
 * Used by collectors so every finding carries file:line proof.
 */
function grepFile(relPath, pattern, opts = {}) {
  const abs = repo(relPath);
  const lines = readLines(abs);
  const re = new RegExp(pattern, opts.flags || '');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      out.push({ file: relPath, line: i + 1, text: lines[i].trim() });
      if (opts.first && out.length >= opts.first) break;
    }
  }
  return out;
}

/**
 * Recursively walk lib/_root_.js + lib/_nested_.js collecting the export surface
 * of every module. Returns [{relPath, exports}] where exports is the
 * list of identifiers from `module.exports = { ... }` or `exports.x =`.
 */
function collectLibExports() {
  const libDir = repo('lib');
  const rows = [];
  function walk(dir) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!ent.name.endsWith('.js')) continue;
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
      const lines = readLines(full);
      const exps = [];
      for (let i = 0; i < lines.length; i++) {
        // module.exports = { foo, bar }  — capture identifiers in the block
        const m1 = lines[i].match(/^module\.exports\s*=\s*\{([^}]*)\}/);
        if (m1) {
          for (const id of m1[1].split(',').map(s => s.trim()).filter(Boolean)) {
            const name = id.split(':')[0].trim().split(/\s+/)[0];
            if (name && /^[a-zA-Z_$][\w$]*$/.test(name)) exps.push(name);
          }
        }
        // exports.foo = ...
        const m2 = lines[i].match(/^exports\.([a-zA-Z_$][\w$]*)\s*=/);
        if (m2) exps.push(m2[1]);
      }
      rows.push({ relPath: rel, exports: exps });
    }
  }
  walk(libDir);
  return rows;
}

/**
 * Search the entire repo (excluding node_modules, .git, .purpclaw, var,
 * agent_work, artifacts) for require() calls referencing a given module
 * path fragment. Returns [{file, line, text}].
 */
function findRequireCalls(modFragment) {
  const exclude = /^(node_modules|\.git|\.purpclaw|var[\\/]|agent_work[\\/]|artifacts[\\/])/;
  const out = [];
  function walk(dir) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
      if (exclude.test(rel + '/')) continue;
      if (ent.isDirectory()) { walk(full); continue; }
      if (!ent.name.endsWith('.js')) continue;
      const lines = readLines(full);
      const re = new RegExp(`require\\(['"\`][^'"\`]*${modFragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]\\)`);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          out.push({ file: rel, line: i + 1, text: lines[i].trim() });
        }
      }
    }
  }
  walk(REPO_ROOT);
  return out;
}

// ── Collectors ───────────────────────────────────────────────────────────────
// Each collector returns an array of FINDINGS (possibly empty). Every finding
// MUST attach raw evidence (file:line or command output). No evidence ⇒ no
// finding. Collectors are READ-ONLY: they never mutate the tree.

/**
 * (a) Phantom-wiring collector — exported functions with no production caller.
 *
 * Strategy: enumerate lib/ exports, then for each exported identifier search
 * the repo for a callsite. If the only references are inside the defining
 * module itself, flag as a phantom. The self-evolution-loop.start() is a
 * known instance (another agent is wiring it — we still detect the CLASS).
 *
 * This is intentionally conservative: a single external callsite clears the
 * export. False negatives preferred over false positives.
 */
function collectPhantomWiring() {
  const findings = [];
  const exports = collectLibExports();
  // Only inspect a curated set of modules known to host lifecycle entrypoints.
  // Walking every lib file's exports would be noisy and slow.
  const watchModules = [
    'lib/self-evolution-loop.js',
    'lib/evolution/budget.js',
    'lib/evolution/mutator.js',
    'lib/evolution/freshness.js',
    'lib/evolution/skill-forge.js',
    'lib/evolution/skill-graph.js',
  ];
  for (const mod of watchModules) {
    const row = exports.find(r => r.relPath === mod);
    if (!row) continue;
    for (const fn of row.exports) {
      // Skip generic exports likely consumed internally.
      if (/^(load|save|get|set|init|create|toString|toJSON)$/.test(fn)) continue;
      // Search for `<fn>(` callsites AND `.fn` property access outside the defining file.
      const callsites = findRequireCalls(mod);
      const externalCalls = [];
      for (const cs of callsites) {
        if (cs.file === mod) continue; // skip self-references
        const lines = readLines(repo(cs.file));
        // Heuristic: look for `.fn(` or ` fn(` near the require.
        for (let i = 0; i < lines.length; i++) {
          const re = new RegExp(`\\.${fn}\\s*\\(`);
          if (re.test(lines[i])) {
            externalCalls.push({ file: cs.file, line: i + 1, text: lines[i].trim() });
            break;
          }
        }
      }
      if (externalCalls.length === 0) {
        const evidence = [
          `${mod} exports \`${fn}\` (module.exports block)`,
          ...callsites.slice(0, 3).map(cs => `${cs.file}:${cs.line} — ${cs.text}`),
          `grep: no external \`.${fn}(\` callsite found in repo (excluding self)`,
        ];
        findings.push({
          finding_id: nextFindingId(),
          subsystem: 'lifecycle.wiring',
          severity: 'P2',
          title: `Exported \`${fn}\` in ${mod} has no production caller (phantom wiring)`,
          evidence,
          autonomy_tier: TIER.AUTO_REPAIR,
          proposed_repair: {
            type: 'wire-caller',
            target: mod,
            patch_hint: `Either call ${fn}() from a sanctioned boot path (e.g. bin/purpclaw.js awaken, or lib/awaken/), or remove the export if it is dead code. The self-evolution-loop.start() instance is being wired by another agent — do NOT duplicate.`,
          },
          status: 'open',
        });
      }
    }
  }
  return findings;
}

/**
 * (b) Stub-SSE collector — events relayed by name in unified_api.js but
 * never actually emitted inside lib/. We look for `sseEmit('<name>'` and
 * `<name>:` event keys, then confirm the emitter exists.
 *
 * This collector reads unified_api.js READ-ONLY (we do NOT own it). It
 * surfaces gaps; repair-engine decides the tier.
 */
function collectStubSSE() {
  const findings = [];
  const apiPath = 'unified_api.js';
  const lines = readLines(repo(apiPath));
  // Collect candidate event names: sseEmit('foo') or .emit('foo'
  const candidates = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/sseEmit\(\s*['"`]([a-zA-Z0-9_.]+)['"`]/);
    if (m) candidates.add(m[1]);
    const m2 = lines[i].match(/\.emit\(\s*['"`]([a-zA-Z0-9_.]+)['"`]/);
    if (m2) candidates.add(m2[1]);
  }
  if (candidates.size === 0) return findings;
  // Search lib/ for matching emit() calls with the same event name.
  const libDir = repo('lib');
  function scanDir(dir, hits) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { scanDir(full, hits); continue; }
      if (!ent.name.endsWith('.js')) continue;
      const lines2 = readLines(full);
      for (let i = 0; i < lines2.length; i++) {
        for (const name of candidates) {
          const re = new RegExp(`\\.emit\\(\\s*['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
          if (re.test(lines2[i])) {
            hits.add(name);
          }
        }
      }
    }
  }
  const libHits = new Set();
  scanDir(libDir, libHits);
  // An event is a stub if it is referenced in unified_api.js but never emitted in lib/.
  for (const name of candidates) {
    if (libHits.has(name)) continue;
    // Find the first reference line in unified_api.js for evidence.
    let evLine = null;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(`'${name}'`) || lines[i].includes(`"${name}"`)) {
        evLine = { file: apiPath, line: i + 1, text: lines[i].trim() };
        break;
      }
    }
    findings.push({
      finding_id: nextFindingId(),
      subsystem: 'sse.events',
      severity: 'P2',
      title: `SSE event \`${name}\` referenced in unified_api.js but never emitted in lib/`,
      evidence: [
        evLine ? `${evLine.file}:${evLine.line} — ${evLine.text}` : `${apiPath} references \`${name}\``,
        `grep lib/**/*.js for .emit('${name}') → 0 matches`,
      ],
      autonomy_tier: TIER.AUTO_REPAIR_SNAPSHOT,
      proposed_repair: {
        type: 'wire-emitter',
        target: 'lib/',
        patch_hint: `Either emit \`${name}\` from the correct lib/ module, or remove the relay in unified_api.js if the event is dead. Touches core runtime ⇒ snapshot tier.`,
      },
      status: 'open',
    });
  }
  return findings;
}

/**
 * (c) Dead-service collector — reads PM2 state via `pm2 jlist` ONLY IF
 * available. Skips silently if pm2 is not on PATH (do not start/stop
 * anything). Reports services in a non-online state.
 */
function collectDeadServices() {
  const findings = [];
  let raw = null;
  try {
    raw = execSync('pm2 jlist', { timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    // pm2 not available — skip collector entirely (do NOT start it).
    return findings;
  }
  let list = null;
  try { list = JSON.parse(raw); } catch { return findings; }
  if (!Array.isArray(list)) return findings;
  for (const proc of list) {
    const status = proc.pm2_env && proc.pm2_env.status;
    if (!status || status === 'online') continue;
    const name = proc.name || proc.pm2_env && proc.pm2_env.name || 'unknown';
    findings.push({
      finding_id: nextFindingId(),
      subsystem: 'pm2.services',
      severity: status === 'errored' ? 'P1' : 'P2',
      title: `PM2 service \`${name}\` is ${status} (not online)`,
      evidence: [
        `pm2 jlist → name=${name} status=${status}`,
        `pm_id=${proc.pm_id} pid=${proc.pid || 'none'} uptime=${proc.pm2_env && proc.pm2_env.pm_uptime || 'n/a'}`,
      ],
      autonomy_tier: TIER.APPROVAL_REQUIRED,
      proposed_repair: {
        type: 'noop-guard',
        target: `pm2:${name}`,
        patch_hint: `Do NOT auto-restart. Write an approval request; restart is operator-owned per feedback-no-pm2-kill-without-ask law.`,
      },
      status: 'open',
    });
  }
  return findings;
}

/**
 * (d) Receipt-gap collector — execution_performed set from toolCallsUsed>0
 * without a corresponding durable receipt. Reads unified_api.js READ-ONLY
 * to locate the assignment, then confirms whether a receipt row was
 * appended for the turn (via proof-ledger tail scan — best-effort, not a
 * guarantee; surfaces the structural gap, not a per-turn verdict).
 */
function collectReceiptGaps() {
  const findings = [];
  const apiPath = 'unified_api.js';
  const lines = readLines(repo(apiPath));
  // Locate the execution_performed assignment.
  let assignLine = null;
  for (let i = 0; i < lines.length; i++) {
    if (/execution_performed\s*:\s*toolCallsUsed\s*>/.test(lines[i])) {
      assignLine = { file: apiPath, line: i + 1, text: lines[i].trim() };
      break;
    }
  }
  if (!assignLine) return findings; // not found — no finding (don't fabricate)
  // Confirm the proof-ledger is wired: search for ledger.record( in unified_api.js
  let ledgerWired = false;
  for (let i = 0; i < lines.length; i++) {
    if (/ledger\.record\s*\(/.test(lines[i])) { ledgerWired = true; break; }
  }
  // Look for a receipt-shape write per turn (proof-ledger record with action containing 'turn' or 'execute')
  if (ledgerWired) {
    // Best-effort: scan last 200 ledger rows for an execution-shaped entry.
    let ledgerFile = null;
    try {
      const paths = require('../paths');
      ledgerFile = path.join(paths.DATA_ROOT, 'proof', 'ledger.jsonl');
    } catch { ledgerFile = repo('.purpclaw/proof/ledger.jsonl'); }
    let tail = [];
    try {
      const all = fs.readFileSync(ledgerFile, 'utf8').split(/\r?\n/).filter(Boolean);
      tail = all.slice(-200);
    } catch { /* no ledger yet — that itself is a signal */ }
    const execRows = tail.filter(l => {
      try { const r = JSON.parse(l); return /turn|execute|tool/i.test(r.action || ''); } catch { return false; }
    });
    if (execRows.length === 0) {
      findings.push({
        finding_id: nextFindingId(),
        subsystem: 'receipts.execution',
        severity: 'P1',
        title: 'execution_performed is derived from toolCallsUsed>0 but no execution-shaped receipt row appears in proof-ledger tail',
        evidence: [
          `${assignLine.file}:${assignLine.line} — ${assignLine.text}`,
          `ledger.record() is called in unified_api.js (wired)`,
          `proof-ledger tail (last 200 rows) has 0 rows with action matching /turn|execute|tool/i`,
        ],
        autonomy_tier: TIER.AUTO_REPAIR_SNAPSHOT,
        proposed_repair: {
          type: 'wire-receipt',
          target: 'unified_api.js',
          patch_hint: `Append a ledger.record({action:'turn.execute', ...}) row in the same branch that sets execution_performed=true. Touches core runtime ⇒ snapshot tier; another agent owns unified_api.js — escalate via approval request.`,
        },
        status: 'open',
      });
    }
  } else {
    findings.push({
      finding_id: nextFindingId(),
      subsystem: 'receipts.execution',
      severity: 'P1',
      title: 'execution_performed set from toolCallsUsed>0 but ledger.record() never called in unified_api.js',
      evidence: [
        `${assignLine.file}:${assignLine.line} — ${assignLine.text}`,
        `grep unified_api.js for ledger.record( → 0 matches`,
      ],
      autonomy_tier: TIER.AUTO_REPAIR_SNAPSHOT,
      proposed_repair: {
        type: 'wire-receipt',
        target: 'unified_api.js',
        patch_hint: `Wire ledger.record({action:'turn.execute', ...}) alongside the execution_performed assignment. Core runtime ⇒ snapshot tier; another agent owns unified_api.js — escalate via approval request.`,
      },
      status: 'open',
    });
  }
  return findings;
}

// ── Orchestration ────────────────────────────────────────────────────────────

const COLLECTORS = [
  { name: 'phantom-wiring', run: collectPhantomWiring },
  { name: 'stub-sse',       run: collectStubSSE },
  { name: 'dead-service',   run: collectDeadServices },
  { name: 'receipt-gap',    run: collectReceiptGaps },
];

/**
 * Run an audit. Options:
 *   - scope: limit to a single collector name (e.g. 'phantom-wiring')
 *   - reportOnly: if true, write manifest+report but do NOT return a
 *     "ready-for-repair" signal (still safe — engine is read-only either way)
 * Returns { findings, manifest, reportPath, manifestPath, generatedAt }.
 */
function runAudit(opts = {}) {
  resetSeq();
  const generatedAt = new Date().toISOString();
  const collectors = opts.scope
    ? COLLECTORS.filter(c => c.name === opts.scope)
    : COLLECTORS;
  if (collectors.length === 0) {
    throw new Error(`unknown audit scope: ${opts.scope} (known: ${COLLECTORS.map(c => c.name).join(', ')})`);
  }
  const findings = [];
  const collectorRuns = [];
  for (const c of collectors) {
    const startedAt = new Date().toISOString();
    let found = [];
    let error = null;
    try { found = c.run(); }
    catch (e) { error = e && e.message ? e.message : String(e); }
    collectorRuns.push({
      name: c.name,
      startedAt,
      finishedAt: new Date().toISOString(),
      findings: found.length,
      error,
    });
    findings.push(...found);
  }
  // Classify summary by tier
  const byTier = {};
  for (const f of findings) {
    byTier[f.autonomy_tier] = (byTier[f.autonomy_tier] || 0) + 1;
  }
  const manifest = {
    schema: 'purpclaw.audit.manifest.v1',
    generatedAt,
    repo_root: REPO_ROOT,
    collectors: collectorRuns,
    tier_summary: byTier,
    findings,
    // Executable state: repair-engine reads this and acts per-finding.
    repairable: findings.filter(f =>
      f.autonomy_tier === TIER.AUTO_REPAIR ||
      f.autonomy_tier === TIER.AUTO_REPAIR_SNAPSHOT
    ).length,
    approval_required: findings.filter(f =>
      f.autonomy_tier === TIER.APPROVAL_REQUIRED
    ).length,
    forbidden: findings.filter(f =>
      f.autonomy_tier === TIER.FORBIDDEN
    ).length,
    report_only: !!opts.reportOnly,
  };
  // Persist manifest + report (the only writes this module performs).
  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(REPORT_FILE, renderReport(manifest), 'utf8');
  return {
    findings,
    manifest,
    reportPath: REPORT_FILE,
    manifestPath: MANIFEST_FILE,
    generatedAt,
  };
}

/** Render the AUDIT_REPORT.md — EXECUTABLE REPAIR MANIFEST, not docs. */
function renderReport(manifest) {
  const lines = [];
  lines.push(`# AUDIT REPORT — EXECUTABLE REPAIR MANIFEST`);
  lines.push('');
  lines.push(`- Generated: ${manifest.generatedAt}`);
  lines.push(`- Repo root: \`${manifest.repo_root}\``);
  lines.push(`- Schema: \`${manifest.schema}\``);
  lines.push(`- Collectors run: ${manifest.collectors.map(c => c.name).join(', ')}`);
  lines.push(`- Total findings: ${manifest.findings.length}`);
  lines.push(`- Repairable (AUTO-REPAIR / +SNAPSHOT): ${manifest.repairable}`);
  lines.push(`- Approval required: ${manifest.approval_required}`);
  lines.push(`- Forbidden: ${manifest.forbidden}`);
  lines.push('');
  lines.push(`## NON-NEGOTIABLE ORDER`);
  lines.push(`evidence first → manifest second → snapshot third → mutation fourth → verification fifth.`);
  lines.push(`This report is step 2. repair-engine.js performs steps 3–5.`);
  lines.push('');
  if (manifest.findings.length === 0) {
    lines.push(`## FINDINGS`);
    lines.push('');
    lines.push(`_(none — all collectors returned empty. This is an honest zero, not a fabricated PASS.)_`);
    lines.push('');
    return lines.join('\n');
  }
  // Group by severity for human scan.
  const bySev = { P0: [], P1: [], P2: [] };
  for (const f of manifest.findings) (bySev[f.severity] || (bySev[f.severity] = [])).push(f);
  for (const sev of ['P0', 'P1', 'P2']) {
    if (!bySev[sev] || bySev[sev].length === 0) continue;
    lines.push(`## ${sev} — ${bySev[sev].length} finding(s)`);
    lines.push('');
    for (const f of bySev[sev]) {
      lines.push(`### ${f.finding_id} — ${f.title}`);
      lines.push('');
      lines.push(`- subsystem: \`${f.subsystem}\``);
      lines.push(`- autonomy_tier: \`${f.autonomy_tier}\``);
      lines.push(`- proposed_repair.type: \`${f.proposed_repair.type}\``);
      lines.push(`- proposed_repair.target: \`${f.proposed_repair.target}\``);
      lines.push(`- status: \`${f.status}\``);
      lines.push(`- evidence:`);
      for (const ev of f.evidence) lines.push(`    - ${ev}`);
      lines.push(`- patch_hint: ${f.proposed_repair.patch_hint}`);
      lines.push('');
    }
  }
  lines.push(`## REPAIR ENGINE INSTRUCTIONS`);
  lines.push(``);
  lines.push(`1. Filter findings by autonomy_tier.`);
  lines.push(`2. AUTO-REPAIR+SNAPSHOT and above ⇒ createCheckpoint() BEFORE any mutation.`);
  lines.push(`3. Apply registered handlers matching proposed_repair.type.`);
  lines.push(`4. Run targeted verification per repair.`);
  lines.push(`5. On verification fail ⇒ rollback via checkpoint-manager + ledger status=rolled-back.`);
  lines.push(`6. Persist verified successes ⇒ ledger status=verified.`);
  lines.push(`7. Write CHANGE_REPORT.md with before/after diff + verification evidence.`);
  lines.push(`8. APPROVAL_REQUIRED ⇒ write approval request file and STOP — do not mutate.`);
  lines.push(``);
  return lines.join('\n');
}

module.exports = {
  TIER,
  COLLECTORS,
  AUDIT_DIR,
  MANIFEST_FILE,
  REPORT_FILE,
  runAudit,
  renderReport,
  // exposed for unit probes / repair-engine reuse
  collectPhantomWiring,
  collectStubSSE,
  collectDeadServices,
  collectReceiptGaps,
  findRequireCalls,
  collectLibExports,
};
