// CANONICAL ROUTE TRUTH — single owner of RoutingReceipt + current router state.
// LAW: one router. Core owns route truth. Surfaces consume; never reconstruct.
//
// REQUESTED ≠ RESOLVED ≠ ATTEMPTED ≠ SERVED ≠ CURRENT ROUTER STATE ≠ NODES.
// Fields are filled truthfully; null means unknown — never a guess.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Current router state (persistent MANUAL pin) ────────────────────────────
// SINGLE SOURCE: ~/.purpclaw/model-override.json — the exact file
// llm-provider.streamChatAuto already honors (SMART AUTO (0)). We never invent
// a second pin store; this module is the ONLY writer API for it.
function _ovFile() {
  return path.join(process.env.USERPROFILE || process.env.HOME || '.', '.purpclaw', 'model-override.json');
}

function getRouterState() {
  try {
    const ov = JSON.parse(fs.readFileSync(_ovFile(), 'utf8'));
    if (ov && ov.model) {
      return {
        routing_mode: 'MANUAL',
        manual_pin: { provider: ov.provider || null, model: ov.model },
        pool_id: null, // MANUAL ignores pools entirely
        updated_at: ov.updated_at || null,
      };
    }
    // Explicit AUTO pool selection (no model pin) — e.g. {pool:'openrouter_free'}
    if (ov && typeof ov.pool === 'string' && ov.pool) {
      return {
        routing_mode: 'AUTO',
        manual_pin: null,
        pool_id: ov.pool,
        updated_at: ov.updated_at || null,
      };
    }
  } catch {}
  return { routing_mode: 'AUTO', manual_pin: null, pool_id: 'global', updated_at: null };
}

function setPin(provider, model, pool) {
  const dir = path.dirname(_ovFile());
  fs.mkdirSync(dir, { recursive: true });
  // POOL SELECTION LAW: {pool:'openrouter_free'|'nim'|'global'} with no model
  // = explicit AUTO pool pin. MANUAL model pins never carry a pool.
  if (!model && typeof pool === 'string' && pool) {
    fs.writeFileSync(_ovFile(), JSON.stringify({
      provider: null,
      model: null,
      pool,
      updated_at: new Date().toISOString(),
    }, null, 2));
    return getRouterState();
  }
  fs.writeFileSync(_ovFile(), JSON.stringify({
    provider: provider || null,
    model,
    updated_at: new Date().toISOString(),
  }, null, 2));
  return getRouterState();
}

function clearPin() {
  try { fs.rmSync(_ovFile()); } catch {}
  return getRouterState();
}

// ── Attempt outcome classification ──────────────────────────────────────────
// Canonical vocabulary. Existing runtime classes map in; unknown → UNKNOWN_FAILURE.
// Canonical vocabulary. Existing runtime classes map in; unknown → UNKNOWN_FAILURE.
// NO_ELIGIBLE_ROUTE is the terminal outcome when zero candidates could be attempted
// (no configured providers, all ineligible, or every candidate exhausted without serve).
const OUTCOMES = {
  SERVED: 'SERVED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  SERVER_ERROR: 'SERVER_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  FIRST_TOKEN_TIMEOUT: 'FIRST_TOKEN_TIMEOUT',
  STREAM_STALLED: 'STREAM_STALLED',
  CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW',
  QUALITY_REJECTED: 'QUALITY_REJECTED',
  CANCELLED: 'CANCELLED',
  SKIPPED: 'SKIPPED',
  NO_ELIGIBLE_ROUTE: 'NO_ELIGIBLE_ROUTE',  // terminal: zero candidates or all exhausted
  UNKNOWN_FAILURE: 'UNKNOWN_FAILURE',
};

function classifyAttempt(a) {
  // NO_ELIGIBLE_ROUTE: a is null/undefined means no candidate was ever dispatched
  // (empty chain or upstream rejection before the attempt loop). This is distinct
  // from UNKNOWN_FAILURE where we attempted but couldn't classify why.
  if (!a) return OUTCOMES.NO_ELIGIBLE_ROUTE;
  if (a.ok) return OUTCOMES.SERVED;
  if (a.skipped) return OUTCOMES.SKIPPED;
  const r = String(a.reason || '').toLowerCase();
  if (a.failureClass) {
    const fc = String(a.failureClass).toUpperCase();
    if (OUTCOMES[fc]) return fc;
  }
  if (r.includes('first_token_timeout') || r.includes('first token')) return OUTCOMES.FIRST_TOKEN_TIMEOUT;
  if (r.includes('stall')) return OUTCOMES.STREAM_STALLED;
  if (r.includes('rate_limit') || r.includes('rate limit')) return OUTCOMES.RATE_LIMITED;
  if (r.includes('quota')) return OUTCOMES.QUOTA_EXHAUSTED;
  if (r.includes('auth') || r.includes('401') || r.includes('403') || r.includes('key')) return OUTCOMES.AUTH_REQUIRED;
  if (r.includes('timeout')) return OUTCOMES.FIRST_TOKEN_TIMEOUT;
  if (r.includes('context') || r.includes('too long') || r.includes('overflow')) return OUTCOMES.CONTEXT_OVERFLOW;
  if (r.startsWith('quality reject') || r.includes('quality')) return OUTCOMES.QUALITY_REJECTED;
  if (r.includes('empty_provider_error') || r.includes('network') || r.includes('econn') || r.includes('socket')) return OUTCOMES.NETWORK_ERROR;
  if (r.includes('5') && /\b5\d\d\b/.test(String(a.statusCode || ''))) return OUTCOMES.SERVER_ERROR;
  if (r.includes('abort') || r.includes('cancel')) return OUTCOMES.CANCELLED;
  return OUTCOMES.UNKNOWN_FAILURE;
}

// ── Canonical receipt builder ───────────────────────────────────────────────
// inputs (ALL optional, null-truthful):
//   turnId, sessionId, requestedProvider, requestedModel,
//   resolvedProvider/resolvedModel (initial candidate; callers pass what the
//     router chose FIRST — affinity/scored pick or pin),
//   providerAttempts: opts.__providerAttempts chain from streamChatAuto,
//   servedProvider, servedModel (chunk echoes — what actually produced reply),
//   manualOverrideApplied: opts.__manualOverrideApplied || null,
//   scoredPick: opts.__scoredRouterApplied || null,
//   inferenceNode, executionNode, extra: merged metadata (route, lease…)
function buildReceipt(input = {}) {
  const attemptsIn = Array.isArray(input.providerAttempts) ? input.providerAttempts : [];
  const state = getRouterState();

  const attempted = attemptsIn.map((a, i) => ({
    attempt_index: i,
    provider: a.provider || null,
    model: a.model || null,
    started_at: a.started_at || null,
    ended_at: a.ended_at || null,
    latency_ms: (a.started_at && a.ended_at) ? (a.ended_at - a.started_at) : null,
    outcome: classifyAttempt(a),
    failure_class: a.ok ? null : (a.failureClass || a.reason || null),
    status_code: a.statusCode || null,
    health_before: null,
    health_after: (a.cooldownMs ? 'COOLDOWN' : null),
    cooldown_applied_ms: a.cooldownMs || 0,
  }));

  // resolved = initial concrete candidate the router chose BEFORE any attempt:
  // pin → affinity → scored pick → first attempted provider. Null-truthful.
  let resolvedProvider = null, resolvedModel = null;
  if (input.manualOverrideApplied && input.manualOverrideApplied.model) {
    resolvedProvider = input.manualOverrideApplied.provider;
    resolvedModel = input.manualOverrideApplied.model;
  } else if (input.scoredPick && input.scoredPick.id) {
    // POOL-ISOLATION LAW: providerRoute comes from the scored pick's own
    // provider — never inferred from the model name.
    resolvedProvider = input.scoredPick.provider || 'openrouter';
    resolvedModel = input.scoredPick.id;
  } else if (input.affinityApplied && input.affinityApplied.provider) {
    resolvedProvider = input.affinityApplied.provider;
    resolvedModel = input.affinityApplied.model || null;
  } else if (input.requestedProvider && input.requestedProvider !== 'auto'
          && input.requestedProvider !== 'AUTO') {
    resolvedProvider = input.requestedProvider;
    resolvedModel = input.requestedModel || null;
  } else if (attempted.length && attempted[0].provider) {
    resolvedProvider = attempted[0].provider;
    resolvedModel = null;
  }

  const servedOk = !!fullTrim(input.replyText);
  const served = servedOk
    ? { provider: input.servedProvider || null, model: input.servedModel || null }
    : { provider: null, model: null };

  const realFailures = attempted.filter(a => a.outcome !== OUTCOMES.SERVED && a.outcome !== OUTCOMES.SKIPPED);
  // Truthful synthesis: some lanes (direct streamChat) don't stamp an attempt
  // chain. If nothing was recorded BUT a provider provably served (chunk
  // echo), record that single SERVED attempt rather than shipping an empty
  // chain next to a named server.
  if (!attempted.length && served.provider) {
    attempted.push({
      attempt_index: 0,
      provider: served.provider,
      model: served.model || null,
      started_at: null, ended_at: null, latency_ms: null,
      outcome: OUTCOMES.SERVED,
      failure_class: null, status_code: null,
      health_before: null, health_after: null, cooldown_applied_ms: 0,
    });
  }
  // FALLBACK LAW: resolved ≠ served IS divergence evidence even when the raw
  // attempt chain was lost by the transport lane. Record truthfully instead of
  // shipping a contradiction.
  const _resolvedDiverged = resolvedProvider && served.provider
    && resolvedProvider !== served.provider;
  let _lastFailure = realFailures.length ? realFailures[realFailures.length - 1] : null;
  if (!_lastFailure && _resolvedDiverged) {
    _lastFailure = { attempt_index: null, outcome: 'RESOLVED_NOT_SERVED' };
  }
  // DEAD-PIN LAW (#24): a bogus MANUAL pin is SKIPPED (never dispatched), but
  // the router still served something other than the resolved pin — that IS
  // fallback. Count a leading SKIPPED attempt as the failure source.
  if (!_lastFailure && attempted.length
    && attempted[0].outcome === OUTCOMES.SKIPPED
    && (served.provider || served.model)
    && served.provider !== resolvedProvider) {
    _lastFailure = attempted[0];
  }
  // KEEP-WORKING FALLBACK LAW (2026-08-25): a leading requested-model-failed
  // attempt (stamped by agent-loop keep-working before re-entering AUTO) is a
  // real failure source even though it never entered streamChatAuto's loop.
  if (!_lastFailure && attempted.length
    && attempted[0].failure_class === 'requested-model-failed') {
    _lastFailure = attempted[0];
  }
  const fallback = {
    occurred: !!_lastFailure,
    from_attempt: _lastFailure ? _lastFailure.attempt_index : null,
    reason: _lastFailure ? (_lastFailure.outcome || _lastFailure.failure_class || null) : null,
  };

  // AUTO/AUTO (any case) is an explicit auto request — never a MANUAL pin.
  const requestedIsManual = !!(
    (input.requestedProvider && !['auto'].includes(String(input.requestedProvider).toLowerCase()))
    || (input.requestedModel && !['auto'].includes(String(input.requestedModel).toLowerCase())));

  // CANONICAL ROUTE LAW (2026-08-26): ALL route-object fields must agree on
  // what MANUAL means. A live hard pin (state.routing_mode === 'MANUAL') is
  // just as manual as an explicit per-turn request. Previously routing_mode
  // honored both but pool/policy/keyref only honored the per-turn request,
  // producing hybrids like MANUAL + pool:'global' + policy:'global-scored'.
  // TVG S5/S6 LAW (2026-08-26): an EXPLICIT auto request ('auto' in provider
  // or model) is scored-pool routing by contract — a persisted pin file must
  // never demote it to MANUAL. Persisted-pin MANUAL only applies when the
  // turn did not explicitly opt into AUTO.
  const explicitAuto =
    ['auto'].includes(String(input.requestedProvider || '').toLowerCase())
    || ['auto'].includes(String(input.requestedModel || '').toLowerCase());
  const isManual = !explicitAuto && (requestedIsManual || state.routing_mode === 'MANUAL');

  // KEEP-WORKING TRUTH LAW (2026-08-25): a turn whose requested candidate died
  // and was re-served by streamChatAuto is an AUTO turn with fallback, whatever
  // the original request said. The receipt must record what actually routed.
  const keepWorking = !!(
    input.keepWorkingFallback
    || (Array.isArray(input.providerAttempts) && input.providerAttempts.some(a =>
      a.failureClass === 'requested-model-failed' || a.failure_class === 'requested-model-failed'))
  );

  return {
    schema: 'purpclaw.routing-receipt/1',
    route_id: input.routeId || crypto.randomUUID(),
    turn_id: input.turnId || null,
    session_id: input.sessionId || null,

    routing_mode: keepWorking ? 'AUTO' : (isManual ? 'MANUAL' : 'AUTO'),

    // CANONICAL ROUTE OBJECT (2026-08-26): pool + failover policy + provider
    // route isolation, so every surface renders the same truth.
    pool_id: keepWorking ? null
      : (isManual ? null : (input.scoredPick && input.scoredPick.poolId) || state.pool_id || 'global'),
    fallback_policy: keepWorking ? 'keep-working'
      : (isManual ? 'none' : (input.scoredPick && input.scoredPick.fallbackPolicy) || 'global-scored'),
    provider_route: (() => {
      if (isManual) {
        return (input.manualOverrideApplied && input.manualOverrideApplied.provider)
          || state.manual_pin?.provider
          || resolvedProvider;
      }
      const sp = resolvedProvider || (input.scoredPick && input.scoredPick.provider);
      // NIM-hosted vs MiniMax-Native isolation is carried by the provider id itself.
      return sp || null;
    })(),
    api_key_ref: isManual
      ? ((input.manualOverrideApplied && input.manualOverrideApplied.provider)
          || state.manual_pin?.provider
        ? `${String((input.manualOverrideApplied && input.manualOverrideApplied.provider) || state.manual_pin.provider).toUpperCase()}_API_KEY`
        : null)
      : ((input.scoredPick && input.scoredPick.provider)
        ? `${String(input.scoredPick.provider).toUpperCase()}_API_KEY` : null),

    requested: {
      // AUTO turns record AUTO/AUTO explicitly — absence of a request IS an
      // AUTO request. Null only when truly unknowable.
      provider: input.requestedProvider
        ? ((input.requestedProvider.toLowerCase() === 'auto') ? 'AUTO' : input.requestedProvider)
        : 'AUTO',
      model: input.requestedModel
        ? ((input.requestedModel.toLowerCase() === 'auto') ? 'AUTO' : input.requestedModel)
        : 'AUTO',
    },
    resolved: { provider: resolvedProvider, model: resolvedModel },
    attempted,
    served,
    fallback,

    inference_node: input.inferenceNode ?? null,
    execution_node: input.executionNode ?? null,

    manual_pin: state.manual_pin,
    created_at: new Date().toISOString(),
  };
}

function fullTrim(s) { return !!(s && String(s).trim()); }

module.exports = {
  getRouterState, setPin, clearPin,
  buildReceipt, classifyAttempt,
  OUTCOMES,
};
