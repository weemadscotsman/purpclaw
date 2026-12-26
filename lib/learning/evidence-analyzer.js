'use strict';

/**
 * lib/learning/evidence-analyzer.js — Evidence Analyzer
 *
 * Takes distilled events + receipts, finds patterns.
 * Produces structured analysis with evidence quotes.
 *
 * Evidence strength tiers:
 *   TIER_3  transcript + tool receipt + verification pass   ← Purp-only
 *   TIER_2  transcript + tool receipt                      ← standard
 *   TIER_1  transcript only                                ← weak, needs corroboration
 */

const path = require('path');
const fs = require('fs');

// ── Evidence strength tiers ───────────────────────────────────────────────────

const TIER = {
  TIER_3: 3, // transcript + receipt + verification
  TIER_2: 2, // transcript + receipt
  TIER_1: 1, // transcript only
};

/**
 * Classify evidence strength for a given event.
 */
function classifyEvidence(event) {
  if (!event) return { tier: 0, score: 0, reasons: [] };
  const reasons = [];
  let score = 0;
  let tier = 'NONE';

  if (event.type === 'tool_call') {
    if (event.receipt && event.receipt.status) {
      score += 2;
      reasons.push('receipt:' + event.receipt.status);
      if (event.receipt.status.includes('VERIFIED') || event.receipt.status.includes('PASS')) {
        score += 1;
        reasons.push('verified');
        tier = 'TIER_3';
      } else {
        tier = 'TIER_2';
      }
    }
    if (event.error) {
      score -= 1;
      reasons.push('error:' + String(event.error).slice(0, 50));
    }
    if (event.transcript) {
      score += 1;
      reasons.push('has_transcript');
      if (tier === 'NONE') tier = 'TIER_1';
    }
  } else if (event.type === 'assistant_message') {
    score += 0.5;
    reasons.push('assistant_message');
    tier = 'TIER_1';
  }

  return { tier, score: Math.max(0, score), reasons };
}

// ── Pattern analysis ─────────────────────────────────────────────────────────

const FAILURE_SIGNALS = [
  { pattern: /timeout|timed out/i, signal: 'TIMEOUT', severity: 0.7 },
  { pattern: /error|failed|exception/i, signal: 'ERROR', severity: 0.6 },
  { pattern: /empty|zero results|null/i, signal: 'EMPTY_RESULT', severity: 0.4 },
  { pattern: /retry|retrying|attempt \d+/i, signal: 'RETRY_LOOP', severity: 0.5 },
  { pattern: /ignored|skipped|did not run/i, signal: 'IGNORED', severity: 0.6 },
  { pattern: /not found|no such file|enoent/i, signal: 'NOT_FOUND', severity: 0.7 },
  { pattern: /permission denied|access denied/i, signal: 'PERMISSION', severity: 0.8 },
  { pattern: /rate limit|429|too many requests/i, signal: 'RATE_LIMIT', severity: 0.7 },
  { pattern: /unauthorized|401|403/i, signal: 'AUTH_FAILURE', severity: 0.8 },
  { pattern: /browser.*fail|chrome.*crash|puppeteer.*error/i, signal: 'BROWSER_FAIL', severity: 0.8 },
];

const SUCCESS_SIGNALS = [
  { pattern: /✓|success|passed|verified|complete/i, signal: 'SUCCESS', weight: 0.8 },
  { pattern: /receipt.*mint|rcpt_/i, signal: 'RECEIPT_MINTED', weight: 0.9 },
  { pattern: /tool.*ok|tool.*pass/i, signal: 'TOOL_OK', weight: 0.7 },
];

/**
 * Analyze a batch of distilled events from multiple sessions.
 * Returns pattern analysis with evidence.
 */
function analyzeEvents(sessionEvents) {
  const findings = [];
  const toolFailureCounts = {};
  const toolSuccessCounts = {};
  const errorPatterns = {};
  const repeatedGaps = {};

  for (const session of sessionEvents) {
    const events = session.events || [];
    for (const event of events) {
      if (event.type !== 'tool_call') continue;

      const tool = event.tool;
      if (!toolFailureCounts[tool]) { toolFailureCounts[tool] = 0; toolSuccessCounts[tool] = 0; }

      const evidence = classifyEvidence(event);

      // Detect failure
      const isFailure = event.error || (event.outcome && String(event.outcome).toLowerCase().includes('fail'));
      const isSuccess = !isFailure && event.outcome;

      if (isFailure) {
        toolFailureCounts[tool] = (toolFailureCounts[tool] || 0) + 1;
        const signal = FAILURE_SIGNALS.find(s => s.pattern.test(event.error || event.outcome || ''));

        if (!errorPatterns[tool]) errorPatterns[tool] = {};
        const ep = event.error || 'unknown_error';
        if (!errorPatterns[tool][ep]) errorPatterns[tool][ep] = { count: 0, sessions: new Set(), evidence: [] };
        errorPatterns[tool][ep].count++;
        errorPatterns[tool][ep].sessions.add(session.sessionId);
        if (errorPatterns[tool][ep].evidence.length < 3) {
          errorPatterns[tool][ep].evidence.push({
            sessionId: session.sessionId,
            error: event.error,
            outcome: String(event.outcome || '').slice(0, 200),
            tier: evidence.tier,
          });
        }
      }

      if (isSuccess) {
        toolSuccessCounts[tool] = (toolSuccessCounts[tool] || 0) + 1;
      }
    }
  }

  // Build findings
  for (const [tool, errors] of Object.entries(errorPatterns)) {
    for (const [error, data] of Object.entries(errors)) {
      if (data.count < 2) continue;  // need repeated evidence
      const sessions = Array.from(data.sessions);
      findings.push({
        type: 'TOOL_FAILURE',
        tool,
        error,
        count: data.count,
        sessions,
        evidence: data.evidence,
        severity: Math.min(1, data.count / 5),
        tier: Math.max(...data.evidence.map(e => TIER[e.tier] || 0)),
        recommendation: `analyze_${tool}_${error.slice(0, 30).replace(/\s/g, '_')}`,
      });
    }
  }

  // Sort by severity × evidence tier
  findings.sort((a, b) => (b.severity * b.tier) - (a.severity * a.tier));

  return {
    findings,
    toolStats: Object.entries({ ...toolFailureCounts, ...toolSuccessCounts }).map(([tool, failures]) => ({
      tool,
      failures,
      successes: toolSuccessCounts[tool] || 0,
      total: (toolFailureCounts[tool] || 0) + (toolSuccessCounts[tool] || 0),
      failureRate: ((toolFailureCounts[tool] || 0) / ((toolFailureCounts[tool] || 0) + (toolSuccessCounts[tool] || 0))) || 0,
    })),
    analyzedAt: Date.now(),
    sessionCount: sessionEvents.length,
  };
}

// ── Gap detection ─────────────────────────────────────────────────────────────

/**
 * Detect gaps from analysis findings.
 * Maps findings to gap patterns for the ledger.
 */
function findingsToGaps(findings, sessionEvents) {
  const gaps = [];

  for (const finding of findings) {
    if (finding.type !== 'TOOL_FAILURE') continue;
    if (finding.count < 2) continue;

    // Build a clean gap pattern description
    const pattern = `${finding.tool} failed with: ${finding.error}`.slice(0, 120);
    const evidence = finding.evidence[0] || {};

    gaps.push({
      pattern,
      tool: finding.tool,
      sessionId: evidence.sessionId || null,
      transcript: evidence.outcome || null,
      error: finding.error,
      receiptId: evidence.receiptId || null,
      severity: finding.severity,
      corroborationCount: finding.sessions.length,
    });
  }

  return gaps;
}

// ── Proposal generation data ───────────────────────────────────────────────────

/**
 * Generate structured learning data from analysis.
 * Ready for proposal engine.
 */
function buildLearningData(analysis, gaps, opts = {}) {
  const { maxProposals = 5 } = opts;

  const proposals = [];

  // High-severity findings become proposals
  for (const finding of analysis.findings.slice(0, maxProposals)) {
    if (finding.type !== 'TOOL_FAILURE') continue;
    proposals.push({
      type: 'tool_strategy',
      tool: finding.tool,
      error: finding.error,
      severity: finding.severity,
      tier: finding.tier,
      evidenceCount: finding.count,
      sessions: finding.sessions,
      recommendation: `Consider alternative strategy or provider for ${finding.tool} when encountering ${finding.error}.`,
    });
  }

  return {
    analyzedAt: analysis.analyzedAt,
    sessionCount: analysis.sessionCount,
    totalFindings: analysis.findings.length,
    proposals,
    gaps,
    toolStats: analysis.toolStats,
  };
}

// ── Safe logger ─────────────────────────────────────────────────────────────

const LOG = path.join(__dirname, '..', '..', 'var', 'learning-evidence-analyzer.log');
function safeLog(tag, msg) {
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] [${tag}] ${msg}\n`, 'utf8');
  } catch (_) {}
}

module.exports = {
  analyzeEvents,
  findingsToGaps,
  buildLearningData,
  classifyEvidence,
  TIER,
  FAILURE_SIGNALS,
  SUCCESS_SIGNALS,
};
