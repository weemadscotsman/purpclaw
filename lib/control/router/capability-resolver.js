'use strict';

/**
 * lib/control/router/capability-resolver.js
 * ══════════════════════════════════════════════════════
 * Per-operation surface scoring.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md:
 *   Selection score incorporates:
 *     - capability support
 *     - health
 *     - native priority
 *     - historical success
 *     - latency
 *     - cost
 *     - current application state
 *   NOT LLM preference.
 *
 * This module is deterministic. No LLM involvement. No async work.
 */

class CapabilityResolver {
  constructor(opts = {}) {
    // Per surface type, the score offset applied AFTER health check.
    // Lower is better; surfaces are tried in ascending order.
    this.surfaceBaseScore = {
      NATIVE_CLI: 0,
      NATIVE_SDK: 1,
      NATIVE_API: 2,
      DIRECT_PROCESS: 3,
      DIRECT_FILESYSTEM: 4,
      PURPCLAW_DRIVER: 5,
      MCP: 6,
    };
    this.historicalSuccess = opts.historicalSuccess || new Map(); // surface_name -> success_rate
  }

  /**
   * Select the first healthy surface from the priority list.
   * Pure function over the priority list + health check function.
   *
   * @param {object} args
   * @param {string[]} args.priority  Surface names in priority order
   * @param {function} args.healthCheck  (surface) => boolean
   * @returns {string}  The chosen surface name
   */
  selectHealthy({ priority, healthCheck }) {
    if (!Array.isArray(priority) || priority.length === 0) {
      throw new Error('capability-resolver: empty priority list');
    }

    const lastSurface = priority[priority.length - 1];

    for (const surface of priority) {
      if (healthCheck(surface)) {
        if (surface === lastSurface && surface === 'mcp') {
          console.warn(
            `[CapabilityResolver] Only MCP fallback available — proceeding with reduced reliability`
          );
        }
        return surface;
      }
    }

    throw new Error('capability-resolver: no healthy control surface');
  }

  /**
   * Score-based selection when a single application has multiple
   * candidate surfaces. The lower the score, the better the choice.
   *
   * Reserved for future use when we move from priority-list-only
   * selection to a more flexible scoring system.
   */
  scoreSurfaces(surfaces, ctx = {}) {
    return surfaces.map(surface => {
      let score = this._baseScore(surface);
      if (this.historicalSuccess.has(surface)) {
        const rate = this.historicalSuccess.get(surface);
        // Penalize unreliable surfaces by adding (1 - rate) * 10
        score += (1 - rate) * 10;
      }
      if (ctx.latency && ctx.latency[surface] != null) {
        score += Math.min(ctx.latency[surface] / 100, 5);
      }
      return { surface, score };
    }).sort((a, b) => a.score - b.score);
  }

  _baseScore(surface) {
    if (this.surfaceBaseScore[surface] != null) {
      return this.surfaceBaseScore[surface];
    }
    // Unknown surface type — give it a mid-range score
    return 5;
  }

  /**
   * Record a success/failure for the historical-success tracker.
   * Per the spec, surface selection should incorporate historical success.
   */
  recordOutcome(surface, success) {
    const prev = this.historicalSuccess.get(surface) ?? 1.0;
    const weight = 0.95; // exponential moving average weight
    const next = prev * weight + (success ? 1 : 0) * (1 - weight);
    this.historicalSuccess.set(surface, next);
  }
}

module.exports = { CapabilityResolver };
