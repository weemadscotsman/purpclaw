'use strict';

/**
 * SCORED AUTO ROUTER — task-aware model selection for the main chat surface.
 *
 * ACTIVE CHAT ROUTER: This is the router called by llm-provider.js (streamChatAuto)
 * for the main chat surface. It is NOT a wrapper for routing-decisions.js —
 * it wraps model-registry.js with a scoring-based selection algorithm.
 *
 * Routing truth (as of 2026-09-04):
 *   smart-router.js      → main chat surface  (llm-provider.js streamChatAuto)
 *   routing-decisions.js → agent/swarm routing  (model-router.js, agent-router.js)
 *   scored-router.js     → DEAD CODE  (moved to WON/router/)
 *
 * Algorithm:
 *   1. hard compatibility gate   (modelsForTask — incompatible = REMOVED, not scored low)
 *   2. context requirement gate  (minContext tokens must fit)
 *   3. think-level preference    (reasoning-capable models preferred when user asked HARD+)
 *   4. health gate               (RATE_LIMITED/AUTH_REQUIRED/OFFLINE models removed)
 *   5. score remaining candidates
 *
 * Score = free-bonus + quality(context as proxy until usage stats land)
 *       + tool-fit + think-fit − cost-penalty + tiny provider-preference.
 */

const REG = require('./model-registry');
const HEALTH = require('./provider-health');

/** Universal → router policy mapping (mirrors cockpit THINK levels). */
function thinkPrefersReasoning(thinkLevel) {
  return ['hard', 'xhard', 'max'].includes(thinkLevel);
}

/**
 * NAMED AUTO POOLS (2026-08-26): only explicit AUTO selections may change
 * models, and only within their own pool. Pools are isolated by providerRoute:
 *   global          → all registered providers (cross-provider scored routing)
 *   openrouter_free → verified-free OpenRouter models ONLY
 *   nim             → NVIDIA NIM-hosted models ONLY (never MiniMax Native)
 *   minimax_native  → MiniMax subscription models ONLY (api.minimax.io; chat +
 *                     image gen + video gen + understanding under one key)
 *   longcat         → LongCat (Meituan) models ONLY
 */
const POOLS = {
  global: null,
  openrouter_free: { provider: 'openrouter', requireFree: true },
  nim: { provider: 'nvidia' },
  minimax_native: { provider: 'minimax' },
  longcat: { provider: 'longcat' },
};

/**
 * Select the best model for a request.
 * @param {object} req - {taskClass, minContext?, thinkLevel?, preferFree?, provider?, pool?}
 * @param {object} [healthState] - optional {`${provider}::${id}`}: status}
 * @returns {Promise<{candidates:number, selected:object|null, reason:string, fallbacks:object[], poolId:string|null}>}
 */
async function selectModel(req, healthState) {
  const o = Object.assign({ taskClass: 'CHAT', preferFree: true, pool: 'global' }, req);
  const poolDef = POOLS[o.pool];
  if (o.pool && o.pool !== 'global' && !poolDef) {
    return { candidates: 0, selected: null, reason: `unknown pool ${o.pool}`, fallbacks: [], poolId: o.pool };
  }
  // POOL-ISOLATION LAW: the pool wins over any provider hint. A hint naming
  // a different provider than the pool's route is clamped to the pool
  // BEFORE fetching. (e.g. pool:'nim' + provider:'openrouter' stays NIM.)
  if (poolDef && poolDef.provider) {
    o.provider = poolDef.provider;
  }
  let pool = await REG.modelsForTask(o.taskClass, o.provider);
  if (poolDef && poolDef.requireFree) {
    // COST RULE: unknown must never mean "probably free".
    const freeOnly = pool.filter((m) => m.free === true);
    if (freeOnly.length) pool = freeOnly;
    else return { candidates: 0, selected: null, reason: 'no verified-free models in openrouter_free', fallbacks: [], poolId: o.pool };
  }

  // Gate 2: context fit — structurally impossible models are REMOVED.
  if (o.minContext > 0) {
    const fits = pool.filter((m) => (m.context_length || 0) >= o.minContext);
    if (fits.length) pool = fits;
  }

  // Gate 4: health — unhealthy models are REMOVED (one model ≠ provider).
  // Accepts both raw state strings and snapshot() records ({state,...}).
  if (healthState && typeof healthState === 'object') {
    const healthy = pool.filter((m) => {
      const st = healthState[`${m.provider}::${m.id}`];
      return !st || HEALTH.isSelectable(typeof st === 'string' ? st : st.state);
    });
    if (healthy.length) pool = healthy;
  }

  if (!pool.length) {
    return { candidates: 0, selected: null, reason: 'no compatible model', fallbacks: [], poolId: o.pool || 'global' };
  }

  // Score survivors.
  const wantThink = thinkPrefersReasoning(o.thinkLevel);
  const scored = pool.map((m) => {
    let s = 0;
    const why = [];
    if (o.preferFree !== false && m.free) { s += 40; why.push('free'); }
    // Quality proxy: context depth (log-scaled) until real usage stats exist.
    s += Math.min(25, Math.log2(Math.max(1, m.context_length || 1024)) * 2);
    if ((m.context_length || 0) >= 128 * 1024) { s += 5; why.push('long-context'); }
    if (m.toolCalling) { s += 6; why.push('tools'); }
    if (wantThink && m.reasoning) { s += 12; why.push('reasoning'); }
    if (!wantThink && m.free && !m.reasoning) { s += 3; } // don't waste slow models on quick chat
    // Cost penalty (paid models only): input $/M tokens, capped.
    const pin = Number(m.pricing && m.pricing.prompt) || 0;
    if (pin > 0) { s -= Math.min(15, pin * 10); why.push(`$${pin}/M`); }
    // Tiny deterministic tie-break so selection is stable across calls.
    s += (m.id.length % 7) / 100;
    return { model: m, score: s, why };
  }).sort((a, b) => b.score - a.score);

  const top = scored[0];
  const fallbacks = scored.slice(1, 4).map((x) => ({ id: x.model.id, provider: x.model.provider, score: x.score }));
  const bits = [];
  if (top.why.length) bits.push(top.why.slice(0, 3).join(' · '));
  return {
    candidates: scored.length,
    selected: top.model,
    reason: bits.join(' · ') || 'only candidate',
    fallbacks,
    poolId: o.pool || 'global',
  };
}

module.exports = { selectModel, thinkPrefersReasoning, POOLS };
