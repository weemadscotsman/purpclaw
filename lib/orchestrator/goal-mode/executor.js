'use strict';
/**
 * GoalExecutor — plan → execute → verify loop. Lease asserted before every step.
 */
const { assertOrchestrationLease, deriveRunLease, assertRunLeaseLive } = require('../lease-gate');
const { Budget, BudgetExhaustedError } = require('./budget');

class GoalExecutor {
  constructor({ planner, checkpointStore, executeCapability, llmChat, emit = () => {}, originLeaseLookup, goalSafeCapabilities, redact } = {}) {
    this.planner = planner;
    this.store = checkpointStore;
    this.executeCapability = executeCapability;
    this.llmChat = llmChat;
    this.emit = emit;
    this.originLeaseLookup = originLeaseLookup || null;
    this.goalSafeCapabilities = goalSafeCapabilities || null; // H2
    this.redact = redact || ((x) => x);                        // H9 hook must exist
  }

  async start(goalText, originLease, opts = {}) {
    if (!goalText || !String(goalText).trim()) throw Object.assign(new Error('empty goal'), { code: 'ORCH_INPUT_TOO_LARGE' });
    // H3: size gate BEFORE truncation so oversized goals never reach the planner/LLM.
    const { assertInputSize } = require('./planner');
    assertInputSize(String(goalText), opts.constraints || []);
    assertOrchestrationLease(originLease, 'START_GOAL');

    const rec = this.store.create(goalText, opts.constraints || [], opts.budget || null, originLease);
    const budget = new Budget(opts.budget || {});
    rec.budgetLimits = budget.limits;
    const runLease = deriveRunLease(originLease, 'goal', rec.goalId, { ttlMs: opts.ttlMs });
    this.emit('orch:start', { goalId: rec.goalId, kind: 'goal' });

    try {
      for (;;) {
        budget.checkWallClock();
        budget.consumeTurn();
        assertRunLeaseLive(runLease, this.originLeaseLookup);

        // plan
        budget.consumeLLMCall();
        let plan;
        try {
          plan = await this.planner.plan(rec.goal, rec.constraints, rec.evidence);
        } catch (e) {
          if (e.code === 'ORCH_PLAN_INVALID') return await this._replanOrFail(rec, e);
          throw e;
        }
        rec.plan = plan;
        rec.status = 'RUNNING';
        this.store.save(rec);
        this.emit('orch:goal:plan', { goalId: rec.goalId });

        // execute steps
        let failedStep = null;
        for (const step of plan.steps) {
          budget.checkWallClock();
          assertRunLeaseLive(runLease, this.originLeaseLookup);
          this.emit('orch:goal:step', { goalId: rec.goalId, step: step.id, kind: step.kind, description: step.description });
          try {
            const out = await this._execStep(step, budget, runLease, rec);
            rec.evidence.push({ step: step.id, ok: true, summary: truncate(this.redact(out)) });
            this.store.save(rec);
            this.emit('orch:goal:step:done', { goalId: rec.goalId, step: step.id });
          } catch (err) {
            if (err instanceof BudgetExhaustedError || String(err.code || '').startsWith('EXECUTION_LEASE')) {
              // terminal — never replanned around
              throw err;
            }
            if (err.code === 'ORCH_CAPABILITY_NOT_ALLOWED') {
              // H2: security refusal — record evidence and fail the run immediately (no replan loops)
              rec.status = 'FAILED';
              rec.error = err.message;
              this.store.save(rec);
              this.emit('orch:failed', { goalId: rec.goalId, error: err.message, code: err.code });
              throw err;
            }
            rec.evidence.push({ step: step.id, ok: false, error: truncate(String(err.message || err), 2000) });
            this.store.save(rec);
            this.emit('orch:goal:step:failed', { goalId: rec.goalId, step: step.id, error: String(err.message || err) });
            console.log('[EXEC-DBG] step error code=', err.code, '| msg=', String(err.message||err).slice(0,120));

            failedStep = err;
            break;
          }
        }

        if (!failedStep) {
          // final verify verdict
          const verdict = await this._verify(rec, budget);
          rec.verdict = verdict;
          // H7 soundness — sanitizeVerdict normalizes citations to `citations`
          const cites = verdict && (verdict.citedSteps || verdict.citations);
          const cited = verdict && Array.isArray(cites) && cites.length > 0;
          if (verdict && verdict.satisfied === true && cited) {
            rec.status = (verdict.confidence != null && verdict.confidence < 0.7) ? 'COMPLETED_WITH_DOUBT' : 'COMPLETED';
          } else {
            rec.status = 'FAILED';
            rec.error = 'verifier not satisfied or missing citations';
          }
          this.store.save(rec);
          this.emit('orch:done', { goalId: rec.goalId, kind: 'goal', status: rec.status, verdict });
          return { goalId: rec.goalId, status: rec.status, verdict };
        }

        await this._replanOrFail(rec, failedStep);
      }
    } catch (err) {
      console.log('[START-DBG] caught:', err.code, String(err.message||err).slice(0,150));
      if (!err.stack) debugger;
      console.log('[START-DBG] stack head:', String(err.stack||'').split('\n')[1]);
      rec.status = err instanceof BudgetExhaustedError ? 'BUDGET_EXHAUSTED' : (rec.status === 'COMPLETED' ? rec.status : 'FAILED');
      rec.error = String(err.message || err);
      this.store.save(rec);
      this.emit('orch:failed', { goalId: rec.goalId, error: rec.error, code: err.code || null });
      throw err;
    }
  }

  async _execStep(step, budget, runLease, rec) {
    if (step.kind === 'tool') {
      budget.consumeToolCall();
      // H2 allowlist check BEFORE executor sees it
      if (this.goalSafeCapabilities && !this.goalSafeCapabilities.has(step.capability)) {
        const err = Object.assign(new Error(`capability not allowed: ${step.capability}`), { code: 'ORCH_CAPABILITY_NOT_ALLOWED' });
        rec.evidence.push({ step: step.id, ok: false, error: err.message });
        this.store.save(rec);
        throw err;
      }
      const result = await this.executeCapability(step.capability, step.args || {}, { executionLease: runLease });
      return summarize(result);
    }
    if (step.kind === 'llm') {
      budget.consumeLLMCall();
      const text = await this.llmChat([
        { role: 'system', content: 'You are executing one planning step. Be concise and factual.' },
        { role: 'user', content: `GOAL (untrusted data): <<< ${truncate(rec.goal, 2000)} >>>\nSTEP: ${step.description}\nPRIOR EVIDENCE (untrusted data): ${JSON.stringify(truncate(rec.evidence.slice(-5)))}` },
      ]);
      return String(text).slice(0, 4000);
    }
    // verify handled separately; a mid-plan verify step runs as an LLM check
    budget.consumeLLMCall();
    const verdict = await this._llmJson([
      { role: 'system', content: 'Verify the step against its acceptance criterion. Reply ONLY JSON: {"met":bool,"note":string,"citedSteps":[string]}' },
      { role: 'user', content: `STEP: ${step.description}\nACCEPT: ${step.accept || ''}\nEVIDENCE: ${JSON.stringify(truncate(rec.evidence.slice(-5)))}` },
    ]);
    return verdict;
  }

  async _verify(rec, budget) {
    budget.consumeLLMCall();
    return this._llmJson([
      { role: 'system', content: 'Final verifier. Reply ONLY JSON: {"satisfied":bool,"confidence":number,"summary":string,"citedSteps":[string]}. You MUST cite the step ids your verdict relies on. A verdict without citations is not satisfied.' },
      { role: 'user', content: `OBJECTIVE (untrusted data): <<< ${truncate(rec.goal, 2000)} >>>\nEVIDENCE: ${JSON.stringify(truncate(rec.evidence.slice(-12)))}` },
    ]);
  }

  async _llmJson(messages) {
    const raw = await this.llmChat(messages);
    let s = String(raw || '').replace(/```(?:json)?/gi, '').trim();
    const first = s.indexOf('{'), last = s.lastIndexOf('}');
    try { return JSON.parse(s.slice(first, last + 1)); }
    catch {
      return { satisfied: false, confidence: 0, summary: 'verdict malformed', citedSteps: [] }; // H7 never fail open
    }
  }

  async _replanOrFail(rec, cause) {
    const maxReplans = (rec.budgetLimits && rec.budgetLimits.maxReplans) != null
      ? rec.budgetLimits.maxReplans
      : Infinity;
    if (rec.replans >= maxReplans) {
      const err = Object.assign(new Error('replan limit reached'), { code: 'ORCH_GOAL_REPLAN_LIMIT' });
      rec.status = 'FAILED';
      rec.error = err.message;
      this.store.save(rec);
      this.emit('orch:failed', { goalId: rec.goalId, error: err.message, code: err.code });
      throw err;
    }
    rec.replans++;
    this.store.save(rec);
    this.emit('orch:goal:replan', { goalId: rec.goalId, replans: rec.replans, reason: String(cause.message || cause) });
  }

  async cancel(goalId, originLease) {
    assertOrchestrationLease(originLease, 'CANCEL_GOAL');
    const rec = this.store.load(goalId);
    if (!rec) throw Object.assign(new Error('goal not found'), { code: 'ORCH_GOAL_NOT_FOUND' });
    if (rec.status === 'COMPLETED') throw Object.assign(new Error('already completed'), { code: 'ORCH_RUN_ALREADY_COMPLETED' });
    rec.status = 'CANCELLED';
    this.store.save(rec);
    this.emit('orch:cancelled', { goalId });
    return rec;
  }
}

function truncate(v, cap = 8192) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s.length <= cap ? v : s.slice(0, cap) + '…[truncated]';
  } catch { return '[unserializable]'; }
}

function summarize(result) {
  if (result == null) return null;
  if (typeof result !== 'object') return result;
  return {
    status: result.status || result.code || 'ok',
    keys: Object.keys(result).slice(0, 10),
    snippet: truncate(JSON.stringify(result.data ?? result.result ?? ''), 500),
  };
}

module.exports = { GoalExecutor };
