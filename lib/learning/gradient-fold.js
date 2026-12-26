'use strict';

/**
 * lib/learning/gradient-fold.js — Gradient Fold
 *
 * Takes analysis data and folds it into learning proposals.
 * Limits normal learning to ~5 edits per pass (token budget discipline).
 * Stages edits instead of mutating real memory immediately.
 */

const path = require('path');
const fs = require('fs');

const STAGING_DIR = path.join(__dirname, '..', '..', 'data', 'learning', 'staging');
const LOG_FILE = path.join(__dirname, '..', '..', 'var', 'learning-gradient-fold.log');
const MAX_EDITS_PER_PASS = 5;

function ensureStagingDir() {
  if (!fs.existsSync(STAGING_DIR)) fs.mkdirSync(STAGING_DIR, { recursive: true });
}

/**
 * Fold learning data into staged proposals.
 *
 * @param {object} learningData - from evidence-analyzer.buildLearningData()
 * @param {object} gapSummary - from gap-ledger.getGapSummary()
 * @returns {object} { proposals: [], staged: [], tokenBudgetUsed: number }
 */
function fold(learningData, gapSummary) {
  ensureStagingDir();
  const proposals = [];
  const staged = [];
  let tokenBudgetUsed = 0;

  const BASELINE_COST_PER_PROPOSAL = 280;  // tokens to express one proposal

  // 1. Gap-driven proposals (highest priority)
  const openGaps = gapSummary.openGaps || [];
  for (const gap of openGaps.slice(0, 3)) {
    if (proposals.length >= MAX_EDITS_PER_PASS) break;
    const proposal = {
      id: `gap_${gap.key.replace(/\s+/g, '_').slice(0, 40)}_${Date.now()}`,
      type: 'gap_fix',
      priority: 'HIGH',
      gapKey: gap.key,
      pattern: gap.pattern,
      sessionCount: gap.sessions,
      openedAt: gap.openedAt,
      actions: [],
    };

    // Infer action from pattern
    const tool = gap.pattern?.match(/^(tool[\w_-]+)/)?.[1] || 'unknown';
    proposal.actions.push({
      target: 'skill',
      action: 'append_instruction',
      skill: tool,
      instruction: `When ${gap.pattern}, try alternative provider or strategy before retrying.`,
      reason: `${gap.sessions} independent sessions confirmed this failure.`,
    });

    proposals.push(proposal);
    tokenBudgetUsed += BASELINE_COST_PER_PROPOSAL;
    safeLog('FOLD', `staged gap proposal: ${proposal.id} for ${gap.pattern}`);
  }

  // 2. Tool failure proposals
  for (const finding of (learningData.proposals || []).slice(0, 3)) {
    if (proposals.length >= MAX_EDITS_PER_PASS) break;
    const proposal = {
      id: `tool_${finding.tool}_${Date.now()}`,
      type: 'tool_strategy',
      priority: finding.severity > 0.6 ? 'HIGH' : 'MEDIUM',
      tool: finding.tool,
      error: finding.error,
      severity: finding.severity,
      evidenceTier: finding.tier,
      evidenceCount: finding.count,
      actions: [],
    };

    // Build evidence summary for the proposal
    const evidenceQuote = finding.evidence?.[0]?.outcome || finding.error;
    proposal.evidenceSummary = String(evidenceQuote).slice(0, 200);

    proposal.actions.push({
      target: 'runtime',
      action: 'add_provider_fallback',
      tool: finding.tool,
      fallbackProvider: 'auto',  // let router decide
      condition: `error contains "${finding.error.slice(0, 40)}"`,
    });

    proposals.push(proposal);
    tokenBudgetUsed += BASELINE_COST_PER_PROPOSAL;
  }

  // 3. Skill extraction proposals
  // If a tool succeeded repeatedly with a specific pattern, extract it as a skill
  const highValueTools = (learningData.toolStats || [])
    .filter(t => t.failureRate < 0.3 && t.total > 3)
    .slice(0, 2);

  for (const tool of highValueTools) {
    if (proposals.length >= MAX_EDITS_PER_PASS) break;
    proposals.push({
      id: `extract_${tool.tool}_${Date.now()}`,
      type: 'skill_extraction',
      priority: 'LOW',
      tool: tool.tool,
      successRate: 1 - tool.failureRate,
      actions: [{
        target: 'skill_registry',
        action: 'propose_skill',
        skillName: `best-practice-${tool.tool}`,
        trigger: `When using ${tool.tool}, prefer this strategy.`,
        evidence: `${tool.successes} successes vs ${tool.failures} failures.`,
      }],
    });
    tokenBudgetUsed += BASELINE_COST_PER_PROPOSAL;
  }

  // Stage all proposals
  const stagedAt = Date.now();
  for (const proposal of proposals) {
    const stagedPath = path.join(STAGING_DIR, `${proposal.id}.json`);
    const stagedProposal = {
      ...proposal,
      stagedAt,
      status: 'pending_approval',
      tokenCost: BASELINE_COST_PER_PROPOSAL,
    };
    fs.writeFileSync(stagedPath, JSON.stringify(stagedProposal, null, 2), 'utf8');
    staged.push(stagedProposal);
  }

  safeLog('FOLD', `fold complete: ${proposals.length} proposals, ${tokenBudgetUsed} tokens used`);

  return {
    proposals,
    staged,
    tokenBudgetUsed,
    tokenBudgetLimit: MAX_EDITS_PER_PASS * BASELINE_COST_PER_PROPOSAL,
    withinBudget: tokenBudgetUsed <= MAX_EDITS_PER_PASS * BASELINE_COST_PER_PROPOSAL,
  };
}

/**
 * List all staged proposals awaiting approval.
 */
function listStaged() {
  ensureStagingDir();
  const files = fs.readdirSync(STAGING_DIR).filter(f => f.endsWith('.json'));
  const staged = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(STAGING_DIR, file), 'utf8'));
      if (data.status === 'pending_approval') staged.push(data);
    } catch (_) {}
  }
  return staged.sort((a, b) => (b.priority === 'HIGH') - (a.priority === 'HIGH') || b.stagedAt - a.stagedAt);
}

/**
 * Approve a staged proposal — moves to approved/ directory.
 */
function approveProposal(proposalId) {
  ensureStagingDir();
  const stagedPath = path.join(STAGING_DIR, `${proposalId}.json`);
  if (!fs.existsSync(stagedPath)) return { ok: false, error: 'proposal not found' };

  const proposal = JSON.parse(fs.readFileSync(stagedPath, 'utf8'));
  proposal.status = 'approved';
  proposal.approvedAt = Date.now();

  const approvedDir = path.join(STAGING_DIR, 'approved');
  if (!fs.existsSync(approvedDir)) fs.mkdirSync(approvedDir, { recursive: true });

  fs.writeFileSync(path.join(approvedDir, `${proposalId}.json`), JSON.stringify(proposal, null, 2), 'utf8');
  fs.unlinkSync(stagedPath);

  safeLog('FOLD', `APPROVED: ${proposalId}`);
  return { ok: true, proposal };
}

/**
 * Reject a staged proposal — moves to rejected/ directory with reason.
 */
function rejectProposal(proposalId, reason = '') {
  ensureStagingDir();
  const stagedPath = path.join(STAGING_DIR, `${proposalId}.json`);
  if (!fs.existsSync(stagedPath)) return { ok: false, error: 'proposal not found' };

  const proposal = JSON.parse(fs.readFileSync(stagedPath, 'utf8'));
  proposal.status = 'rejected';
  proposal.rejectedAt = Date.now();
  proposal.rejectionReason = reason;

  const rejectedDir = path.join(STAGING_DIR, 'rejected');
  if (!fs.existsSync(rejectedDir)) fs.mkdirSync(rejectedDir, { recursive: true });

  fs.writeFileSync(path.join(rejectedDir, `${proposalId}.json`), JSON.stringify(proposal, null, 2), 'utf8');
  fs.unlinkSync(stagedPath);

  // Record rejection so it doesn't keep returning without new evidence
  recordRejectedProposal(proposal);

  safeLog('FOLD', `REJECTED: ${proposalId} — ${reason}`);
  return { ok: true, proposal };
}

/**
 * Track rejected proposals so they don't recycle without new evidence.
 */
const REJECTED_FILE = path.join(STAGING_DIR, 'rejected-proposals.json');

function recordRejectedProposal(proposal) {
  let rejected = [];
  if (fs.existsSync(REJECTED_FILE)) {
    try { rejected = JSON.parse(fs.readFileSync(REJECTED_FILE, 'utf8')); } catch (_) {}
  }
  rejected.push({
    id: proposal.id,
    type: proposal.type,
    pattern: proposal.pattern || proposal.tool,
    rejectedAt: Date.now(),
    reason: proposal.rejectionReason,
  });
  fs.writeFileSync(REJECTED_FILE, JSON.stringify(rejected, null, 2), 'utf8');
}

function isRecentlyRejected(proposal) {
  if (!fs.existsSync(REJECTED_FILE)) return false;
  try {
    const rejected = JSON.parse(fs.readFileSync(REJECTED_FILE, 'utf8'));
    const recent = rejected.filter(r => Date.now() - r.rejectedAt < 7 * 24 * 60 * 60 * 1000);
    return recent.some(r => r.id === proposal.id || r.pattern === proposal.pattern);
  } catch (_) {
    return false;
  }
}

function safeLog(tag, msg) {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [${tag}] ${msg}\n`, 'utf8');
  } catch (_) {}
}

module.exports = {
  fold,
  listStaged,
  approveProposal,
  rejectProposal,
  isRecentlyRejected,
  MAX_EDITS_PER_PASS,
};
