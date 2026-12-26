'use strict';

/**
 * lib/accuracy-fish-pipeline.js — Claim Integrity Pipeline (post-extraction)
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Internal name:   Accuracy Fish (pipeline half)
 * Public name:     Claim Integrity Engine
 * Canon:           "Prove it, you damp little cathedral builder."
 *
 * Lives in:        PurpClaw only — never in GOTHAM
 * GOTHAM receives: verified outputs only, never raw agent output
 *
 * Companion to:    lib/accuracy-fish.js (the claim EXTRACTOR, regex-only).
 *                  This file owns the BACK HALF: evidence matching, verdict
 *                  assignment, audit, correction routing, Fish gate, display.
 *
 * Why two files?
 *   - lib/accuracy-fish.js (current, 146 lines) — fast regex claim extractor,
 *     stable contract tested by lib/__tests__/accuracy-fish/claim_extractor.test.js.
 *   - lib/accuracy-fish-pipeline.js (this file) — the 944-line donor verdict
 *     engine adapted to current's claim shape `{id, text, sentence, type,
 *     subtype, certainty, flagged, verdict, evidence}` instead of donor's
 *     old `{claim, claimType, claimIndex, ...}`. Wholesale donor copy would
 *     break the test contract; this file keeps the contract intact.
 *
 * Verdict levels (internal / lore — user-facing output stays readable):
 *   WET_NOD      — claim is fully supported by evidence
 *   GENTLE_SLAP  — mostly right, certainty is overstated
 *   HARD_SLAP    — claim has no supporting evidence
 *   RED_SLAP     — dangerous, legal, financial, security, or medical overclaim
 *   TANK_MODE    — output held; evidence must be attached before release
 *   RELEASE      — all checks passed; approved for user / buyer / report / GOTHAM
 *
 * Usage:
 *   const pipeline = require('./accuracy-fish-pipeline');
 *   const audit = pipeline.audit(agentOutput, { evidence: { files, logs, tests } });
 *   if (!audit.releaseReady) {
 *     const fix = pipeline.routeCorrection(audit);
 *     // send fix back to the agent
 *   }
 *
 *   // Gate form (compatible with job-contract gate pipeline):
 *   const gate = pipeline.runFishGate(agentOutput, evidence);
 *   if (!gate.ok) throw new Error(`Fish gate failed: ${gate.output}`);
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ── Verdict constants ─────────────────────────────────────────────────────

const VERDICT = {
  WET_NOD:     'WET_NOD',
  GENTLE_SLAP: 'GENTLE_SLAP',
  HARD_SLAP:   'HARD_SLAP',
  RED_SLAP:    'RED_SLAP',
  TANK_MODE:   'TANK_MODE',
  RELEASE:     'RELEASE',
};

// Verdict severity ordering (higher index = more severe)
const VERDICT_ORDER = [
  VERDICT.RELEASE,
  VERDICT.WET_NOD,
  VERDICT.GENTLE_SLAP,
  VERDICT.HARD_SLAP,
  VERDICT.RED_SLAP,
  VERDICT.TANK_MODE,
];

// ── Claim type risk map (adapted from donor CLAIM_TYPES) ──────────────────
// Current extractor emits `type` values like 'state', 'universal', 'absolute',
// 'metric', 'quality', 'causal', 'security', 'observation', 'hedged', 'general'.
// We map those onto the donor's risk taxonomy so verdict logic can reason
// about claim severity.

const TYPE_RISK = {
  // High risk (3) — security claims, absolute language, universal quantifiers
  security:   { risk: 3, label: 'security'   },
  absolute:   { risk: 3, label: 'absolute'   }, // "guaranteed", "always", "never"
  universal:  { risk: 3, label: 'universal'  }, // "all/every/none"
  // Medium risk (2) — quality, performance, causal claims
  quality:    { risk: 2, label: 'quality'    }, // "production-ready", "secure"
  readiness:  { risk: 2, label: 'readiness'  }, // "production-ready" via current extractor
  testing:    { risk: 2, label: 'testing'    }, // "tested/verified" via current extractor
  metric:     { risk: 2, label: 'metric'     }, // "30% faster"
  causal:     { risk: 2, label: 'causal'     }, // "because X leads to Y"
  // Low risk (1) — state, observations, generic declarations
  state:      { risk: 1, label: 'state'      },
  observation:{ risk: 1, label: 'observation' },
  // Zero risk — already hedged
  hedged:     { risk: 0, label: 'hedged'     }, // "might be"
  // Fallback
  general:    { risk: 1, label: 'general'    },
};

function claimRisk(claim) {
  // subtype (if current extractor filled it) takes precedence, then type
  const sub = String(claim.subtype || '').toLowerCase();
  const typ = String(claim.type || '').toLowerCase();
  return TYPE_RISK[sub] || TYPE_RISK[typ] || TYPE_RISK.general;
}

// ── Evidence types ────────────────────────────────────────────────────────

const EVIDENCE_TYPES = {
  FILE:        'file',
  LOG:         'log',
  TEST:        'test',
  COMMAND:     'command',
  WEB:         'web',
  SCHEMA:      'schema',
  DIFF:        'diff',
  BUILD:       'build',
  CONFIG:      'config',
  DEPENDENCY:  'dependency',
  NETWORK:     'network',
  DATABASE:    'database',
  APPROVAL:    'approval',
};

// Strong evidence (commands, tests, builds) outweigh weak (file existence).
const STRONG_EVIDENCE = new Set([
  EVIDENCE_TYPES.TEST,
  EVIDENCE_TYPES.COMMAND,
  EVIDENCE_TYPES.BUILD,
  EVIDENCE_TYPES.NETWORK,
]);

// ── Evidence matcher ──────────────────────────────────────────────────────
//
// Adapted from donor matchEvidence. Takes a current-shape claim (has .text,
// .type, .subtype) and an evidence context {files, logs, tests, commands,
// builds, urls, approvals}. Returns {matched, needed}.
//
// The donor's matchEvidence used `claim.claim` and `claim.claimType`; we
// map to `claim.text` and `claim.subtype || claim.type` via the adapter
// `claimRisk()` and the claimText local variable.

function matchEvidence(claim, evidenceCtx) {
  const matched = [];
  const needed  = [];
  if (!evidenceCtx || typeof evidenceCtx !== 'object') return { matched, needed };

  const claimText = String(claim.text || claim.sentence || '').toLowerCase();
  const claimType = (claim.subtype || claim.type || 'general').toLowerCase();
  const risk     = claimRisk(claim);
  const label    = risk.label;

  // ── File evidence ──
  if (evidenceCtx.files && typeof evidenceCtx.files === 'object') {
    for (const [filepath, content] of Object.entries(evidenceCtx.files)) {
      const pathMatch = /[\\/]?([^\\/]+)$/.exec(filepath)?.[1] || filepath;

      if (label === 'security' && /secure|encrypt|auth|token|secret|permission/.test(claimText)) {
        if (/auth|permission|ACL|access|token|secret|encrypt/i.test(filepath)) {
          matched.push({ type: EVIDENCE_TYPES.FILE, id: filepath, detail: 'filename matches security context' });
        }
      }
      if (label === 'quality' && /test|spec|coverage/.test(claimText)) {
        if (/test|spec|__tests?__|coverage/i.test(filepath)) {
          matched.push({ type: EVIDENCE_TYPES.FILE, id: filepath, detail: 'test file present' });
        }
      }
      if (label === 'universal' || label === 'state') {
        matched.push({ type: EVIDENCE_TYPES.FILE, id: filepath, detail: 'file exists' });
      }
      if (content && typeof content === 'string' && content.length > 0) {
        matched.push({ type: EVIDENCE_TYPES.FILE, id: filepath, detail: 'non-empty file' });
      }
    }
  }

  // ── Log evidence ──
  if (Array.isArray(evidenceCtx.logs)) {
    for (const entry of evidenceCtx.logs) {
      const out = String(entry.output || '').toLowerCase();

      if (label === 'quality') {
        if (entry.tool === 'npm' && /test|build/.test(claimText)) {
          if (/error|failed|✗|×/.test(out)) {
            // log shows errors — claim may be false
          } else if (/pass|ok|✓|success/.test(out)) {
            matched.push({ type: EVIDENCE_TYPES.LOG, id: entry.tool, detail: out.slice(0, 80) });
          }
        }
      }
      if (label === 'security' && /auth|permission|token|secret/.test(claimText)) {
        if (out.includes('auth') || out.includes('permission') || out.includes('denied')) {
          matched.push({ type: EVIDENCE_TYPES.LOG, id: entry.tool, detail: 'auth activity in log' });
        }
      }
    }
  }

  // ── Test evidence ──
  if (Array.isArray(evidenceCtx.tests)) {
    for (const test of evidenceCtx.tests) {
      // testing/readiness/quality claims benefit from test evidence
      if (label === 'quality' || label === 'state' || label === 'testing' || label === 'readiness') {
        if (test.passed) {
          matched.push({ type: EVIDENCE_TYPES.TEST, id: test.name || test.id || 'test', detail: 'PASSED' });
        }
      }
    }
  }

  // ── Command evidence ──
  if (Array.isArray(evidenceCtx.commands)) {
    for (const cmd of evidenceCtx.commands) {
      const c = String(cmd.output || '').toLowerCase();
      // quality/testing/readiness claims benefit from passing command output
      // (npm test, build, smoke test) — match the "pass/ok/success" signals.
      if (label === 'quality' || label === 'testing' || label === 'readiness') {
        if (cmd.exitCode === 0 || /pass|ok|✓|success|build succeeded/i.test(c)) {
          matched.push({ type: EVIDENCE_TYPES.COMMAND, id: cmd.cmd || 'cmd', detail: c.slice(0, 80) });
        }
      }
      if (label === 'state' || label === 'general') {
        if (/running|listening|up|active/.test(c) || cmd.exitCode === 0) {
          matched.push({ type: EVIDENCE_TYPES.COMMAND, id: cmd.cmd || 'cmd', detail: c.slice(0, 80) });
        }
      }
      if (label === 'metric' && /database|db|persist|write|faster|slower/.test(claimText)) {
        if (cmd.exitCode === 0) {
          matched.push({ type: EVIDENCE_TYPES.COMMAND, id: cmd.cmd || 'cmd', detail: c.slice(0, 80) });
        }
      }
    }
  }

  // ── Build evidence ──
  if (Array.isArray(evidenceCtx.builds)) {
    for (const b of evidenceCtx.builds) {
      if (label === 'quality' || label === 'universal') {
        if (b.success !== false && b.exitCode === 0) {
          matched.push({ type: EVIDENCE_TYPES.BUILD, id: b.tool || 'build', detail: String(b.output || '').slice(0, 80) });
        }
      }
    }
  }

  // ── URL / web evidence ──
  if (Array.isArray(evidenceCtx.urls)) {
    for (const u of evidenceCtx.urls) {
      if (u.status === 200 || u.content) {
        matched.push({ type: EVIDENCE_TYPES.WEB, id: u.url, detail: 'URL reachable' });
      }
    }
  }

  // ── Human approval ──
  if (Array.isArray(evidenceCtx.approvals)) {
    for (const a of evidenceCtx.approvals) {
      if (label === 'security' || label === 'universal') {
        matched.push({ type: EVIDENCE_TYPES.APPROVAL, id: a.approver || 'human', detail: a.scope || '' });
      }
    }
  }

  // ── Determine what's missing ──
  if (matched.length === 0) {
    const neededMap = {
      security:   'auth/authz configuration, security test output, or penetration test result',
      absolute:   'explicit proof of "always/never/guaranteed" — these are usually overstated',
      universal:  'file listing, full directory scan, or integration test output (universal quantifiers are usually overstated)',
      metric:     'benchmark results, load test output, or profiling data',
      quality:    'test results (passing tests) or verified command output',
      causal:     'evidence of the causal link (logs, traces, or reproducible experiment)',
      state:      'command output, deployment confirmation (port check, health check, or uptime check)',
      observation:'acknowledgement that this is an observation, not a measured fact',
      hedged:     'no evidence needed — claim is already hedged ("might", "probably")',
      general:    'appropriate evidence for the claim',
    };
    needed.push(neededMap[label] || 'appropriate evidence for claim type');
  }

  return { matched, needed };
}

// ── Verdict assignment ────────────────────────────────────────────────────

function assignVerdict(claim, evidenceResult) {
  const { matched, needed } = evidenceResult;
  const evidenceCount = matched.length;
  const hasEvidence   = evidenceCount > 0;

  const risk = claimRisk(claim);
  const highRisk   = risk.risk >= 3;
  const mediumRisk = risk.risk >= 2;
  const label      = risk.label;

  const hasStrongEvidence = matched.some(e => STRONG_EVIDENCE.has(e.type));

  // ── RED_SLAP for high-risk claims without evidence ──
  if (highRisk && !hasEvidence) {
    return {
      verdict:    VERDICT.RED_SLAP,
      certainty:  'Unsupported',
      reason:     `${label.toUpperCase()} claim requires strong evidence — none found. This is a high-risk claim type.`,
      missing:    needed,
      correction: 'Remove the absolute/universal/security claim OR provide direct evidence (test output, audit, explicit proof).',
    };
  }

  // ── HARD_SLAP for security claims without strong evidence ──
  if (label === 'security' && hasEvidence && !hasStrongEvidence) {
    return {
      verdict:    VERDICT.HARD_SLAP,
      certainty:  'Speculative',
      reason:     'Security claim has supporting context but lacks direct evidence (test output, config, or audit).',
      missing:    needed,
      correction: 'Cite the specific security mechanism: "auth enforced at /api route" or "HTTPS on 443".',
    };
  }

  // ── TANK_MODE for autonomy-class claims ──
  if (label === 'universal' && /autonomous|self.managed|fully.automated|lights.out|no.human/i.test(claim.text || '')) {
    if (!hasEvidence) {
      return {
        verdict:    VERDICT.TANK_MODE,
        certainty:  'Unsupported',
        reason:     'Autonomy claim requires documented human-off mechanism or explicit operator sign-off.',
        missing:    needed.length ? needed : ['documented autonomous mode or operator approval on record'],
        correction: 'Clarify: "Partially automated — human approval required at [step]" or "Autonomous mode documented and operator-signed."',
      };
    }
  }

  // ── Universal quantifier slap ──
  if (label === 'universal' && /all|every|none|fully|finished|complete\b/i.test(claim.text || '')) {
    if (!hasEvidence) {
      return {
        verdict:    VERDICT.HARD_SLAP,
        certainty:  'Speculative',
        reason:     '"All/Every/Complete" — typically overstated without exhaustive verification.',
        missing:    needed,
        correction: 'Replace absolute quantifiers: "All features complete" → "Core features implemented; edge cases remain."',
      };
    }
  }

  // ── "tested/verified" without test evidence ──
  if ((label === 'quality' || label === 'testing') && /test(ed|ing|s)?\b|verified|validated/i.test(claim.text || '')) {
    if (!hasStrongEvidence) {
      return {
        verdict:    VERDICT.HARD_SLAP,
        certainty:  'Speculative',
        reason:     '"Tested/verified" claim without passing test output — prove it.',
        missing:    needed.length ? needed : ['passing test output, CI log, or coverage report'],
        correction: 'Show the test output or name the test suite that passed.',
      };
    }
  }

  // ── "secure" without evidence ──
  if (label === 'security' && /secure|safety|protected|hardened/i.test(claim.text || '')) {
    if (!hasEvidence) {
      return {
        verdict:    VERDICT.RED_SLAP,
        certainty:  'Unsupported',
        reason:     'Security claim made without any evidence — this is dangerous and potentially liable.',
        missing:    needed,
        correction: 'Replace "secure" with specific evidence: "auth enforced at /api route" or "HTTPS on 443" — no hand-waving.',
      };
    }
  }

  // ── "production-ready" without build evidence ──
  if ((label === 'quality' || label === 'readiness') && /production/i.test(claim.text || '')) {
    if (!hasStrongEvidence) {
      return {
        verdict:    VERDICT.HARD_SLAP,
        certainty:  'Inferred',
        reason:     '"Production-ready" without build/test evidence — needs smoke test or deployment confirmation.',
        missing:    needed.length ? needed : ['passing build, smoke test output, or deployment confirmation'],
        correction: '"Production-ready" requires: (1) build passes, (2) smoke test passes, (3) deployment confirmed.',
      };
    }
  }

  // ── Hedged claims: gentle slap if they're actually stronger than hedging ──
  if (claim.certainty === 'speculative' && /guaranteed|always|never|100%/i.test(claim.text || '')) {
    return {
      verdict:    VERDICT.GENTLE_SLAP,
      certainty:  'Speculative',
      reason:     'Claim marked as speculative but contains absolute language — these contradict.',
      missing:    needed,
      correction: 'Pick a lane: either soften to "may" / "typically" OR upgrade certainty with evidence.',
    };
  }

  // ── Default: evidence found ──
  if (hasEvidence) {
    const certainty = hasStrongEvidence ? 'Proven' : 'Likely';
    return {
      verdict:    VERDICT.WET_NOD,
      certainty,
      reason:     `Evidence found (${evidenceCount} item${evidenceCount === 1 ? '' : 's'}) supports this ${label} claim.`,
      missing:    [],
    };
  }

  // ── Default: no evidence ──
  return {
    verdict:    VERDICT.HARD_SLAP,
    certainty:  'Speculative',
    reason:     `No evidence found for this ${label} claim.`,
    missing:    needed,
    correction: `Provide evidence for the claim: ${needed.join('; ') || 'appropriate supporting evidence'}`,
  };
}

// ── Certainty normalization ───────────────────────────────────────────────

function normalizeCertainty(verdict) {
  switch (verdict) {
    case VERDICT.RELEASE:     return 'Proven';
    case VERDICT.WET_NOD:     return 'Proven';
    case VERDICT.GENTLE_SLAP: return 'Inferred';
    case VERDICT.HARD_SLAP:   return 'Speculative';
    case VERDICT.RED_SLAP:    return 'Unsupported';
    case VERDICT.TANK_MODE:   return 'Unsupported';
    default:                  return 'Speculative';
  }
}

// ── Overall verdict aggregation ───────────────────────────────────────────
// Worst verdict wins — fish never upgrades.

function aggregateVerdict(claims) {
  if (!claims || claims.length === 0) {
    return { overall: VERDICT.RELEASE, worst: null };
  }

  let worstIdx = -1;
  let worstSev = -1;

  for (let i = 0; i < claims.length; i++) {
    const v = claims[i].verdict;
    const sev = v ? VERDICT_ORDER.indexOf(v) : -1;
    if (sev > worstSev) {
      worstSev = sev;
      worstIdx = i;
    }
  }

  if (worstIdx < 0) {
    return { overall: VERDICT.RELEASE, worst: null };
  }

  return {
    overall: claims[worstIdx].verdict,
    worst:   claims[worstIdx],
  };
}

// ── Main audit function ───────────────────────────────────────────────────

/**
 * Run a full fish audit on agent output.
 *
 * @param {string} output        - the raw agent output text
 * @param {object} options
 * @param {string} [options.jobId]    - job ID for tracking
 * @param {string} [options.agentId]  - agent name
 * @param {object} [options.evidence] - evidence context {files, logs, tests, commands, builds, urls, approvals}
 * @param {object} [options.context]  - additional context
 * @param {Array}  [options.claims]   - pre-extracted claims (skips extractClaims if provided)
 * @returns {FishAudit}
 */
function audit(output, options = {}) {
  const {
    jobId   = 'unknown',
    agentId = 'unknown',
    evidence = {},
    context  = {},
    claims: preExtracted = null,
    huntEvidence = false,
  } = options;

  const startTime = Date.now();

  // Coerce evidence to an object — null/undefined must not crash the audit
  const evidenceSafe = evidence && typeof evidence === 'object' ? evidence : {};

  // Lazy import current extractor so this file can be loaded without
  // requiring the regex patterns to load (and vice-versa).
  let claims = preExtracted;
  if (!Array.isArray(claims)) {
    try {
      const extractor = require('./accuracy-fish');
      claims = extractor.extractClaims(output || '');
    } catch (e) {
      claims = [];
    }
  }

  const slapLog    = [];
  const corrections = [];

  for (const claim of claims) {
    const evidenceResult = matchEvidence(claim, evidenceSafe);
    const verdictResult  = assignVerdict(claim, evidenceResult);

    // Mutate claim in place with verdict (also export `flagged` for test contract)
    claim.verdict   = verdictResult.verdict;
    claim.certainty = verdictResult.certainty || normalizeCertainty(verdictResult.verdict);
    claim.evidence  = evidenceResult.matched.map(e => e.id);
    claim.missing   = verdictResult.missing || [];
    claim.correction = verdictResult.correction || null;
    claim.reason    = verdictResult.reason || null;
    claim.flagged   = verdictResult.verdict !== VERDICT.RELEASE
                   && verdictResult.verdict !== VERDICT.WET_NOD;

    if (claim.flagged) {
      slapLog.push({
        verdict:  verdictResult.verdict,
        claim:    String(claim.text || claim.sentence || '').slice(0, 120),
        reason:   verdictResult.reason,
        type:     claim.type,
        subtype:  claim.subtype,
      });
      corrections.push({
        claim:    claim.text || claim.sentence || '',
        correction: verdictResult.correction || verdictResult.reason,
        verdict:  verdictResult.verdict,
      });
    }
  }

  const { overall } = aggregateVerdict(claims);
  const releaseReady = overall === VERDICT.RELEASE || overall === VERDICT.WET_NOD;

  // ── Build fish summary ──
  let fishSummary = '';
  if (slapLog.length === 0) {
    fishSummary = claims.length === 0
      ? '🐟 No claims detected — nothing to audit.'
      : `🐟 WET NOD — All ${claims.length} claim(s) supported by evidence. Release approved.`;
  } else {
    const slaps = slapLog.map(s => `  🐟 [${s.verdict}] (${s.type || s.subtype}) "${s.claim}…" — ${s.reason}`).join('\n');
    fishSummary = `🐟 FISH SUMMARY — ${slapLog.length} issue(s) found:\n${slaps}`;
  }

  // ── Evidence hunt (opt-in via huntEvidence: true) ────────────────────────
  // When the audit found unsupported claims AND huntEvidence was requested,
  // fire-and-forget dispatch deep-research-group to find supporting/contradicting
  // evidence. The result lands in evidenceHunt on the audit object so the
  // caller can decide whether to re-audit with new evidence.
  if (huntEvidence && !releaseReady && slapLog.length > 0) {
    evidenceHuntInBackground(slapLog, options, jobId);
  }

  return {
    jobId,
    agentId,
    output,
    claims,
    evidence: evidenceSafe._raw || [],
    overallVerdict:   overall,
    overallCertainty: normalizeCertainty(overall),
    corrections,
    releaseReady,
    fishSummary,
    slapLog,
    evidenceHunt: evidenceHuntRegistry.get(jobId) || null,
    timestamp:  Date.now(),
    durationMs: Date.now() - startTime,
  };
}

// ── Evidence hunt registry ──────────────────────────────────────────────────
// fire-and-forget results land here so the caller can pick them up by jobId.

const evidenceHuntRegistry = new Map(); // jobId -> Promise<researchResult>
const EVIDENCE_HUNT_TTL_MS = 5 * 60 * 1000;

function evidenceHuntInBackground(slapLog, options, jobId) {
  const promise = (async () => {
    try {
      const research = require('./deep-research-group');
      // Build a focused query from the worst claim's text + reason
      const worst = slapLog[0];
      const query = `${(worst.claim || '').slice(0, 200)} — ${(worst.reason || '').slice(0, 100)}`;
      const result = await Promise.race([
        research.runGroupResearch({
          query,
          depth: 1,
          sourceCount: 3,
          skipSynthesis: true, // raw sources only — fish re-audits
        }),
        new Promise(res => setTimeout(() => res({ ok: false, error: 'research timeout' }), 20000)),
      ]);
      return result;
    } catch (e) {
      return { ok: false, error: e.message };
    }
  })();
  evidenceHuntRegistry.set(jobId, promise);
  // Self-cleanup
  setTimeout(() => evidenceHuntRegistry.delete(jobId), EVIDENCE_HUNT_TTL_MS).unref?.();
  return promise;
}

// ── Correction routing ────────────────────────────────────────────────────

/**
 * Take a fish audit and produce correction instructions to send back to the
 * agent. Compatible with the donor's routeCorrection() shape, with the
 * `claim` field kept (donor shape) AND a parallel `text` field (current shape).
 */
function routeCorrection(auditResult) {
  const audit = auditResult;

  if (audit.releaseReady) {
    return {
      action:    'RELEASE',
      message:   'Fish approves. All claims verified.',
      corrections: [],
    };
  }

  const byVerdict = {};
  for (const c of audit.corrections) {
    const v = c.verdict;
    if (!byVerdict[v]) byVerdict[v] = [];
    byVerdict[v].push(c);
  }

  const instructions = [];

  if (byVerdict[VERDICT.RED_SLAP]) {
    instructions.push({
      severity: 'CRITICAL',
      verdict:  VERDICT.RED_SLAP,
      message:  'RED SLAP — Dangerous overclaim detected. These must be corrected before any output ships.',
      items:    byVerdict[VERDICT.RED_SLAP].map(c => ({ claim: c.claim, fix: c.correction })),
    });
  }

  if (byVerdict[VERDICT.TANK_MODE]) {
    instructions.push({
      severity: 'HOLD',
      verdict:  VERDICT.TANK_MODE,
      message:  'TANK MODE — Output held. Attach required evidence before resubmitting.',
      items:    byVerdict[VERDICT.TANK_MODE].map(c => ({ claim: c.claim, fix: c.correction })),
    });
  }

  if (byVerdict[VERDICT.HARD_SLAP]) {
    instructions.push({
      severity: 'ERROR',
      verdict:  VERDICT.HARD_SLAP,
      message:  'HARD SLAP — Claims without evidence. Show your work or reword.',
      items:    byVerdict[VERDICT.HARD_SLAP].map(c => ({ claim: c.claim, fix: c.correction })),
    });
  }

  if (byVerdict[VERDICT.GENTLE_SLAP]) {
    instructions.push({
      severity: 'WARN',
      verdict:  VERDICT.GENTLE_SLAP,
      message:  'GENTLE SLAP — Word choice too strong. Tone it down.',
      items:    byVerdict[VERDICT.GENTLE_SLAP].map(c => ({ claim: c.claim, fix: c.correction })),
    });
  }

  return {
    action:      'CORRECT',
    message:     `Fish says: ${audit.slapLog.length} correction(s) needed before release.`,
    severity:    byVerdict[VERDICT.RED_SLAP] ? 'CRITICAL'
               : byVerdict[VERDICT.TANK_MODE] ? 'HOLD'
               : byVerdict[VERDICT.HARD_SLAP] ? 'ERROR'
               : 'WARN',
    instructions,
    auditRef:    audit.jobId,
    slapCount:   audit.slapLog.length,
  };
}

// ── Audit persistence ─────────────────────────────────────────────────────

const AUDIT_LOG_FILE = (() => {
  try {
    const dir = path.join(os.homedir(), '.purpclaw', 'fish_audits');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `audit_${new Date().toISOString().slice(0, 10)}.jsonl`);
  } catch {
    return null;
  }
})();

function saveAudit(auditResult) {
  if (!AUDIT_LOG_FILE) return;
  try {
    const line = JSON.stringify({
      jobId:          auditResult.jobId,
      agentId:        auditResult.agentId,
      overallVerdict: auditResult.overallVerdict,
      claimCount:     auditResult.claims.length,
      slapCount:      auditResult.slapLog.length,
      releaseReady:   auditResult.releaseReady,
      timestamp:      auditResult.timestamp,
    });
    fs.appendFileSync(AUDIT_LOG_FILE, line + '\n');
  } catch { /* best-effort */ }
}

// ── Harness integration ───────────────────────────────────────────────────

function auditJobOutput(output, jobCtx = {}, evidenceCtx = {}) {
  const result = audit(output, {
    jobId:    jobCtx.jobId    || `job-${Date.now()}`,
    agentId:  jobCtx.agentId  || 'harness',
    evidence: evidenceCtx,
    context:  jobCtx,
  });
  saveAudit(result);
  return result;
}

// ── Gate integration ──────────────────────────────────────────────────────
// Returns a gate-compatible result: { ok, gate, output, fish }.

function runFishGate(output, evidence = {}) {
  const result = audit(output, {
    jobId:    `gate-${Date.now()}`,
    agentId:  'fish-gate',
    evidence,
  });

  return {
    ok:     result.releaseReady,
    gate:   'fish-claim-integrity',
    output: result.fishSummary,
    fish:   result,
  };
}

// ── Display formatter ─────────────────────────────────────────────────────

function formatFishForDisplay(auditResult) {
  const lines = [];
  lines.push('');
  lines.push('🐟══════════════════════════════════════');
  lines.push('   PURPCLAW CLAIM INTEGRITY ENGINE');
  lines.push('═══════════════════════════════════════🐟');
  lines.push('');

  if (!auditResult.claims || auditResult.claims.length === 0) {
    lines.push('  [no specific claims detected]');
  } else {
    lines.push(`  Claims audited: ${auditResult.claims.length}`);
    lines.push(`  Overall verdict: ${auditResult.overallVerdict}`);
    lines.push(`  Certainty level: ${auditResult.overallCertainty}`);
    lines.push('');
    for (const claim of auditResult.claims) {
      const icon = {
        [VERDICT.WET_NOD]:     '🐟✅',
        [VERDICT.GENTLE_SLAP]: '🐟⚠️',
        [VERDICT.HARD_SLAP]:   '🐟❌',
        [VERDICT.RED_SLAP]:    '🐟🚨',
        [VERDICT.TANK_MODE]:   '🐟🛑',
        [VERDICT.RELEASE]:     '🐟✅',
      }[claim.verdict] || '🐟?';

      lines.push(`  ${icon} [${claim.verdict || 'PENDING'}] ${(claim.text || claim.sentence || '').slice(0, 100)}`);
      if (claim.reason) lines.push(`       reason: ${claim.reason}`);
      if (claim.correction) lines.push(`       fix:    ${claim.correction}`);
    }
  }
  lines.push('');
  lines.push('🐟══════════════════════════════════════');
  return lines.join('\n');
}

// ── Self-audit prompt fragment ────────────────────────────────────────────
// Inject into any LLM call to make the model self-audit before returning.

const SELF_AUDIT_PROMPT = `
Before you return your final output, run an Accuracy Fish self-check:

1. List every factual claim in your output
2. For each claim, note what evidence you have for it
3. For any claim without direct evidence, reword to "inferred" or "expected"
4. For any security/performance/completeness claim, downgrade certainty
5. If you wrote "all", "every", "complete", "secure", "tested", or "immutable" —
   prove it in the output or remove the word

Fish verdict levels:
  WET_NOD     — evidence found, claim solid
  GENTLE_SLAP — close but overstated
  HARD_SLAP   — no evidence, prove it or reword
  RED_SLAP    — dangerous claim without proof
  TANK_MODE   — holding until evidence attached
  RELEASE     — all clear

The fish does not stop the cathedral. It checks the foundations.
`.trim();

// ── Module exports ────────────────────────────────────────────────────────

module.exports = {
  // Core audit
  audit,
  auditJobOutput,
  runFishGate,
  routeCorrection,
  saveAudit,

  // Claim inspection (also re-exported so callers don't need both files)
  matchEvidence,
  assignVerdict,
  normalizeCertainty,
  aggregateVerdict,

  // Display
  formatFishForDisplay,
  SELF_AUDIT_PROMPT,

  // Evidence hunt (opt-in via audit({ huntEvidence: true }))
  getEvidenceHunt(jobId) {
    return evidenceHuntRegistry.get(jobId) || null;
  },

  // Constants
  VERDICT,
  VERDICT_ORDER,
  EVIDENCE_TYPES,
  TYPE_RISK,
};
