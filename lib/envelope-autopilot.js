'use strict';

/**
 * envelope-autopilot — Mission #2.
 *
 * Generalizes the routing-receipt doctrine (lib/routing-receipt.js) to ANY
 * agent action. One law, two entry shapes:
 *
 * A) SUPPLIER CYCLE — assert before you call:
 *      assertion (pre-call, expected outcome)  → status 'claimed'
 *      execute supplier                        → real evidence captured
 *      verify(assertion, receipt)              → 'verified' | 'disputed'
 *      state mutation                          → ONLY on verified
 *
 * B) CLAIM CYCLE — verify after an agent claims it did something:
 *      claim (summary of what was done)        → status 'claimed'
 *      evidence (tool receipts attached)       → real proof required
 *      verify(claim, evidence)                 → 'verified' | 'held'
 *      commit to memory spine                  → ONLY when evidence holds
 *
 * Core law either way: assertions never move stock. An unevidenced or
 * failed claim is HELD/disputed durably — never silently.
 *
 * No new store: results land in the canonical memory envelope's truth block
 * (docs/architecture/MEMORY_DOCTRINE.md) via lib/memory-store.js records.
 */

const { classifyAttempt } = require('./routing-receipt');
const STORE = (() => { try { return require('./memory-store'); } catch (_) { return null; } })();

const STATUS = {
  CLAIMED: 'claimed',
  VERIFIED: 'verified',
  DISPUTED: 'disputed',
  HELD: 'held',
};

const ISSUE_CODES = {
  NO_EVIDENCE: 'NO_EVIDENCE',
  EVIDENCE_FAILED: 'EVIDENCE_FAILED',
  WRONG_TARGET_PATH: 'WRONG_TARGET_PATH',
};

// ── Claim-cycle helpers ────────────────────────────────────────────────────

/** Pull file-path-like tokens out of free text. Handles POSIX paths
 *  (dir/name.ext), Windows drive paths (C:\dir\name.ext), and bare
 *  filenames with common extensions (x.txt). */
function extractPaths(text) {
  const t = String(text || '');
  const hits = [
    ...(t.match(/[A-Za-z]:(?:[\\/][^\s"']+)+/g) || []),
    ...(t.match(/(?:[\w.@-]+\/)+[\w.@-]+/g) || []),
    ...((t.match(/\b[\w.-]+\.(?:txt|md|json|js|ts|jsonl|yaml|yml|log|csv|html|css|tsx|jsx|env)\b/g) || [])
      .filter(p => !/(?:^|[/\\])[\w.@-]+\/+[\w.@-]/.test(p))),
  ];
  return [...new Set(hits.map(p => String(p).replace(/^\.\//, '')))];
}

function normPath(p) {
  return String(p || '').trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/[./]+$/, '');
}

/** A claimed path is satisfied by evidence whose target equals it or ends
 *  with it as a path suffix (e.g. repo-root prefix differences). */
function pathSatisfied(claimed, evPath) {
  const c = normPath(claimed), e = normPath(evPath);
  return c === e || e.endsWith('/' + c) || c.endsWith('/' + e);
}

// ── Shared assertion builder ───────────────────────────────────────────────

/**
 * Build an assertion record. Supplier form takes { action, expect, layer };
 * claim form takes a full claim object with a non-empty summary (malformed
 * claims throw loudly — an autopilot must never silently accept one).
 */
function assert(spec = {}) {
  const summary = spec && typeof spec === 'object' ? String(spec.summary || '').trim() : '';
  if (!spec || typeof spec !== 'object') throw new Error('assert() requires a spec object');
  if (!spec.action && !summary) throw new Error('assert() requires action or non-empty claim.summary');
  return {
    autopilotId: `ap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    action: spec.action || summary.slice(0, 60),
    summary: summary || null,
    expect: spec.expect || {},
    evidence: Array.isArray(spec.evidence) ? spec.evidence : [],
    status: STATUS.CLAIMED,
    asserted_at: new Date().toISOString(),
    layer: spec.layer || 'episodic',
    kind: spec.kind || 'tool_result',
    scope: spec.scope || {},
  };
}

// ── Supplier verification ─────────────────────────────────────────────────

/**
 * Verify a supplier receipt against an assertion. Pure — no side effects.
 * Returns { status, reasons[] } where status ∈ verified|disputed.
 */
function verify(assertion, receipt) {
  const reasons = [];
  const exp = (assertion && assertion.expect) || {};
  const r = receipt || {};

  if (exp.outcome) {
    const actual = classifyAttempt({ ok: r.ok, reason: r.reason, failureClass: r.failureClass, skipped: r.skipped, statusCode: r.statusCode });
    if (actual !== exp.outcome) reasons.push(`outcome ${actual} != expected ${exp.outcome}`);
  }
  if (typeof exp.ok === 'boolean' && !!r.ok !== exp.ok) {
    reasons.push(`ok=${!!r.ok} != expected ${exp.ok}`);
  }
  if (exp.statusCode && Number(r.statusCode) !== Number(exp.statusCode)) {
    reasons.push(`statusCode ${r.statusCode} != expected ${exp.statusCode}`);
  }
  if (exp.contains) {
    const hay = String(r.text || r.content || '');
    if (!hay.includes(exp.contains)) reasons.push(`reply missing "${exp.contains}"`);
  }
  if (exp.maxLatencyMs && Number(r.latency_ms) > Number(exp.maxLatencyMs)) {
    reasons.push(`latency ${r.latency_ms}ms > budget ${exp.maxLatencyMs}ms`);
  }

  return { status: reasons.length ? STATUS.DISPUTED : STATUS.VERIFIED, reasons };
}

// ── Claim verification ────────────────────────────────────────────────────

/**
 * Verify a claim against its attached evidence. Pure function — no side effects.
 * Returns { status, issues:[{code,detail}] } — empty issues means verified.
 */
function verifyClaim(assertion, context = {}) {
  const issues = [];
  const evidence = Array.isArray(assertion && assertion.evidence) ? assertion.evidence : [];

  if (!evidence.length) {
    issues.push({ code: ISSUE_CODES.NO_EVIDENCE, detail: 'claim carries no tool receipts' });
    return { status: STATUS.HELD, issues };
  }

  for (const ev of evidence) {
    if (!ev || typeof ev !== 'object') {
      issues.push({ code: ISSUE_CODES.EVIDENCE_FAILED, detail: `malformed evidence entry: ${JSON.stringify(ev)}` });
      continue;
    }
    if (ev.result && typeof ev.result === 'object' && ev.result.ok === false) {
      issues.push({ code: ISSUE_CODES.EVIDENCE_FAILED, detail: `tool ${ev.tool || '?'} reported failure` });
    }
    if (ev.failureClass) {
      const cls = classifyAttempt({ ok: false, reason: ev.reason, failureClass: ev.failureClass });
      issues.push({ code: ISSUE_CODES.EVIDENCE_FAILED, detail: `${ev.tool || '?'} ${cls}` });
    }
  }

  // Cross-check: every path the claim names must be targeted by some receipt.
  const claimedPaths = [
    ...new Set([
      ...extractPaths(assertion && assertion.summary),
      ...extractPaths(context && context.prompt),
    ]),
  ];
  const evPaths = evidence
    .map(e => (e && typeof e === 'object' && e.args && (e.args.path || e.args.file || e.args.target)) || null)
    .filter(Boolean);
  for (const cp of claimedPaths) {
    if (!evPaths.some(ep => pathSatisfied(cp, ep))) {
      issues.push({
        code: ISSUE_CODES.WRONG_TARGET_PATH,
        detail: `claim references "${cp}" but evidence targets ${JSON.stringify(evPaths)}`,
      });
    }
  }

  return { status: issues.length ? STATUS.HELD : STATUS.VERIFIED, issues };
}

/**
 * Back-compat dispatcher: verify(assertion, receipt) keeps its supplier-
 * receipt signature; claim-shaped input ({summary, evidence}) routes to
 * verifyClaim(). Both are exported.
 */
// (supplier verifier above IS named verify; dispatcher below replaces export)

// ── Cycle runners ─────────────────────────────────────────────────────────

/**
 * Run one SUPPLIER autopilot cycle around a callable.
 *
 *   const result = await runSupplier({
 *     action: 'xiaozhi.handshake',
 *     expect: { ok: true },
 *     run: async () => doHandshake(),        // returns receipt-shaped value
 *     onVerified: (receipt) => applyState(), // mutation gate — only on verified
 *   });
 *
 * result = { assertion, receipt, verdict:{status,reasons}, mutated:boolean }
 */
async function runSupplier(cycle = {}) {
  const assertion = assert({ action: cycle.action, expect: cycle.expect, layer: cycle.layer });

  let receipt;
  const t0 = Date.now();
  try {
    const out = await (typeof cycle.run === 'function' ? cycle.run() : null);
    receipt = (out && typeof out === 'object') ? out : { ok: out !== null && out !== undefined && out !== false, text: out == null ? null : String(out) };
  } catch (e) {
    receipt = { ok: false, reason: String((e && e.message) || e), failureClass: e && e.failureClass };
  }
  receipt.latency_ms = Date.now() - t0;

  const verdict = verify(assertion, receipt);
  let mutated = false;
  if (verdict.status === STATUS.VERIFIED && typeof cycle.onVerified === 'function') {
    try { await cycle.onVerified(receipt); mutated = true; } catch (e) { verdict.reasons.push(`onVerified threw: ${(e && e.message) || e}`); verdict.status = STATUS.DISPUTED; }
  }

  persistCycle(assertion.layer, 'autopilot_cycle',
    `${verdict.status}: ${assertion.action} (${receipt.latency_ms}ms)${verdict.reasons.length ? ' — ' + verdict.reasons.join('; ') : ''}`,
    cycle.scope || {});

  return { assertion, receipt, verdict, mutated };
}

/**
 * Run one CLAIM autopilot cycle.
 *
 *   const r = AP.run(
 *     { summary: 'Created file x.txt',                       // the ASSERTION
 *       evidence: [{ tool:'write_file', args:{path:'x.txt'}, result:{ok:true} }] },
 *     { prompt: 'Create file x.txt' });                      // operator ask
 *
 * r = { assertion, result:{committed, reason, issues}, verification:{status,issues} }
 */
function runClaim(claim = {}, context = {}) {
  let assertion;
  try {
    assertion = assert(claim);
  } catch (e) {
    const issue = [{ code: 'INVALID_CLAIM', detail: e.message }];
    return {
      assertion: null,
      result: { committed: false, reason: 'invalid-claim', issues: issue },
      verification: { status: STATUS.HELD, issues: issue },
    };
  }

  const verification = verifyClaim(assertion, context);
  const committed = verification.status === STATUS.VERIFIED;

  if (committed) {
    persistCycle(assertion.layer, assertion.kind,
      `[status:verified] ${assertion.summary} — evidence: ` +
      assertion.evidence.map(e => `${(e && e.tool) || '?'}(${(e && e.args && e.args.path) || ''})`).join(', '),
      assertion.scope);
  } else {
    persistCycle(assertion.layer, 'autopilot_hold', JSON.stringify({
      autopilot_hold: true,
      status: 'held',
      summary: assertion.summary,
      issues: verification.issues,
    }), assertion.scope);
  }

  return {
    assertion,
    result: {
      committed,
      reason: committed ? 'committed' : 'verification-failed',
      issues: verification.issues,
    },
    verification,
  };
}

/** Best-effort persistence to the memory spine — never blocks, never throws. */
function persistCycle(layer, kind, content, scope) {
  if (STORE && typeof STORE.record === 'function') {
    try { STORE.record({ layer, kind, content, scope }); } catch (_) {}
  }
}

/**
 * Polymorphic entrypoint:
 *   claim-shaped input ({summary,...})            → runClaim
 *   supplier-shaped input ({action, expect, run}) → runSupplier
 */
function run(a = {}, b = {}) {
  if (a && typeof a.run === 'function') return runSupplier(a);
  return runClaim(a, b);
}

/** Polymorphic verify: claim-shaped input → verifyClaim, else supplier. */
function dispatchVerify(a, b) {
  if (a && (a.summary || Array.isArray(a.evidence))) return verifyClaim(a, b || {});
  return verify(a, b);
}

module.exports = { assert, verify: dispatchVerify, verifySupplier: verify, verifyClaim, run, runSupplier, runClaim, STATUS, ISSUE_CODES };
