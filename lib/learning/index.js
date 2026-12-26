'use strict';

/**
 * lib/learning/index.js — VerifiedLearningEngine
 *
 * PURPCLAW's evidence-driven learning subsystem.
 * Research donor: backpass (MIT license).
 *
 * LEARNING ≠ LOGGING
 * A memory write only becomes durable learning when subsequent
 * evidence shows the intervention actually improved performance.
 *
 * Pipeline:
 *   SessionCollector → Distiller → EvidenceAnalyzer → GapLedger → GradientFold → Proposal → HumanGate
 *
 * Evidence strength tiers (Purp-enhanced over backpass):
 *   TIER_3  transcript + tool receipt + verification pass   ← Purp-only
 *   TIER_2  transcript + tool receipt                      ← standard
 *   TIER_1  transcript only                                ← weak, needs corroboration
 *
 * S3 gate:
 *   PROPOSE → APPROVE → SNAPSHOT → APPLY → OBSERVE FUTURE RUNS → MEASURE → PROMOTE / REVERT
 */

const { collectSessions, distillSession, redact } = require('./collector');
const { analyzeEvents, findingsToGaps, buildLearningData } = require('./evidence-analyzer');
const { recordGap, recordResolution, getOpenGaps, getGapSummary } = require('./gap-ledger');
const { fold, listStaged, approveProposal, rejectProposal } = require('./gradient-fold');
const { snapshot, apply, revert, listSnapshots, runLearningCycle } = require('./learning-gate');

module.exports = {
  // Core pipeline
  collectSessions,
  distillSession,
  analyzeEvents,
  findingsToGaps,
  buildLearningData,

  // Gap management
  recordGap,
  recordResolution,
  getOpenGaps,
  getGapSummary,

  // Proposal lifecycle
  fold,
  listStaged,
  approveProposal,
  rejectProposal,

  // S3 gate
  snapshot,
  apply,
  revert,
  listSnapshots,
  runLearningCycle,

  // Convenience
  runLearningCycle,
};
