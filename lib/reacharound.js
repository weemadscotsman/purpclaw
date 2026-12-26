'use strict';
/**
 * lib/reacharound.js — PURPCLAW Reacharound Loop Engine
 * =====================================================
 *
 * Canonical law:
 *   "Intent persists until verified completion, explicit blockage, operator
 *    intervention, or demonstrated no-progress. Individual model calls, tool
 *    calls, agents, retries and context windows may end. The mission does not."
 *
 * The Reacharound runs after every meaningful execution step. It reads the
 * canonical execution state (not model prose), determines what evidence exists,
 * what still needs doing, and emits a verdict:
 *
 *   CONTINUE  — new evidence being generated, mission making progress
 *   REPLAN    — current approach not working, need strategic correction
 *   STOP      — success, blockage, stall, looping, or operator cancel
 *
 * The model is not asked "what should we do next?" — it receives the Reacharound
 * verdict plus the canonical state and decides next action from that foundation.
 *
 * Engineering translation of the Eddie definition:
 *   "Do some shit → turn around → scrape its own arse to see what shit it
 *    already did → work out what remains → do the next shit."
 *
 * Verdict reasons:
 *   CONTINUE  → 'progress', 'new_approach_found'
 *   REPLAN    → 'stalled', 'looping', 'approach_failed'
 *   STOP      → 'verified', 'blocked', 'operator_cancel', 'safety_stop',
 *                'max_turns', 'max_extensions', 'error'
 */

const DEFAULT_CONFIG = {
  // Progress
  STALL_TURN_THRESHOLD:   3,      // turns with no new evidence before stall signals
  STALL_PROGRESS_DELTA:   0.02,   // progressScore delta below this = "no progress"

  // Loop guard
  LOOP_TARGET_THRESHOLD:   3,      // same (target, action) this many times = looping
  LOOP_SEQ_COUNT:          3,      // identical seq fingerprint = exact repeat

  // Hard stops
  MAX_EXTENSIONS:          8,      // mirror of agent-loop MAX_EXTENSIONS (safety sync)
  MAX_TURNS_SOFT:          10,     // soft cap — extensions can exceed this
};

// ── Reacharound ----------------------------------------------------------------

class Reacharound {
  constructor(config = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    // Per-mission mutable state (lives in agent-loop's execution context,
    // not here — this class is stateless for testability)
  }

  /**
   * assess(executionState) → Reacharound verdict
   *
   * executionState shape:
   *   {
   *     turns:            Number,          // total turns used so far
   *     budgetExtensions: Number,          // adaptive extensions granted
   *     executionEvidence: Array<{ok, path, tool, kinds, result}>,
   *     toolSequence:     Array<{tool, ok, target?, args?}>,
   *     completionGateVerdict: {ok, issues} | null,
   *     lastProgressTurn: Number,         // turn number of last evidence advance (0 = none yet)
   *     lastEvidenceCount: Number,        // executionEvidence.length at last progress
   *     finalizationPending: Boolean,
   *     finalizationRetries: Number,
   *     error:            String | null,
   *     operatorCancelled: Boolean,
   *     maxTurns:         Number,           // nominal maxTurns (10)
   *     maxExtensions:   Number,           // MAX_EXTENSIONS from config
   *     // Loop guard — populated by caller from reacharound state
   *     loopCounts:       Map<targetKey, count>,  // target → repeat count
   *     seqCounts:        Map<seqFingerprint, count>, // identical-call count
   *     // Optional: success criteria for progress scoring
   *     successCriteria:  Array<String>,
   *     completedCriteria: Array<String>,
   *   }
   *
   * Returns:
   *   {
   *     verdict:  'CONTINUE' | 'REPLAN' | 'STOP',
   *     reason:  String,
   *     progressScore: Number (0-1),
   *     stallScore:    Number (0-1),
   *     nextObjective: String | null,  // null when STOP
   *     replanHint:     String | null,  // null unless verdict === 'REPLAN'
   *     loopDetected:   Boolean,
   *     stalled:         Boolean,
   *     turnsRemaining: Number | null,  // null when STOP
   *   }
   */
  assess(es) {
    const {
      turns = 0,
      budgetExtensions = 0,
      executionEvidence = [],
      toolSequence = [],
      completionGateVerdict = null,
      // agent-loop passes lastProgressTurn (turn number), not a timestamp.
      // This is intentional: _turnsSinceProgress uses arithmetic on turn numbers.
      lastProgressTurn = 0,
      lastEvidenceCount = 0,
      finalizationPending = false,
      finalizationRetries = 0,
      error = null,
      operatorCancelled = false,
      maxTurns = 10,
      maxExtensions = DEFAULT_CONFIG.MAX_EXTENSIONS,
      loopCounts = new Map(),
      seqCounts = new Map(),
      successCriteria = [],
      completedCriteria = [],
    } = es;

    // ── Safety / operator stops ──────────────────────────────────────────
    if (operatorCancelled) {
      return this._stop('operator_cancel', es, 'Operator cancelled mission');
    }
    if (error) {
      return this._stop('error', es, `Error during execution: ${error}`);
    }

    // ── Hard cap: max extensions ─────────────────────────────────────────
    if (budgetExtensions >= maxExtensions) {
      return this._stop('max_extensions', es,
        `Reached max adaptive extensions (${maxExtensions}) — hard stop`);
    }

    // ── Loop detection ──────────────────────────────────────────────────
    const { looping, loopTarget, loopCount } = this._detectLoop(loopCounts, seqCounts);
    if (looping) {
      return this._replan(es,
        `looping: "${loopTarget}" repeated ${loopCount}x — switching approach`,
        `Loop guard: target "${loopTarget}" exceeded ${this.cfg.LOOP_TARGET_THRESHOLD} repeats`);
    }

    // ── Completion gate: verified success ───────────────────────────────
    if (completionGateVerdict && completionGateVerdict.ok === true) {
      return this._stop('verified', es, 'Completion gate satisfied — mission verified');
    }

    // ── Finalization: completion held ───────────────────────────────────
    if (finalizationPending) {
      // The run is in the process of satisfying the completion gate.
      // Allow up to 2 finalization retries before STOP.
      if (finalizationRetries >= 2) {
        return this._stop('stalled', es,
          'Completion gate unresolved after retries — withheld');
      }
      // Otherwise keep going to give it more chances
      return this._continue(es, 'finalization_pending');
    }

    // ── Completion gate: failed / issues ────────────────────────────────
    if (completionGateVerdict && completionGateVerdict.ok === false) {
      // Completion held with unresolved issues = STOP (don't keep generating)
      const issueCount = (completionGateVerdict.issues || []).length;
      return this._stop('stalled', es,
        `Completion gate failed with ${issueCount} unresolved issue(s)`);
    }

    // ── Progress scoring ────────────────────────────────────────────────
    // "No evidence yet" in turns 1-3 is EXPLORING, not STALLED. The model is
    // still understanding the intent. Stall detection only fires when we've
    // had a real chance to produce evidence and didn't.
    // A recent mutation/install silences stall even when stallScore is high —
    // informational tools (observe only) can run but don't constitute progress.
    const isEarlyExploring = (turns <= 3) && executionEvidence.length === 0 && toolSequence.length === 0;
    const lastEntry = executionEvidence[executionEvidence.length - 1];
    const lastIsMutation = lastEntry && (lastEntry.kinds || []).some(k => k === 'mutation' || k === 'install');
    const { progressScore, stallScore, isStalled } = this._scoreProgress(es);
    const actuallyStalled = isStalled && !isEarlyExploring && !lastIsMutation;

    if (actuallyStalled) {
      return this._replan(es,
        `stalled: no meaningful progress in ${this._turnsSinceProgress(es)} turns`,
        `Stall signal: progressScore=${progressScore.toFixed(3)}, ` +
        `stallScore=${stallScore.toFixed(3)}, ` +
        `turns since progress=${this._turnsSinceProgress(es)}`);
    }

    // ── Progress = evidence of good state ────────────────────────────────
    // CONTINUE when we have active evidence the mission is doing real work.
    // toolSequence is raw history — it includes informational calls (svc_list,
    // drives, read, tasklist) which are reconnaissance, not mutations.
    // True progress = most recent executionEvidence entry carries a mutation/install
    // kind. 'observe' and 'speech' are not progress on their own.
    const hasLiveEvidence = executionEvidence.length > 0;
    const hasRecentMutation = lastEntry &&
      (lastEntry.kinds || []).some(k => k === 'mutation' || k === 'install');
    const criteriaMet = completedCriteria.length > 0;

    if (hasLiveEvidence || hasRecentMutation || criteriaMet) {
      return this._continue(es, 'progress');
    }

    // ── Early turns with no evidence yet ────────────────────────────────
    // Don't stall on turns 1-3 — the model may still be planning
    if (turns <= 3) {
      return this._continue(es, 'exploring');
    }

    // Turns 4+ with no evidence at all = likely prompt misunderstanding
    return this._replan(es,
      'no evidence generated in several turns — may need different approach',
      `Exploration stall: ${turns} turns, 0 tool results, 0 evidence. ` +
      `Last progress at turn ${es.lastProgressTurn || 'never'}.`);
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /** Score progress and stall. Returns {progressScore, stallScore, isStalled} */
  _scoreProgress(es) {
    const {
      executionEvidence = [],
      turns = 0,
      lastProgressTurn = 0,
      lastEvidenceCount = 0,
    } = es;

    // progressScore: 0-1, fraction of evidence slots filled
    // Each distinct successful mutation/tool call counts as one evidence unit.
    // Normalise against a generous ceiling of 20 meaningful steps.
    const EVIDENCE_CEILING = 20;
    const evidenceUnits = executionEvidence.filter(e => e && e.ok !== false).length;
    const progressScore = Math.min(1, evidenceUnits / EVIDENCE_CEILING);

    // stallScore: 0-1, how hard we're stuck
    // Driven by: turns since last progress, evidence plateau, repeat tool calls
    const turnsSince = this._turnsSinceProgress(es);
    const evidenceDelta = evidenceUnits - lastEvidenceCount;

    // Normalise stall signals to 0-1
    const stallFromTurns = Math.min(1, turnsSince / this.cfg.STALL_TURN_THRESHOLD);
    const stallFromPlateau = evidenceDelta < this.cfg.STALL_PROGRESS_DELTA ? 0.4 : 0;
    // Bonus stall if we are deep in the mission with no evidence
    const stallFromEmpty = (turns > 5 && evidenceUnits === 0) ? 0.3 : 0;
    const stallScore = Math.min(1, stallFromTurns + stallFromPlateau + stallFromEmpty);

    const isStalled = stallScore >= 0.7 ||
      (turnsSince >= this.cfg.STALL_TURN_THRESHOLD && evidenceDelta < 0.01);

    return { progressScore, stallScore, isStalled };
  }

  _turnsSinceProgress(es) {
    const turns = es.turns || 0;
    const last = es.lastProgressTurn || 0;
    // If lastProgressTurn === turns, evidence was generated THIS turn — no gap.
    if (last === turns) return 0;
    return turns - last;
  }

  /** Detect looping: same target + action repeated N times */
  _detectLoop(loopCounts, seqCounts) {
    for (const [target, count] of loopCounts) {
      if (count >= this.cfg.LOOP_TARGET_THRESHOLD) {
        return { looping: true, loopTarget: target, loopCount: count };
      }
    }
    for (const [seq, count] of seqCounts) {
      if (count >= this.cfg.LOOP_SEQ_COUNT) {
        return { looping: true, loopTarget: seq, loopCount: count };
      }
    }
    return { looping: false, loopTarget: null, loopCount: 0 };
  }

  _continue(es, reason) {
    const softBudget = es.maxTurns || 10;
    const turnsRemaining = Math.max(0, softBudget - (es.turns || 0));
    const nextObj = this._nextObjective(es);
    const { progressScore, stallScore } = this._scoreProgress(es);
    // Derive stalled from es (same logic as assess):
    const isEarlyExploring = (es.turns || 0) <= 3 &&
      (es.executionEvidence || []).length === 0 &&
      (es.toolSequence || []).length === 0;
    const actuallyStalled = stallScore >= 0.7 && !isEarlyExploring;
    return {
      verdict: 'CONTINUE',
      reason,
      progressScore,
      stallScore,
      nextObjective: nextObj,
      replanHint:    null,
      loopDetected:  false,
      stalled:       actuallyStalled,
      turnsRemaining,
    };
  }

  _replan(es, reason, hint) {
    const { progressScore, stallScore } = this._scoreProgress(es);
    return {
      verdict: 'REPLAN',
      reason,
      progressScore,
      stallScore,
      nextObjective: this._nextObjective(es),
      replanHint:    hint || reason,
      loopDetected:  reason.includes('looping'),
      stalled:       reason.includes('stalled'),
      turnsRemaining: null,
    };
  }

  _stop(reason, es, msg) {
    const { progressScore, stallScore } = this._scoreProgress(es);
    return {
      verdict: 'STOP',
      reason,
      progressScore,
      stallScore,
      nextObjective: null,
      replanHint:    null,
      loopDetected:  reason === 'looping',
      stalled:       reason.includes('stalled'),
      turnsRemaining: null,
    };
  }

  /**
   * Derive the next actionable objective from current execution state.
   * Returns a short string or null if nothing identifiable remains.
   */
  _nextObjective(es) {
    const { executionEvidence = [], toolSequence = [], successCriteria = [], completedCriteria = [] } = es;

    // Find first unmet success criterion
    const unmet = successCriteria.filter(c => !completedCriteria.includes(c));
    if (unmet.length > 0) return unmet[0];

    // Last failed tool → fix it
    const failed = [...toolSequence].reverse().find(t => t && t.ok === false);
    if (failed) return `resolve failed tool: ${failed.tool} on ${failed.target || 'unknown target'}`;

    // Last unmet verification → address it
    const unverified = executionEvidence.filter(e => e && e.kinds && e.kinds.includes('unverified'));
    if (unverified.length > 0) {
      return `verify: ${unverified[0].path || unverified[0].tool}`;
    }

    // Last tool call → follow up on it
    const last = toolSequence[toolSequence.length - 1];
    if (last) return `follow up: ${last.tool}${last.target ? ` on ${last.target}` : ''}`;

    return null;
  }

  /**
   * Build a Reacharound context block to inject into the model prompt.
   * Call this AFTER assess() and use the returned string as context.
   */
  static contextBlock(verdict, es) {
    const lines = [
      '## Reacharound Assessment',
      `verdict: ${verdict.verdict}`,
      `reason: ${verdict.reason}`,
      `progress: ${(verdict.progressScore * 100).toFixed(0)}%`,
      `stall: ${(verdict.stallScore * 100).toFixed(0)}%`,
    ];
    if (verdict.loopDetected) lines.push('⚠ LOOP DETECTED — change target or approach');
    if (verdict.stalled) lines.push('⚠ STALLED — strategic correction needed');
    if (verdict.nextObjective) lines.push(`next objective: ${verdict.nextObjective}`);
    if (verdict.replanHint) lines.push(`replan hint: ${verdict.replanHint}`);
    if (verdict.turnsRemaining !== null) lines.push(`turns remaining (soft cap): ${verdict.turnsRemaining}`);
    lines.push('');

    // Evidence summary
    const { executionEvidence = [], toolSequence = [] } = es;
    const successes = executionEvidence.filter(e => e && e.ok !== false);
    const failures = executionEvidence.filter(e => e && e.ok === false);
    lines.push(`evidence: ${successes.length} success, ${failures.length} failed`);
    lines.push(`tools executed: ${toolSequence.length}`);
    if (toolSequence.length > 0) {
      const last = toolSequence[toolSequence.length - 1];
      lines.push(`last tool: ${last.tool} → ${last.ok !== false ? 'ok' : 'FAIL'}`);
    }
    lines.push('');
    return lines.join('\n');
  }
}

module.exports = { Reacharound, DEFAULT_CONFIG };
