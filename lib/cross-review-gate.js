'use strict';

/**
 * lib/cross-review-gate.js
 * ══════════════════════════════════════════════════════
 * PurpClaw Cross-Provider Review Gate
 *
 * Per PURPCLAW_AUTONOMOUS_EXECUTION_CONTRACT.md §10:
 *   "For significant mutations, use a reviewer from another provider
 *    family when available. Reviewer does not gratuitously redesign
 *    correct work."
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md "Hard SDK invariants":
 *   "ONE operation ID survives retries. ONE checkpoint lineage survives
 *    provider changes. Driver changes do NOT restart the workflow.
 *    Provider changes do NOT restart the workflow."
 *
 * This module sits on top of lib/provider-parliament.js (which has pickReviewer)
 * and decides:
 *   1. WHEN to invoke a reviewer (significance heuristic)
 *   2. WHO reviews (cross-family reviewer, picked by Parliament)
 *   3. WHAT to do with the verdict (commit / reject / escalate)
 *
 * The gate is conservative by default: it should never block ordinary
 * work. It only fires for mutations that meet significance criteria.
 *
 * Usage:
 *   const gate = require('./lib/cross-review-gate');
 *   const decision = gate.shouldReview({ file: 'lib/auth/login.js', changeSize: 200 });
 *   // decision.shouldReview === true (security-critical file)
 *   // decision.reason === 'security-critical path'
 *   if (decision.shouldReview) {
 *     const reviewer = gate.pickReviewer({ executor: 'openai', parliament });
 *     const result = await gate.runReview({ mutation, executor, reviewer, llm });
 *     if (result.verdict === 'approve') commit;
 *     else if (result.verdict === 'reject') reject(result.feedback);
 *     else escalate(result.feedback);
 *   }
 */

// Significance thresholds — tuneable
const THRESHOLDS = {
  // File path patterns that are ALWAYS significant
  alwaysReviewPatterns: [
    /auth|security|crypto|secret|credential|password|token/i,
    /package\.json$/i,
    /\.env($|\.)/i,
    /migration/i,
    /schema/i,
    /constitution|manifest|contract/i,  // meta-files that change the law
  ],
  // File change size threshold (lines changed)
  minLinesChanged: 80,
  // Number of files changed in a single mutation
  minFilesChanged: 5,
  // Diff ratio — proportion of file rewritten
  minDiffRatio: 0.5,
};

// Verdict values
const VERDICTS = {
  APPROVE: 'approve',
  REJECT:  'reject',
  ESCALATE: 'escalate',  // Reviewer uncertain — escalate to human
};

/**
 * Decide whether a mutation warrants a cross-provider review.
 * @param {object} mutation
 * @param {string} [mutation.file]         Single file being changed
 * @param {string[]} [mutation.files]      All files being changed
 * @param {number} [mutation.linesChanged] Number of lines in the diff
 * @param {number} [mutation.totalLines]   Total lines in the file
 * @param {string} [mutation.description]  Optional human description
 * @returns {{ shouldReview: boolean, reason: string, severity: 'low'|'medium'|'high'|'critical' }}
 */
function shouldReview(mutation) {
  mutation = mutation || {};
  const reasons = [];
  let severity = 'low';

  // 1. Pattern-based: security-critical, meta-law, schema
  const files = mutation.files || (mutation.file ? [mutation.file] : []);
  for (const f of files) {
    for (const pattern of THRESHOLDS.alwaysReviewPatterns) {
      if (pattern.test(f)) {
        reasons.push(`path matches security-critical / meta-law pattern: ${f}`);
        severity = severityUp(severity, 'critical');
        break;
      }
    }
  }

  // 2. Size-based: large change
  if (typeof mutation.linesChanged === 'number' && mutation.linesChanged >= THRESHOLDS.minLinesChanged) {
    reasons.push(`large change: ${mutation.linesChanged} lines (>= ${THRESHOLDS.minLinesChanged})`);
    severity = severityUp(severity, mutation.linesChanged >= 200 ? 'high' : 'medium');
  }

  // 3. Many files at once
  if (files.length >= THRESHOLDS.minFilesChanged) {
    reasons.push(`many files in one mutation: ${files.length} (>= ${THRESHOLDS.minFilesChanged})`);
    severity = severityUp(severity, files.length >= 10 ? 'high' : 'medium');
  }

  // 4. High diff ratio
  if (typeof mutation.linesChanged === 'number' && typeof mutation.totalLines === 'number' && mutation.totalLines > 0) {
    const ratio = mutation.linesChanged / mutation.totalLines;
    if (ratio >= THRESHOLDS.minDiffRatio) {
      reasons.push(`high diff ratio: ${(ratio * 100).toFixed(0)}% of file rewritten`);
      severity = severityUp(severity, ratio >= 0.9 ? 'high' : 'medium');
    }
  }

  return {
    shouldReview: reasons.length > 0,
    reason: reasons.join('; ') || 'no significance criteria triggered',
    severity,
    reasons,
  };
}

function severityUp(current, incoming) {
  const order = ['low', 'medium', 'high', 'critical'];
  const ci = order.indexOf(current);
  const ii = order.indexOf(incoming);
  return order[Math.max(ci, ii)];
}

/**
 * Pick a cross-family reviewer for a given executor.
 * Delegates to the Parliament; this is a thin wrapper.
 */
function pickReviewer({ executor, parliament }) {
  if (!parliament) {
    try {
      parliament = require('./provider-parliament').ProviderParliament;
    } catch {
      parliament = null;
    }
  }
  if (!parliament) return null;
  const p = new parliament();
  return p.pickReviewer(executor);
}

/**
 * Parse a reviewer's response into a structured verdict.
 * Reviewers reply with text; this maps common patterns to verdicts.
 * @param {string} reviewerResponse
 * @returns {{ verdict: string, feedback: string, confidence: number }}
 */
function parseVerdict(reviewerResponse) {
  const text = (reviewerResponse || '').toLowerCase();
  const original = reviewerResponse || '';

  // Look for explicit verdict markers
  if (/\b(approve|approved|lgtm|good|correct|looks\s+good)\b/.test(text) && !/\b(reject|disagree|fail|wrong|broken)\b/.test(text)) {
    return { verdict: VERDICTS.APPROVE, feedback: original, confidence: 0.8 };
  }
  if (/\b(reject|rejected|disagree|wrong|broken|do\s+not\s+merge|blocked)\b/.test(text)) {
    return { verdict: VERDICTS.REJECT, feedback: original, confidence: 0.8 };
  }
  if (/\b(escalate|uncertain|unsure|need\s+human|consult|review\s+manually)\b/.test(text)) {
    return { verdict: VERDICTS.ESCALATE, feedback: original, confidence: 0.7 };
  }
  // Default: if the response is non-empty but doesn't match, treat as escalate
  return { verdict: VERDICTS.ESCALATE, feedback: original || 'no clear verdict from reviewer', confidence: 0.3 };
}

/**
 * Run a cross-provider review on a mutation.
 * Requires an LLM caller (anything with .complete(prompt)).
 * @param {object} opts
 * @param {string} opts.executor       The provider that did the work
 * @param {string} opts.reviewer       The cross-family reviewer
 * @param {string} opts.mutation       The mutation description / diff
 * @param {string} [opts.context]      Optional context about the goal
 * @param {object} opts.llm            LLM caller with .complete(prompt) -> string
 * @param {number} [opts.timeoutMs]    Reviewer timeout (default 30000)
 * @returns {Promise<{ verdict, feedback, confidence, provider, durationMs }>}
 */
async function runReview({ executor, reviewer, mutation, context, llm, timeoutMs }) {
  const startedAt = Date.now();
  if (!reviewer) {
    return {
      verdict: VERDICTS.ESCALATE,
      feedback: 'no cross-family reviewer available',
      confidence: 0,
      provider: null,
      durationMs: 0,
    };
  }
  if (!llm || typeof llm.complete !== 'function') {
    return {
      verdict: VERDICTS.ESCALATE,
      feedback: 'no LLM caller available',
      confidence: 0,
      provider: reviewer,
      durationMs: 0,
    };
  }

  const prompt = [
    'You are a cross-provider code reviewer.',
    `Your task: review the following mutation performed by provider "${executor}".`,
    `Approve if the change is correct and minimal. Reject if it has bugs, regressions, or gratuitous redesign.`,
    `If uncertain, say "ESCALATE" so a human can decide.`,
    '',
    'Begin your response with one of: APPROVE / REJECT / ESCALATE',
    'Then explain briefly (1-3 sentences).',
    '',
    context ? `Context: ${context}\n` : '',
    'Mutation:',
    mutation,
  ].filter(Boolean).join('\n');

  let response = '';
  let timer = null;
  try {
    const promise = Promise.resolve(llm.complete(prompt, { provider: reviewer }));
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('reviewer timeout')), timeoutMs || 30000);
    });
    const result = await Promise.race([promise, timeoutPromise]);
    response = typeof result === 'string' ? result : (result && result.content) || '';
  } catch (e) {
    if (timer) clearTimeout(timer);
    return {
      verdict: VERDICTS.ESCALATE,
      feedback: `reviewer error: ${e.message}`,
      confidence: 0,
      provider: reviewer,
      durationMs: Date.now() - startedAt,
    };
  }
  if (timer) clearTimeout(timer);

  const verdict = parseVerdict(response);
  return {
    ...verdict,
    provider: reviewer,
    durationMs: Date.now() - startedAt,
  };
}

module.exports = {
  THRESHOLDS,
  VERDICTS,
  shouldReview,
  pickReviewer,
  parseVerdict,
  runReview,
  severityUp,
};
