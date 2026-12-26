'use strict';

/**
 * Deterministic chat execution for explicit, high-confidence computer intents.
 *
 * The intent router is deliberately above ControlRouter and below the LLM. This
 * module makes that ordering real at the chat boundary: an exact native command
 * is resolved and governed locally before a provider is asked to reason. Unknown
 * or ambiguous language falls through untouched to the normal agent loop.
 */

const path = require('path');
const INTENTS = require('./intent-router');
const ENVELOPES = require('./mission-envelope');
const MISSIONS = require('./missions');

const MIN_CONFIDENCE = Number(process.env.PURPCLAW_SEMANTIC_CHAT_CONFIDENCE || 0.75);

function compact(value, max = 1500) {
  let text;
  try { text = JSON.stringify(value, null, 2); }
  catch { text = String(value); }
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

function describeDispatch(dispatch) {
  const capability = dispatch.intent && dispatch.intent.capability || 'unknown capability';
  const driver = dispatch.driver && dispatch.driver.id || dispatch.result && dispatch.result.driverId || 'unresolved driver';
  const surface = dispatch.driver && dispatch.driver.surface || dispatch.result && dispatch.result.surface || 'unknown surface';
  const verification = dispatch.verification || dispatch.result && dispatch.result.verification || null;
  const passed = verification && verification.passed === true;
  const evidence = dispatch.result && dispatch.result.data !== undefined ? dispatch.result.data : dispatch.result;

  if (!dispatch.ok) {
    return [
      `Could not execute ${capability}.`,
      `Reason: ${dispatch.error || dispatch.reason || 'execution failed'}`,
      evidence ? `Evidence:\n${compact(evidence)}` : '',
    ].filter(Boolean).join('\n\n');
  }

  return [
    `${dispatch.intent.description}.`,
    `Route: ${capability} → ${driver} (${surface}).`,
    `Verification: ${passed ? 'PASSED' : verification ? 'NOT PASSED' : 'NOT AVAILABLE'}.`,
    `Observed result:\n${compact(evidence)}`,
  ].join('\n\n');
}

function eligible(message, envelope = {}, context = {}) {
  // Slash-prefixed messages are the explicit execution gate — only these
  // may reach the deterministic intent router. Plain chat never touches it.
  if (!message.startsWith('/')) {
    return { handled: false, reason: 'no-slash', envelope: ENVELOPES.normalize(envelope), resolution: null };
  }

  const normalized = ENVELOPES.normalize(envelope);
  if (normalized.mode === 'plan') {
    return { handled: false, reason: 'plan-mode', envelope: normalized, resolution: null };
  }
  const resolution = INTENTS.resolveIntent(message, {
    cwd: context.cwd || process.cwd(),
    workspaceRoot: context.workspaceRoot || path.resolve(__dirname, '..'),
  });
  const matched = resolution.matched;
  if (!matched) return { handled: false, reason: 'no-match', envelope: normalized, resolution };
  if (resolution.confidence < MIN_CONFIDENCE) {
    return { handled: false, reason: 'low-confidence', envelope: normalized, resolution };
  }
  if (resolution.ambiguity && resolution.ambiguity.length > 1) {
    const highest = resolution.ambiguity[0];
    const second = resolution.ambiguity[1];
    if (Math.abs(highest.confidence - second.confidence) < 0.05 && highest.capability !== second.capability) {
      return { handled: false, reason: 'ambiguous', envelope: normalized, resolution };
    }
  }
  if (matched.missingArguments && matched.missingArguments.length) {
    return { handled: false, reason: 'missing-arguments', envelope: normalized, resolution };
  }
  return { handled: true, envelope: normalized, resolution };
}

async function execute({ message, envelope = {}, sessionId = null, source = 'chat', operatorConfirmed = false, context = {} } = {}) {
  const match = eligible(message, envelope, context);
  if (!match.handled) return match;

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const active = MISSIONS.begin({ sessionId, prompt: message, startedAt });
  let dispatch;
  try {
    dispatch = await INTENTS.dispatchWithFishProof(message, {
      ...context,
      cwd: context.cwd || process.cwd(),
      workspaceRoot: context.workspaceRoot || path.resolve(__dirname, '..'),
      envelope: match.envelope,
      access: match.envelope.access,
      operatorConfirmed: operatorConfirmed === true,
      metadata: {
        goalId: active.missionId,
        workflowId: 'semantic-chat',
        nodeId: match.resolution.matched.id,
        forgeIteration: 0,
        soulId: 'intent-router',
        providerId: 'local-control',
        source,
        sessionId,
      },
    });
  } catch (error) {
    dispatch = {
      ok: false,
      reason: 'dispatch-error',
      error: error.message || String(error),
      intent: match.resolution.matched,
      result: null,
      verification: null,
      driver: null,
    };
  }

  const reply = describeDispatch(dispatch);
  const verified = dispatch.ok && (!dispatch.verification || dispatch.verification.passed === true);
  const resultData = dispatch.result && dispatch.result.data !== undefined ? dispatch.result.data : null;
  const mission = MISSIONS.record({
    missionId: active.missionId,
    sessionId,
    startedAt,
    durationMs: Date.now() - t0,
    status: verified ? 'complete' : dispatch.ok ? 'partial' : 'failed',
    prompt: message,
    envelope: match.envelope,
    model: 'deterministic-intent-router',
    provider: 'local-control',
    toolCalls: [{
      tool: match.resolution.matched.capability,
      ok: dispatch.ok,
      err: dispatch.ok ? null : dispatch.error || dispatch.reason || 'execution failed',
    }],
    result: reply,
    error: dispatch.ok ? null : dispatch.error || dispatch.reason || 'execution failed',
    evidence: {
      _raw: [{
        capability: match.resolution.matched.capability,
        driver: dispatch.driver || null,
        verification: dispatch.verification || null,
        result: resultData,
      }],
    },
  });

  return {
    handled: true,
    ok: dispatch.ok,
    reply,
    model: 'deterministic-intent-router',
    provider: 'local-control',
    sessionId,
    envelope: match.envelope,
    resolution: match.resolution,
    dispatch,
    mission,
  };
}

module.exports = { eligible, execute, describeDispatch, MIN_CONFIDENCE };
