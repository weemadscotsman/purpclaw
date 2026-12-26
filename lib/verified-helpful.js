'use strict';

/**
 * lib/verified-helpful.js — correlate a steer with the execution change
 * it caused, and ask Fish whether the new result is verifiable.
 *
 * P1 supervision chain wiring. The full chain per the canonical spec:
 *
 *   operator correction
 *     → steer recorded
 *     → execution changed
 *     → result observed
 *     → Fish verifies it
 *     → verified-helpful recorded
 *     → memory can learn from it
 *
 * One verification at a time, on demand, when the system has enough
 * information to compare the result before and after a steer.
 */

const STEER_LEDGER = require('./steer-ledger');
let FISH = null;
try { FISH = require('./accuracy-fish-pipeline'); } catch (_) { FISH = null; }

const CERTAINTY_RANK = { UNTESTABLE: 0, STALE: 1, CONTRADICTED: 2, UNCERTAIN: 3, SUPPORTED: 4, VERIFIED: 5 };

function rankCertainty(s) {
  return CERTAINTY_RANK[s] != null ? CERTAINTY_RANK[s] : 0;
}

/**
 * Given a steer record, the prior assistant turn content (if available)
 * and the post-steer assistant turn content, ask Fish to score both,
 * and produce a verified-helpful verdict:
 *
 *   { ok, decision: 'verified-helpful'|'unchanged'|'unverified'|'worse',
 *     prior: {totalClaims, byCertainty}, post: {...},
 *     delta: {verifiedDelta, supportedDelta},
 *     rationale }
 */
function evaluateSteerOutcome(opts) {
  const steer = opts && opts.steer;
  const priorContent = (opts && opts.priorContent) || '';
  const postContent = (opts && opts.postContent) || '';
  const out = {
    ok: !!FISH,
    steer: steer || null,
    prior: null, post: null,
    delta: { verifiedDelta: 0, supportedDelta: 0 },
    decision: 'unverified',
    rationale: '',
  };
  if (!FISH || !steer) {
    out.rationale = 'fish unavailable or no steer';
    return out;
  }
  let priorAudit = null, postAudit = null;
  try { priorAudit = priorContent.trim() ? FISH.audit(priorContent) : null; } catch (_) {}
  try { postAudit   = postContent.trim()   ? FISH.audit(postContent)   : null; } catch (_) {}
  out.prior = priorAudit ? summarise(priorAudit) : null;
  out.post  = postAudit  ? summarise(postAudit)  : null;
  if (!out.post) { out.rationale = 'no post-steer content to verify'; return out; }
  if (!out.prior) { out.rationale = 'no prior content for delta'; out.decision = 'unverified'; return out; }
  out.delta = delta(out.prior, out.post);
  if (out.delta.verifiedDelta > 0 || out.delta.supportedDelta > 0) {
    out.decision = 'verified-helpful';
    out.rationale = `+${out.delta.verifiedDelta} VERIFIED, +${out.delta.supportedDelta} SUPPORTED after steer`;
  } else if (out.delta.verifiedDelta < 0 || out.delta.supportedDelta < 0) {
    out.decision = 'worse';
    out.rationale = `${out.delta.verifiedDelta} VERIFIED, ${out.delta.supportedDelta} SUPPORTED after steer`;
  } else {
    out.decision = 'unchanged';
    out.rationale = 'no change in verified/supported counts';
  }
  return out;
}

function summarise(audit) {
  const out = { totalClaims: 0, byCertainty: {} };
  const claims = Array.isArray(audit && audit.claims) ? audit.claims : [];
  out.totalClaims = claims.length;
  for (const c of claims) {
    const v = String((c && c.certainty) || 'UNCERTAIN').toUpperCase();
    out.byCertainty[v] = (out.byCertainty[v] || 0) + 1;
  }
  return out;
}

function delta(prior, post) {
  const p = (prior && prior.byCertainty) || {};
  const q = (post && post.byCertainty) || {};
  return {
    verifiedDelta: (q.VERIFIED || 0) - (p.VERIFIED || 0),
    supportedDelta: (q.SUPPORTED || 0) - (p.SUPPORTED || 0),
  };
}

module.exports = { evaluateSteerOutcome, rankCertainty };
