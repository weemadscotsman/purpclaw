'use strict';

const fs = require('fs');
const path = require('path');

// Fish ledger log — written with fs.writeFileSync so EPIPE is a synchronous
// exception that try/catch actually catches (unlike console.log, which writes
// through Node's stdout stream and fires EPIPE asynchronously, bypassing catch).
const FISH_LOG = path.join(__dirname, '..', 'var', 'fish-ledger.log');

function fishLogWrite(line) {
  const entry = `[${new Date().toISOString()}] ${line}\n`;
  try {
    fs.appendFileSync(FISH_LOG, entry, 'utf8');
  } catch { /* logger itself must not throw */ }
}

/**
 * lib/fish-runtime.js — Accuracy Fish as a runtime actor, not just a mascot.
 *
 * P1 supervision chain wiring. When an assistant turn finalises, Fish
 * extracts claims, classifies them, attaches evidence (where available)
 * and emits an `accuracy.verdict` event into the mission ledger. The
 * cockpit surface renders that verdict; the operator sees real
 * confidence per claim, not the green-check theatre of the past.
 *
 * Contract:
 *   runFishOnAssistantTurn(sessionId, role, content, meta)
 *     → emits `accuracy.claim` for each extracted claim
 *     → emits `accuracy.verdict` per claim
 *     → returns the audit summary (verdict counts by certainty)
 *
 * If the Fish pipeline throws or the runtime hooks are missing, the
 * turn still completes — Fish is decoration on top, not a gate. The
 * cockpit UI surfaces a per-claim badge so the operator can see
 * whether any specific claim is SUPPORTED or UNVERIFIED.
 *
 * This module does NOT decide whether the agent's turn is COMPLETE.
 * That's the agent-loop / governance layer's job. Fish only annotates.
 */

const path = require('node:path');
let FISH = null;
try { FISH = require('./accuracy-fish-pipeline'); } catch (e) { FISH = null; }
let BRIDGE_BROADCAST = null;
try {
  const bridge = require(path.resolve(__dirname, '..', 'unified_api.js'));
  // unified_api exposes a broadcast() helper; if it isn't there, we no-op.
  BRIDGE_BROADCAST = (typeof bridge.broadcast === 'function') ? bridge.broadcast : null;
} catch (e) { BRIDGE_BROADCAST = null; }

const CERTAINTY_NORMALISED = new Set(['VERIFIED', 'SUPPORTED', 'UNCERTAIN', 'CONTRADICTED', 'STALE', 'UNTESTABLE']);

// Map Fish's raw certainty strings (mixed case, possibly invented labels)
// onto the canonical set. Anything unrecognised becomes UNCERTAIN.
const CERTAINTY_ALIAS = {
  verified: 'VERIFIED', confirmed: 'VERIFIED', demonstrated: 'VERIFIED', observed: 'VERIFIED', proven: 'VERIFIED',
  supported: 'SUPPORTED', likely: 'SUPPORTED', probably: 'SUPPORTED', generally: 'SUPPORTED', usually: 'SUPPORTED',
  speculative: 'UNCERTAIN', uncertain: 'UNCERTAIN', hedged: 'UNCERTAIN',
  contradicted: 'CONTRADICTED', false: 'CONTRADICTED',
  stale: 'STALE', outdated: 'STALE',
  untestable: 'UNTESTABLE', unknown: 'UNTESTABLE', unverifiable: 'UNTESTABLE',
};

function normaliseCertainty(s) {
  if (s == null) return 'UNCERTAIN';
  const trimmed = String(s).trim();
  if (!trimmed) return 'UNCERTAIN';
  const u = trimmed.toUpperCase();
  if (CERTAINTY_NORMALISED.has(u)) return u;
  // Map lowercase or alias forms to a canonical bucket.
  const lower = trimmed.toLowerCase();
  if (CERTAINTY_ALIAS[lower]) return CERTAINTY_ALIAS[lower];
  return 'UNCERTAIN';
}

/**
 * Emit a ledger event through the runtime broadcast channel if available.
 * Falls back to a console line so we never silently lose Fish output.
 */
function emitLedgerEvent(eventType, payload) {
  if (BRIDGE_BROADCAST) {
    try {
      BRIDGE_BROADCAST({ type: eventType, ...payload, ts: new Date().toISOString() });
      return;
    } catch (e) { /* fall through to console */ }
  }
  try {
    fishLogWrite(`${eventType} ${JSON.stringify(payload).slice(0, 200)}`);
  } catch { /* ignore */ }
}

/**
 * Extract claims from assistant content and emit per-claim verdicts.
 * Never throws. Returns a summary suitable for surfacing in the cockpit.
 */
function runFishOnAssistantTurn(opts) {
  const sessionId = opts.sessionId;
  const content = opts.content || '';
  const meta = opts.meta || {};
  const empty = {
    sessionId, claims: [], summary: { totalClaims: 0, byCertainty: {} },
    ranFish: !!FISH, ok: !!FISH, error: null,
  };
  if (!FISH) return empty;
  if (!content.trim()) return empty;

  let audit;
  try {
    audit = FISH.audit(content, {
      source: meta.source || 'chat',
      sessionId,
      jobCtx: meta.jobCtx || {},
      evidenceCtx: meta.evidenceCtx || {},
    });
  } catch (err) {
    // Fish failing must NEVER crash the turn.
    emitLedgerEvent('accuracy.fish_error', { sessionId, error: String(err && err.message || err) });
    return Object.assign(empty, { error: String(err && err.message || err), ok: false });
  }

  const claims = Array.isArray(audit && audit.claims) ? audit.claims : [];
  const summary = { totalClaims: claims.length, byCertainty: {} };
  // Normalise certainty on each claim returned to the caller too, so
  // the runtime surface only ever sees canonical buckets.
  for (const c of claims) {
    if (c && c.certainty != null) c.certainty = normaliseCertainty(c.certainty);
    if (c && c.verdict != null)   c.verdict   = normaliseCertainty(c.verdict);
  }
  for (const c of claims) {
    const rawCert = c && c.certainty;
    const cert = normaliseCertainty(rawCert);
    summary.byCertainty[cert] = (summary.byCertainty[cert] || 0) + 1;
    emitLedgerEvent('accuracy.claim', {
      sessionId,
      claimId: c.id,
      text: c.text,
      type: c.type,
      certainty: cert,
      rawCertainty: rawCert || null,
      role: 'assistant',
    });
    const verdictRaw = (c && c.verdict) || cert;
    const verdict = normaliseCertainty(verdictRaw);
    emitLedgerEvent('accuracy.verdict', {
      sessionId,
      claimId: c.id,
      verdict,
      rawVerdict: verdictRaw,
      confidence: typeof c.confidence === 'number' ? c.confidence : null,
    });
  }
  emitLedgerEvent('accuracy.turn_summary', {
    sessionId,
    claimCount: claims.length,
    byCertainty: summary.byCertainty,
  });

  return { sessionId, claims, summary, ranFish: true, ok: true, error: null };
}

/**
 * Run Fish on operator input too. Operators make factual claims ("the
 * Tower is online", "agent X completed Y") that should be verified before
 * being treated as memory.
 */
function runFishOnOperatorTurn(opts) {
  return runFishOnAssistantTurn({
    sessionId: opts.sessionId,
    content: opts.content || '',
    meta: Object.assign({}, opts.meta || {}, { source: opts.meta && opts.meta.source || 'operator' }),
  });
}

module.exports = {
  runFishOnAssistantTurn,
  runFishOnOperatorTurn,
  normaliseCertainty,
  CERTAINTY_NORMALISED: Array.from(CERTAINTY_NORMALISED),
};
