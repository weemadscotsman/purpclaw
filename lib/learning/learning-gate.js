'use strict';

/**
 * lib/learning/learning-gate.js — Verified Learning Gate
 *
 * The S3 gate: Snapshot → Staged → Snapshotted → Studied
 *
 * LEARNING ≠ LOGGING
 * A memory write only becomes durable learning when subsequent
 * evidence shows the intervention actually improved performance.
 *
 * This module owns the human-approval phase.
 * After approval:
 *   1. Snapshot state before change
 *   2. Apply change
 *   3. Observe future runs
 *   4. Measure against baseline
 *   5. Promote or revert
 */

const fs = require('fs');
const path = require('path');

const SNAPSHOT_DIR = path.join(__dirname, '..', '..', 'data', 'learning', 'snapshots');
const LOG_FILE = path.join(__dirname, '..', '..', 'var', 'learning-gate.log');

function ensureDir() {
  if (!fs.existsSync(SNAPSHOT_DIR)) fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
}

/**
 * Take a snapshot of current system state before applying a change.
 * Covers: skill files, soul registry, capability registry.
 */
function snapshot(label, metadata = {}) {
  ensureDir();
  const snapId = `snap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const snap = {
    id: snapId,
    label,
    metadata,
    createdAt: Date.now(),
    files: {},
  };

  // Snapshot relevant files
  const filesToTrack = [
    'data/registries/registry/souls.json',
    'data/registries/registry/skills_registry.json',
    'lib/capability-registry.js',
  ];

  for (const relPath of filesToTrack) {
    const fullPath = path.join(__dirname, '..', '..', relPath);
    if (fs.existsSync(fullPath)) {
      try {
        snap.files[relPath] = fs.readFileSync(fullPath, 'utf8');
      } catch (_) {}
    }
  }

  const snapPath = path.join(SNAPSHOT_DIR, `${snapId}.json`);
  fs.writeFileSync(snapPath, JSON.stringify(snap, null, 2), 'utf8');
  safeLog('GATE', `snapshot created: ${snapId} — ${label}`);
  return snapId;
}

/**
 * Apply an approved proposal.
 * 1. Take a pre-change snapshot
 * 2. Apply the staged change
 * 3. Record the application
 */
async function apply(proposal, context = {}) {
  ensureDir();
  const snapId = snapshot(`pre_apply_${proposal.id}`, { proposalId: proposal.id, type: proposal.type });

  const applied = {
    proposalId: proposal.id,
    type: proposal.type,
    appliedAt: Date.now(),
    snapshotId: snapId,
    actions: [],
    outcome: null,
  };

  for (const action of (proposal.actions || [])) {
    const result = await applyAction(action, proposal);
    applied.actions.push(result);
  }

  // Record application
  const appliedPath = path.join(SNAPSHOT_DIR, `applied_${proposal.id}.json`);
  fs.writeFileSync(appliedPath, JSON.stringify(applied, null, 2), 'utf8');

  safeLog('GATE', `applied proposal: ${proposal.id} — ${proposal.type}`);
  return applied;
}

/**
 * Apply a single action from an approved proposal.
 */
async function applyAction(action, proposal) {
  try {
    if (action.target === 'skill' && action.action === 'append_instruction') {
      return await appendSkillInstruction(action);
    }
    if (action.target === 'runtime' && action.action === 'add_provider_fallback') {
      return addProviderFallback(action);
    }
    if (action.target === 'skill_registry' && action.action === 'propose_skill') {
      return proposeSkill(action);
    }
    return { ok: false, error: 'unknown action', action };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function appendSkillInstruction(action) {
  // Append instruction to skill file
  const skillsDir = path.join(__dirname, '..', '..', 'skills');
  const skillDir = path.join(skillsDir, action.skill);

  if (!fs.existsSync(skillDir)) {
    // Create minimal skill dir
    fs.mkdirSync(skillDir, { recursive: true });
  }

  const skillMdPath = path.join(skillDir, 'SKILL.md');
  let existing = '';
  if (fs.existsSync(skillMdPath)) {
    existing = fs.readFileSync(skillMdPath, 'utf8');
  }

  const newSection = `\n\n## Learned Instruction (auto-added)\n\n${action.instruction}\n\n> Reason: ${action.reason}\n`;
  fs.writeFileSync(skillMdPath, existing + newSection, 'utf8');

  safeLog('APPLY', `appended instruction to skill: ${action.skill}`);
  return { ok: true, skill: action.skill, action: 'append_instruction' };
}

function addProviderFallback(action) {
  // Add provider fallback to tool config
  const fallback = {
    tool: action.tool,
    fallbackProvider: action.fallbackProvider,
    condition: action.condition,
    addedAt: Date.now(),
  };
  // Write to a learning fallbacks config
  const fbPath = path.join(__dirname, '..', '..', 'data', 'learning', 'provider-fallbacks.json');
  let fallbacks = {};
  if (fs.existsSync(fbPath)) {
    try { fallbacks = JSON.parse(fs.readFileSync(fbPath, 'utf8')); } catch (_) {}
  }
  if (!fallbacks[action.tool]) fallbacks[action.tool] = [];
  fallbacks[action.tool].push(fallback);
  fs.writeFileSync(fbPath, JSON.stringify(fallbacks, null, 2), 'utf8');

  safeLog('APPLY', `added provider fallback for: ${action.tool}`);
  return { ok: true, tool: action.tool, action: 'add_provider_fallback' };
}

function proposeSkill(action) {
  // Write skill proposal to staging for human review
  const proposalsDir = path.join(__dirname, '..', '..', 'data', 'learning', 'skill-proposals');
  if (!fs.existsSync(proposalsDir)) fs.mkdirSync(proposalsDir, { recursive: true });

  const prop = {
    skillName: action.skillName,
    trigger: action.trigger,
    evidence: action.evidence,
    proposedAt: Date.now(),
    status: 'pending',
  };

  const propPath = path.join(proposalsDir, `${action.skillName}.json`);
  fs.writeFileSync(propPath, JSON.stringify(prop, null, 2), 'utf8');

  safeLog('APPLY', `proposed skill: ${action.skillName}`);
  return { ok: true, skillName: action.skillName, action: 'propose_skill' };
}

/**
 * Revert to a snapshot.
 */
function revert(snapId) {
  const snapPath = path.join(SNAPSHOT_DIR, `${snapId}.json`);
  if (!fs.existsSync(snapPath)) return { ok: false, error: 'snapshot not found' };

  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  const revertId = `revert_${Date.now()}`;

  // Snapshot current state before revert
  snapshot(`pre_revert_${revertId}`, { revertTarget: snapId });

  // Restore files
  for (const [relPath, content] of Object.entries(snap.files || {})) {
    const fullPath = path.join(__dirname, '..', '..', relPath);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }

  safeLog('GATE', `reverted to snapshot: ${snapId}`);
  return { ok: true, snapId, revertedFiles: Object.keys(snap.files || {}) };
}

/**
 * List all snapshots.
 */
function listSnapshots() {
  ensureDir();
  const files = fs.readdirSync(SNAPSHOT_DIR).filter(f => f.startsWith('snap_') && f.endsWith('.json'));
  const snaps = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, file), 'utf8'));
      snaps.push({
        id: data.id,
        label: data.label,
        createdAt: data.createdAt,
        fileCount: Object.keys(data.files || {}).length,
      });
    } catch (_) {}
  }
  return snaps.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Run the full S3 gate pipeline.
 *
 * RUN → receipts + transcript → collect → distill → analyze → gaps → fold → PROPOSE
 * → HUMAN APPROVE → snapshot → apply → observe future → measure → promote / revert
 */
async function runLearningCycle(opts = {}) {
  const { since = Date.now() - 7 * 24 * 60 * 60 * 1000, sources = ['purpclaw', 'hermes'] } = opts;

  safeLog('GATE', '=== Learning cycle started ===');

  // 1. Collect sessions
  const { collectSessions } = require('./collector');
  const sessions = await collectSessions(sources, { since, limit: 50 });
  safeLog('GATE', `collected ${sessions.length} sessions`);

  if (sessions.length === 0) {
    return { ok: true, sessions: 0, proposals: 0, message: 'No sessions found' };
  }

  // 2. Distill
  const { distillSession } = require('./collector');
  const distilled = sessions.map(s => ({ ...s, events: distillSession(s) }));

  // 3. Analyze
  const { analyzeEvents, findingsToGaps, buildLearningData } = require('./evidence-analyzer');
  const analysis = analyzeEvents(distilled);
  const gaps = findingsToGaps(analysis.findings, distilled);
  const learningData = buildLearningData(analysis, gaps);

  safeLog('GATE', `analyzed ${analysis.findings.length} findings from ${analysis.sessionCount} sessions`);

  // 4. Record gaps
  const { recordGap } = require('./gap-ledger');
  for (const gap of gaps) {
    recordGap(gap.sessionId, gap.pattern, {
      transcript: gap.transcript,
      tool: gap.tool,
      error: gap.error,
      receiptId: gap.receiptId,
    });
  }

  // 5. Fold
  const { getGapSummary } = require('./gap-ledger');
  const gapSummary = getGapSummary();
  const { fold } = require('./gradient-fold');
  const foldResult = fold(learningData, gapSummary);

  safeLog('GATE', `fold complete: ${foldResult.proposals.length} proposals staged`);
  return {
    ok: true,
    sessions: sessions.length,
    findings: analysis.findings.length,
    gapsRecorded: gaps.length,
    proposalsStaged: foldResult.proposals.length,
    tokenBudgetUsed: foldResult.tokenBudgetUsed,
    stagedProposals: foldResult.staged,
  };
}

function safeLog(tag, msg) {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [${tag}] ${msg}\n`, 'utf8');
  } catch (_) {}
}

module.exports = {
  snapshot,
  apply,
  revert,
  listSnapshots,
  runLearningCycle,
};
