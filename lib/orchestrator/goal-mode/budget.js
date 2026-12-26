'use strict';
/**
 * GoalMode budget — counters are telemetry unless an operator supplies a limit.
 */

class BudgetExhaustedError extends Error {
  constructor(limit) {
    super(`budget exhausted: ${limit}`);
    this.name = 'BudgetExhaustedError';
    this.code = 'ORCH_BUDGET_EXHAUSTED';
    this.limit = limit;
  }
}

const DEFAULTS = Object.freeze({ maxTurns: Infinity, maxToolCalls: Infinity, maxLLMCalls: Infinity, maxWallClockMs: Infinity, maxReplans: Infinity });

class Budget {
  constructor(limits = {}) {
    this.limits = Object.fromEntries(Object.entries(DEFAULTS).map(([key, fallback]) => [
      key,
      limits[key] == null ? fallback : limits[key],
    ]));
    this.turns = 0;
    this.toolCalls = 0;
    this.llmCalls = 0;
    this.startedAt = Date.now();
  }

  snapshot() {
    return { turns: this.turns, toolCalls: this.toolCalls, llmCalls: this.llmCalls, elapsedMs: Date.now() - this.startedAt,
      limits: Object.fromEntries(Object.entries(this.limits).map(([key, value]) => [key, Number.isFinite(value) ? value : null])) };
  }

  consumeTurn() {
    if (++this.turns > this.limits.maxTurns) throw new BudgetExhaustedError('maxTurns');
  }
  consumeToolCall() {
    if (++this.toolCalls > this.limits.maxToolCalls) throw new BudgetExhaustedError('maxToolCalls');
  }
  consumeLLMCall() {
    if (++this.llmCalls > this.limits.maxLLMCalls) throw new BudgetExhaustedError('maxLLMCalls');
  }
  checkWallClock() {
    if (Date.now() - this.startedAt > this.limits.maxWallClockMs) throw new BudgetExhaustedError('maxWallClockMs');
  }
}

module.exports = { Budget, BudgetExhaustedError, DEFAULTS };
