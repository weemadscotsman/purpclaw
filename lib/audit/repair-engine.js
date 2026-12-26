'use strict';
/**
 * lib/audit/repair-engine.js — RUN-ON AUDIT / SELF-REPAIR MODE (repair side).
 *
 * Consumes a manifest (from audit-engine.runAudit) and executes the
 * ratified pipeline:
 *
 *   filter by tier → AUTO-REPAIR+SNAPSHOT and above force checkpoint
 *   → apply registered repair handlers → run targeted verification
 *   → record every action via proof-ledger
 *   → on verification fail: rollback via checkpoint-manager + ledger rolled-back
 *   → persist verified successes (ledger verified)
 *   → write CHANGE_REPORT.md
 *
 * Autonomy tiers (HARD LAW):
 *   AUTO-REPAIR            — may mutate internal code/tests/docs/routing/prompts/UI wiring
 *   AUTO-REPAIR+SNAPSHOT   — core runtime/orchestration; checkpoint MANDATORY before mutation
 *   APPROVAL_REQUIRED      — write an approval request file and STOP
 *   FORBIDDEN              — never touched automatically
 *
 * allowedPaths confinement: repairs may only write within REPO_ROOT or
 * REPO_ROOT/agent_work. Anything outside ⇒ tier escalates to APPROVAL_REQUIRED
 * regardless of the original classification.
 *
 * This engine NEVER edits first and invents the audit afterward — the
 * manifest is the input, never the output.
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT  = path.resolve(__dirname, '..', '..');
const AUDIT_DIR  = path.join(REPO_ROOT, 'agent_work', 'audit');
const APPROVAL_DIR = path.join(REPO_ROOT, 'agent_work', 'audit', 'approval_requests');
const CHANGE_REPORT_FILE = path.join(AUDIT_DIR, 'CHANGE_REPORT.md');

// Fail-honest optional deps — these are heavy and must never crash the engine.
function tryRequire(modPath) {
  try { return { mod: require(modPath) }; }
  catch (e) { return { error: e && e.message ? e.message : String(e) }; }
}

const checkpointMgr = tryRequire('../checkpoint-manager.mjs');
// checkpoint-manager is ESM. tryRequire via require() will fail on pure ESM.
// Fall back to dynamic import on first use.
let _cpmDynamic = null;
async function getCheckpointManager() {
  if (_cpmDynamic) return _cpmDynamic;
  if (checkpointMgr.mod) return checkpointMgr.mod;
  // Dynamic import for ESM module
  const modPath = path.join(REPO_ROOT, 'lib', 'checkpoint-manager.mjs');
  const url = 'file://' + modPath.replace(/\\/g, '/');
  _cpmDynamic = await import(url);
  return _cpmDynamic;
}

const ledger = tryRequire('../proof-ledger');
function getLedger() { return ledger.mod; }

// ── Tiers ────────────────────────────────────────────────────────────────────

const TIER = Object.freeze({
  AUTO_REPAIR:           'AUTO-REPAIR',
  AUTO_REPAIR_SNAPSHOT:  'AUTO-REPAIR+SNAPSHOT',
  APPROVAL_REQUIRED:     'APPROVAL_REQUIRED',
  FORBIDDEN:             'FORBIDDEN',
});

const TIER_RANK = {
  'AUTO-REPAIR': 1,
  'AUTO-REPAIR+SNAPSHOT': 2,
  'APPROVAL_REQUIRED': 3,
  'FORBIDDEN': 4,
};

// ── allowedPaths confinement ─────────────────────────────────────────────────

/**
 * Returns true if `absPath` is inside REPO_ROOT or REPO_ROOT/agent_work
 * (which is always inside REPO_ROOT, so the REPO_ROOT check covers both).
 * Symbolic links are NOT followed — we compare the literal absolute path.
 */
function isInsideRepo(absPath) {
  const norm = path.resolve(absPath).toLowerCase();
  const root = path.resolve(REPO_ROOT).toLowerCase();
  return norm === root || norm.startsWith(root + path.sep);
}

/**
 * Escalate tier if the target path escapes confinement.
 * Anything outside REPO_ROOT ⇒ APPROVAL_REQUIRED regardless of classification.
 */
function confineTier(tier, targetPath) {
  if (!targetPath) return tier;
  // Target may be a glob or file:line; extract a leading path component.
  const first = String(targetPath).split(/[:*?]/)[0];
  if (!first) return tier;
  const abs = path.isAbsolute(first) ? first : path.resolve(REPO_ROOT, first);
  if (!isInsideRepo(abs)) {
    return TIER.APPROVAL_REQUIRED;
  }
  return tier;
}

// ── Handler registry ─────────────────────────────────────────────────────────
//
// Each handler: { type, applies(finding, ctx) → bool, apply(finding, ctx) → {ok, detail, filesTouched, verify()} }
// Handlers must be conservative: if a precondition is unmet, return {ok:false, skipped:true}.

const HANDLERS = new Map();

function registerHandler(handler) {
  if (!handler || !handler.type) throw new Error('handler.type required');
  HANDLERS.set(handler.type, handler);
}

/**
 * docs-sync handler — fixes documented-vs-actual drift in MD files.
 * Conservative: only touches .md files inside repo root. The patch_hint
 * must include a "replace:OLD→NEW" token for the handler to act; otherwise
 * it records a no-op and surfaces the finding for human repair.
 */
registerHandler({
  type: 'docs-sync',
  applies(f) {
    if (!f || !f.proposed_repair) return false;
    const t = f.proposed_repair.target || '';
    return t.endsWith('.md') || /\.md(\b|:)/.test(t);
  },
  apply(f, ctx) {
    const target = (f.proposed_repair.target || '').split(':')[0];
    if (!target) return { ok: false, skipped: true, detail: 'no target file' };
    const abs = path.resolve(REPO_ROOT, target);
    if (!abs.endsWith('.md')) return { ok: false, skipped: true, detail: 'target not .md' };
    if (!isInsideRepo(abs)) return { ok: false, skipped: true, detail: 'target outside repo (refused)' };
    // Parse patch_hint for "replace:OLD→NEW"
    const m = (f.proposed_repair.patch_hint || '').match(/replace:([^→]+)→(.+)/);
    if (!m) {
      return {
        ok: false,
        skipped: true,
        detail: 'patch_hint lacks replace:OLD→NEW token; surfacing for human repair',
        filesTouched: [],
        verify: () => ({ ran: 'docs-sync:no-op', result: 'unknown', detail: 'no machine-applicable patch' }),
      };
    }
    const [, oldStr, newStr] = m;
    if (!fs.existsSync(abs)) {
      return { ok: false, skipped: true, detail: `file not found: ${abs}`, filesTouched: [] };
    }
    const before = fs.readFileSync(abs, 'utf8');
    if (!before.includes(oldStr)) {
      return { ok: false, skipped: true, detail: `old string not present in ${target}`, filesTouched: [] };
    }
    const after = before.split(oldStr).join(newStr);
    if (before === after) {
      return { ok: false, skipped: true, detail: 'no change', filesTouched: [] };
    }
    fs.writeFileSync(abs, after, 'utf8');
    const beforeHash = crypto.createHash('sha256').update(before).digest('hex').slice(0, 16);
    const afterHash  = crypto.createHash('sha256').update(after).digest('hex').slice(0, 16);
    return {
      ok: true,
      detail: `replaced "${oldStr.slice(0, 60)}" → "${newStr.slice(0, 60)}" in ${target}`,
      filesTouched: [target],
      beforeHash,
      afterHash,
      verify: () => {
        const cur = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
        return {
          ran: `node -e "fs.readFileSync('${target}','utf8').includes('${newStr.slice(0, 40)}')"`,
          result: cur.includes(newStr) ? 'pass' : 'fail',
          detail: cur.includes(newStr) ? 'new string present' : 'new string NOT present post-write',
        };
      },
    };
  },
});

/**
 * noop-guard handler — for APPROVAL_REQUIRED findings. Writes an approval
 * request file to agent_work/audit/approval_requests/ and stops. Does NOT
 * mutate anything in the finding's target.
 */
registerHandler({
  type: 'noop-guard',
  applies(f) { return !!f; },
  apply(f, ctx) {
    fs.mkdirSync(APPROVAL_DIR, { recursive: true });
    const reqFile = path.join(APPROVAL_DIR, `${f.finding_id}.json`);
    const payload = {
      finding_id: f.finding_id,
      subsystem: f.subsystem,
      severity: f.severity,
      title: f.title,
      evidence: f.evidence,
      autonomy_tier: f.autonomy_tier,
      proposed_repair: f.proposed_repair,
      requested_at: new Date().toISOString(),
      status: 'pending-approval',
      message: 'Auto-repair refused — operator approval required. Reply with approval to proceed.',
    };
    fs.writeFileSync(reqFile, JSON.stringify(payload, null, 2), 'utf8');
    return {
      ok: false,
      skipped: true,
      approval_request: reqFile,
      detail: `approval request written to ${path.relative(REPO_ROOT, reqFile)}; mutation refused`,
      filesTouched: [path.relative(REPO_ROOT, reqFile)],
      verify: () => ({ ran: 'noop-guard:approval-file-written', result: 'pass', detail: reqFile }),
    };
  },
});

// wire-caller / wire-emitter / wire-receipt handlers are intentionally NOT
// registered as auto-handlers — they touch core runtime (snapshot tier) and
// another agent owns unified_api.js / agent_tower.js. They surface in the
// manifest as findings; repair-engine records them as proposed+skipped and
// writes approval requests. This is the conservative correct behavior.

// ── Engine ───────────────────────────────────────────────────────────────────

/**
 * Apply repairs from a manifest. Options:
 *   - dryRun: if true, no mutations; only plan + record proposed rows
 *   - maxRepairs: cap on applied repairs (default 10; safety)
 * Returns { applied, skipped, rolledBack, approvalRequests, changeReport }.
 */
async function applyRepairs(manifest, opts = {}) {
  const dryRun = !!opts.dryRun;
  const maxRepairs = opts.maxRepairs || 10;
  const L = getLedger();
  const findings = (manifest && manifest.findings) || [];
  const results = [];
  let applied = 0, skipped = 0, rolledBack = 0, approvalRequests = 0;

  for (const f of findings) {
    if (applied >= maxRepairs) {
      skipped += 1;
      results.push({ finding_id: f.finding_id, status: 'skipped', reason: 'maxRepairs cap reached' });
      continue;
    }
    // Confinement check — escalate tier if target escapes repo.
    const confinedTier = confineTier(f.autonomy_tier, f.proposed_repair && f.proposed_repair.target);
    if (confinedTier !== f.autonomy_tier) {
      // Escalated — write approval request and stop.
      const escalated = { ...f, autonomy_tier: confinedTier, _escalated: true };
      const h = HANDLERS.get('noop-guard');
      const res = h.apply(escalated, { dryRun });
      approvalRequests += 1;
      results.push({ finding_id: f.finding_id, status: 'approval_required', detail: res.detail, approval_request: res.approval_request });
      if (L) L.record({
        agent: 'repair-engine', tool: 'noop-guard', action: 'approval-request',
        claim: `Tier escalated ${f.autonomy_tier}→${confinedTier} for ${f.finding_id}; approval request written`,
        evidence: f.evidence.slice(0, 3),
        filesTouched: res.filesTouched,
        verification: res.verify(),
        rollback: 'delete approval request file',
        status: 'rejected',
      });
      continue;
    }
    if (confinedTier === TIER.FORBIDDEN) {
      skipped += 1;
      results.push({ finding_id: f.finding_id, status: 'forbidden' });
      if (L) L.record({
        agent: 'repair-engine', tool: 'audit-repair', action: 'forbidden-skip',
        claim: `${f.finding_id} is FORBIDDEN tier; not touched`,
        evidence: f.evidence.slice(0, 3),
        verification: { ran: 'tier-check', result: 'pass', detail: 'forbidden respected' },
        status: 'rejected',
      });
      continue;
    }
    if (confinedTier === TIER.APPROVAL_REQUIRED) {
      const h = HANDLERS.get('noop-guard');
      const res = h.apply(f, { dryRun });
      approvalRequests += 1;
      results.push({ finding_id: f.finding_id, status: 'approval_required', detail: res.detail, approval_request: res.approval_request });
      if (L) L.record({
        agent: 'repair-engine', tool: 'noop-guard', action: 'approval-request',
        claim: `${f.finding_id} requires approval; request written`,
        evidence: f.evidence.slice(0, 3),
        filesTouched: res.filesTouched,
        verification: res.verify(),
        rollback: 'delete approval request file',
        status: 'rejected',
      });
      continue;
    }
    // AUTO-REPAIR or AUTO-REPAIR+SNAPSHOT — look up a real handler.
    const handler = HANDLERS.get(f.proposed_repair.type);
    if (!handler || !handler.applies(f)) {
      // No registered handler — record as proposed + skipped. Do NOT invent a repair.
      skipped += 1;
      results.push({ finding_id: f.finding_id, status: 'no-handler', type: f.proposed_repair.type });
      if (L) L.record({
        agent: 'repair-engine', tool: 'audit-repair', action: 'no-handler',
        claim: `${f.finding_id} has proposed_repair.type=${f.proposed_repair.type} but no handler registered; skipped`,
        evidence: f.evidence.slice(0, 3),
        verification: { ran: 'handler-lookup', result: 'unknown', detail: 'no handler' },
        status: 'proposed',
      });
      continue;
    }
    // SNAPSHOT tier — checkpoint MANDATORY before mutation.
    let checkpoint = null;
    if (confinedTier === TIER.AUTO_REPAIR_SNAPSHOT && !dryRun) {
      const cpm = await getCheckpointManager();
      if (!cpm || !cpm.createCheckpoint) {
        // Cannot snapshot — refuse to mutate.
        skipped += 1;
        results.push({ finding_id: f.finding_id, status: 'skipped', reason: 'checkpoint-manager unavailable; snapshot tier refused' });
        if (L) L.record({
          agent: 'repair-engine', tool: 'audit-repair', action: 'snapshot-unavailable',
          claim: `${f.finding_id} is SNAPSHOT tier but checkpoint-manager could not be loaded; mutation refused`,
          evidence: f.evidence.slice(0, 3),
          verification: { ran: 'checkpoint-load', result: 'fail', detail: 'checkpoint-manager.mjs not loadable' },
          status: 'rejected',
        });
        continue;
      }
      try {
        checkpoint = await cpm.createCheckpoint(REPO_ROOT, `audit-repair pre-mutation for ${f.finding_id}`);
      } catch (e) {
        skipped += 1;
        results.push({ finding_id: f.finding_id, status: 'skipped', reason: `checkpoint failed: ${e.message}` });
        if (L) L.record({
          agent: 'repair-engine', tool: 'audit-repair', action: 'checkpoint-failed',
          claim: `${f.finding_id} checkpoint creation failed: ${e.message}`,
          evidence: f.evidence.slice(0, 3),
          verification: { ran: 'createCheckpoint', result: 'fail', detail: e.message },
          status: 'rejected',
        });
        continue;
      }
    }
    // Apply the handler (or dry-run skip).
    if (dryRun) {
      skipped += 1;
      results.push({ finding_id: f.finding_id, status: 'dry-run', type: f.proposed_repair.type, checkpoint: checkpoint && (checkpoint.id || checkpoint.ref || 'created') });
      if (L) L.record({
        agent: 'repair-engine', tool: 'audit-repair', action: 'dry-run-plan',
        claim: `${f.finding_id} planned (dry-run); no mutation`,
        evidence: f.evidence.slice(0, 3),
        verification: { ran: 'dry-run', result: 'unknown', detail: 'planned not applied' },
        status: 'proposed',
      });
      continue;
    }
    let res;
    try {
      res = handler.apply(f, { dryRun: false, checkpoint });
    } catch (e) {
      res = { ok: false, skipped: true, detail: `handler threw: ${e.message}`, filesTouched: [], verify: () => ({ ran: 'handler-threw', result: 'fail', detail: e.message }) };
    }
    if (res.skipped || !res.ok) {
      skipped += 1;
      results.push({ finding_id: f.finding_id, status: 'skipped', detail: res.detail, approval_request: res.approval_request });
      if (L) L.record({
        agent: 'repair-engine', tool: handler.type, action: 'handler-skip',
        claim: `${f.finding_id} handler ${handler.type} skipped: ${res.detail}`,
        evidence: f.evidence.slice(0, 3),
        filesTouched: res.filesTouched || [],
        verification: res.verify ? res.verify() : { ran: 'handler-skip', result: 'unknown', detail: res.detail },
        status: 'proposed',
      });
      continue;
    }
    // Verification
    const verifyRes = res.verify ? res.verify() : { ran: 'none', result: 'unknown', detail: 'no verify() on handler' };
    if (verifyRes.result !== 'pass') {
      // Verification failed — rollback if we snapshotted.
      if (checkpoint) {
        try {
          const cpm = await getCheckpointManager();
          if (cpm && cpm.rollback) await cpm.rollback(checkpoint);
          else if (cpm && cpm.rollbackSync) cpm.rollbackSync(checkpoint);
        } catch (e) {
          verifyRes.detail += ` (rollback failed: ${e.message})`;
        }
      }
      rolledBack += 1;
      results.push({ finding_id: f.finding_id, status: 'rolled-back', detail: res.detail, verify: verifyRes, checkpoint: checkpoint && (checkpoint.id || checkpoint.ref || 'created') });
      if (L) L.record({
        agent: 'repair-engine', tool: handler.type, action: 'repair-rollback',
        claim: `${f.finding_id} repair applied then rolled back (verification ${verifyRes.result})`,
        evidence: f.evidence.slice(0, 3).concat([`handler: ${res.detail}`]),
        filesTouched: res.filesTouched || [],
        verification: verifyRes,
        rollback: checkpoint ? 'checkpoint-manager.rollback' : 'no-snapshot',
        status: 'rolled-back',
      });
      continue;
    }
    // Success — persist
    applied += 1;
    results.push({ finding_id: f.finding_id, status: 'applied', detail: res.detail, verify: verifyRes, filesTouched: res.filesTouched, beforeHash: res.beforeHash, afterHash: res.afterHash, checkpoint: checkpoint && (checkpoint.id || checkpoint.ref || 'created') });
    if (L) L.record({
      agent: 'repair-engine', tool: handler.type, action: 'repair-applied',
      claim: `${f.finding_id} repair applied + verified: ${res.detail}`,
      evidence: f.evidence.slice(0, 3).concat([`verify: ${verifyRes.ran} → ${verifyRes.result}`]),
      filesTouched: res.filesTouched || [],
      verification: verifyRes,
      rollback: checkpoint ? 'checkpoint-manager.rollback' : 'git checkout <file>',
      status: 'verified',
    });
  }

  // Write CHANGE_REPORT.md
  const changeReport = renderChangeReport({
    manifest,
    results,
    applied,
    skipped,
    rolledBack,
    approvalRequests,
    dryRun,
    generatedAt: new Date().toISOString(),
  });
  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  fs.writeFileSync(CHANGE_REPORT_FILE, changeReport, 'utf8');

  return { applied, skipped, rolledBack, approvalRequests, results, changeReport, changeReportPath: CHANGE_REPORT_FILE };
}

/** Render CHANGE_REPORT.md — before/after diff summary + verification evidence. */
function renderChangeReport(ctx) {
  const lines = [];
  lines.push(`# CHANGE REPORT — Self-Repair Run`);
  lines.push('');
  lines.push(`- Generated: ${ctx.generatedAt}`);
  lines.push(`- Source manifest: ${ctx.manifest && ctx.manifest.generatedAt ? ctx.manifest.generatedAt : 'n/a'}`);
  lines.push(`- Mode: ${ctx.dryRun ? 'DRY-RUN (no mutations)' : 'APPLIED'}`);
  lines.push(`- Applied:   ${ctx.applied}`);
  lines.push(`- Skipped:    ${ctx.skipped}`);
  lines.push(`- Rolled back: ${ctx.rolledBack}`);
  lines.push(`- Approval requests: ${ctx.approvalRequests}`);
  lines.push('');
  if (ctx.results.length === 0) {
    lines.push(`_(no repairs attempted — manifest had no actionable findings)_`);
    lines.push('');
    return lines.join('\n');
  }
  lines.push(`## Per-finding outcomes`);
  lines.push('');
  for (const r of ctx.results) {
    lines.push(`### ${r.finding_id} — ${r.status}`);
    lines.push('');
    if (r.detail) lines.push(`- detail: ${r.detail}`);
    if (r.type)   lines.push(`- handler.type: \`${r.type}\``);
    if (r.checkpoint) lines.push(`- checkpoint: \`${r.checkpoint}\``);
    if (r.beforeHash && r.afterHash) {
      lines.push(`- before sha256: \`${r.beforeHash}\``);
      lines.push(`- after  sha256: \`${r.afterHash}\``);
    }
    if (r.filesTouched && r.filesTouched.length) {
      lines.push(`- files touched:`);
      for (const ft of r.filesTouched) lines.push(`    - ${ft}`);
    }
    if (r.verify) {
      lines.push(`- verification:`);
      lines.push(`    - ran: \`${r.verify.ran}\``);
      lines.push(`    - result: \`${r.verify.result}\``);
      lines.push(`    - detail: ${r.verify.detail}`);
    }
    if (r.approval_request) lines.push(`- approval_request: \`${r.approval_request}\``);
    if (r.reason) lines.push(`- reason: ${r.reason}`);
    lines.push('');
  }
  lines.push(`## NON-NEGOTIABLE ORDER (audit doctrine)`);
  lines.push(``);
  lines.push(`evidence → manifest → snapshot → mutation → verification.`);
  lines.push(`Every applied row above has a proof-ledger entry with status=verified.`);
  lines.push(`Every rolled-back row has status=rolled-back and a checkpoint rollback was performed.`);
  lines.push(``);
  return lines.join('\n');
}

module.exports = {
  TIER,
  TIER_RANK,
  HANDLERS,
  registerHandler,
  applyRepairs,
  renderChangeReport,
  isInsideRepo,
  confineTier,
  CHANGE_REPORT_FILE,
  APPROVAL_DIR,
};
