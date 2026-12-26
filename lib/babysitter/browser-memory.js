'use strict';
/**
 * lib/babysitter/browser-memory.js — procedural memory + session identity +
 * machine-readable approval state for PurpClaw's browser tools.
 *
 * B1 SUCCESS MEMORY
 *   Every browser tool call records an outcome receipt (tool, args digest,
 *   url, ok/error) into var/browser-memory/receipts.jsonl. A queryable view
 *   answers "how do I do X on site Y" from what actually WORKED before.
 *   Receipts are append-only; memory is derived by folding receipts.
 *
 * B2 SESSION IDENTITY / AFFINITY (enforced, not advisory)
 *   The persistent browser gets a stable browser_id. The authority for "which
 *   browser is live right now" is lib/browse-policy.js; this module mirrors it
 *   into var/browser-memory/session.json and stamps every receipt with the id
 *   it ran under. A caller holding a browserId asks checkAffinity() and gets a
 *   machine-readable verdict; enforceAffinity() is the gate tools should sit
 *   behind so a stale id (browser relaunched since) is REFUSED instead of
 *   silently acting on the wrong page.
 *
 * B3 APPROVAL STATE
 *   Wraps permission-manager.evaluate() into a machine-readable verdict:
 *   { decision: ALLOW|DENY|APPROVAL_REQUIRED, reason, profile, explicit }
 *   so surfaces (Sam/XiaoZhi/CLI) never re-implement the ask/deny logic.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA = require('../paths').DATA_ROOT;
const MEM_DIR = path.join(DATA, 'browser-memory');
const RECEIPTS = path.join(MEM_DIR, 'receipts.jsonl');
const SESSION_FILE = path.join(MEM_DIR, 'session.json');
const MAX_RECEIPTS = 5000;
// Half-life of a receipt's usefulness, in days. Successes fade rather than
// vanishing: a page that worked a week ago is better evidence than one from
// last quarter, but not equal to one from an hour ago. Exposed as RECALL_HALF_LIFE_DAYS
// so tuning does not mean editing the ranking maths.
const RECALL_HALF_LIFE_DAYS = 14;

function ensureDir() {
  try { fs.mkdirSync(MEM_DIR, { recursive: true }); } catch { /* exists */ }
}

/**
 * Lazy handle on lib/browse-policy.js — the owner of live session truth.
 * Required inside call sites (never at module load) because the policy module
 * is loaded and torn down independently; if it is absent or throws, callers
 * fall back to the session.json mirror instead of failing.
 * @returns {object|null}
 */
function policy() {
  try { return require('../browse-policy'); } catch { return null; }
}

/** The session as the policy module sees it, or null when it cannot answer. */
function policySession() {
  const p = policy();
  if (!p || typeof p.getSession !== 'function') return null;
  try {
    const s = p.getSession();
    return s && s.browserId ? s : null;
  } catch { return null; }
}

// ── B1: receipts ────────────────────────────────────────────────────────

/**
 * Append one outcome receipt for a browser tool call.
 *
 * Every receipt is stamped with the browserId it ran under. That link is what
 * makes memory honest: a recipe learned in a dead browser session must not be
 * replayed against a freshly relaunched one as if it were the same session,
 * so recall() reports the id and the caller can re-acquire.
 *
 * Never throws — a memory write must not break the tool call it describes.
 * @param {{tool: string, args?: object|null, url?: string|null, ok: boolean, error?: string|null, browserId?: string|null}} entry
 * @returns {{recorded: boolean, receipt?: object, error?: string}}
 */
function recordReceipt({ tool, args = null, url = null, ok, error = null, browserId = null }) {
  ensureDir();
  const receipt = {
    ts: new Date().toISOString(),
    tool,
    url,
    ok: !!ok,
    error: error || null,
    // Stamp the session this outcome belongs to. Falls back to the live
    // session id so unstamped callers still produce attributable memory.
    browserId: browserId || getSession().browserId || null,
    argsDigest: args ? crypto.createHash('sha1').update(JSON.stringify(args)).digest('hex').slice(0, 10) : null,
  };
  try {
    // Cap: rewrite in place when over budget (jsonl stays bounded).
    let lines = [];
    if (fs.existsSync(RECEIPTS)) {
      lines = fs.readFileSync(RECEIPTS, 'utf8').split('\n').filter(Boolean);
      if (lines.length >= MAX_RECEIPTS) lines = lines.slice(-Math.floor(MAX_RECEIPTS / 2));
    }
    lines.push(JSON.stringify(receipt));
    fs.writeFileSync(RECEIPTS, lines.join('\n') + '\n');
  } catch (e) {
    return { recorded: false, error: e.message };
  }
  return { recorded: true, receipt };
}

/**
 * Exponential recency weight for a receipt: 1.0 at time of writing, 0.5 after
 * one half-life, 0.25 after two. Age is floored at 0 so clock skew between
 * writer and reader can never produce a negative weight that inverts ranking.
 * @param {string} ts ISO timestamp from the receipt
 * @param {number} [now] epoch ms, injectable so ranking is testable
 * @param {number} [halfLifeDays] decay half-life in days
 * @returns {number} weight in [0, 1]
 */
function recencyWeight(ts, now = Date.now(), halfLifeDays = RECALL_HALF_LIFE_DAYS) {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return 0; // undated receipt carries no recency evidence
  const halfLife = Math.max(0.5, Number(halfLifeDays) || RECALL_HALF_LIFE_DAYS) * 86400000;
  return Math.pow(0.5, Math.max(0, now - t) / halfLife);
}

/**
 * Fold receipts into procedural memory, ranked by recency rather than by
 * recency-of-append.
 *
 * A plain "last N successes" list is wrong under repetition: ten identical
 * clicks on one page bury the one recipe that worked on a site visited once.
 * Each receipt is therefore weighted by exponential decay on its age, so
 * memory prefers what worked recently, and a pair that mostly failed sinks
 * instead of accumulating volume.
 *
 * recipes[0] is deliberately the single most recent success: callers use it
 * as "the URL the browser is on now" (see tools-pc.js lastUrl()), and that
 * answer must stay exact rather than merely well-scored. The rest rank by
 * weighted score.
 *
 * @param {{url?: string|null, tool?: string|null, limit?: number, halfLifeDays?: number, now?: number}} query
 * @returns {{recipes: object[], stats: object[], lastUrl: string|null, browserId: string|null, halfLifeDays: number}}
 */
function recall({ url = null, tool = null, limit = 20, halfLifeDays = RECALL_HALF_LIFE_DAYS, now = Date.now() } = {}) {
  const halfLife = Math.max(0.5, Number(halfLifeDays) || RECALL_HALF_LIFE_DAYS);
  const weightOf = (ts) => recencyWeight(ts, now, halfLife);

  const liveId = (() => { try { return getSession().browserId || null; } catch { return null; } })();

  if (!fs.existsSync(RECEIPTS)) return { recipes: [], stats: [], lastUrl: null, browserId: liveId, halfLifeDays: halfLife / 86400000 };
  const hostOf = (u) => { try { return new URL(u).host; } catch { return null; } };
  const wantHost = url ? hostOf(url) : null;

  let lines;
  try { lines = fs.readFileSync(RECEIPTS, 'utf8').split('\n').filter(Boolean); }
  catch { return { recipes: [], stats: [], lastUrl: null, browserId: liveId, halfLifeDays: halfLife / 86400000 }; }

  const rows = [];
  for (const line of lines) {
    try {
      const r = JSON.parse(line);
      if (!r || typeof r !== 'object') continue;
      if (tool && r.tool !== tool) continue;
      const host = hostOf(r.url);
      if (wantHost && host !== wantHost) continue;
      // Every downstream comparison sorts on `time`, never on the raw string:
      // a legacy or hand-written receipt can lack ts entirely, and lexical
      // comparison of ISO strings is both slower and wrong once a field is
      // missing or differently formatted.
      const parsed = Date.parse(r.ts);
      const time = Number.isFinite(parsed) ? parsed : 0;
      rows.push({ ...r, host, ts: r.ts || null, time, weight: weightOf(r.ts) });
    } catch { /* skip malformed */ }
  }

  // stats per tool+host: raw counts for humans, weighted counts for ranking.
  const agg = new Map();
  for (const r of rows) {
    const key = `${r.tool}@${r.host || 'unknown'}`;
    if (!agg.has(key)) {
      agg.set(key, {
        key, tool: r.tool, host: r.host,
        ok: 0, fail: 0, weightedOk: 0, weightedFail: 0,
        lastOk: null, lastError: null, lastSeen: null, lastOkAt: 0, lastSeenAt: 0, browserId: null,
      });
    }
    const s = agg.get(key);
    if (r.ok) { s.ok++; s.weightedOk += r.weight; if (!s.lastOk || r.time > s.lastOkAt) { s.lastOk = r.ts; s.lastOkAt = r.time; } }
    else { s.fail++; s.weightedFail += r.weight; if (r.error) s.lastError = r.error; }
    if (r.time >= s.lastSeenAt) { s.lastSeenAt = r.time; s.lastSeen = r.ts; }
    if (!s.browserId && r.browserId) s.browserId = r.browserId;
  }

  const stats = [...agg.values()].map(s => {
    const evidence = s.weightedOk + s.weightedFail;
    return {
      ...s,
      // 0 when there is no evidence yet, rather than NaN from 0/0.
      successRate: evidence > 0 ? s.weightedOk / evidence : 0,
      // Successes minus failures in weighted space: a pair that fails often
      // ranks below a pair with equal evidence that mostly works.
      score: s.weightedOk - s.weightedFail,
      sameSession: !!liveId && s.browserId === liveId,
    };
  }).sort((a, b) => b.score - a.score || b.lastSeenAt - a.lastSeenAt).slice(0, limit);

  // One recipe per tool+host: the most recent success is the actionable one,
  // repeats of the same pair add no information the caller did not have.
  const best = new Map();
  let newestOk = null;
  for (const r of rows) {
    if (!r.ok) continue;
    const key = `${r.tool}@${r.host || 'unknown'}`;
    const cur = best.get(key);
    if (!cur || r.time > cur.time) best.set(key, r);
    if (!newestOk || r.time > newestOk.time) newestOk = r;
  }

  const toRecipe = (r) => ({
    tool: r.tool,
    host: r.host,
    url: r.url,
    when: r.ts,
    weight: Number(r.weight.toFixed(4)),
    browserId: r.browserId || null,
    sameSession: !!liveId && r.browserId === liveId,
  });

  const ranked = [...best.values()]
    .sort((a, b) => b.weight - a.weight || b.time - a.time)
    .map(toRecipe);

  // Keep the true newest success pinned at index 0 (see JSDoc: lastUrl contract).
  if (newestOk) {
    const pinned = toRecipe(newestOk);
    const i = ranked.findIndex(x => x.tool === pinned.tool && x.host === pinned.host);
    if (i > 0) ranked.unshift(...ranked.splice(i, 1));
    else if (i === -1) ranked.unshift(pinned);
    else ranked[0] = pinned;
  }

  return {
    recipes: ranked.slice(0, limit),
    stats,
    lastUrl: newestOk ? newestOk.url : null,
    browserId: liveId,
    halfLifeDays: halfLife / 86400000,
  };
}

// ── B2: session identity ────────────────────────────────────────────────

/**
 * The live session, reconciled with lib/browse-policy.js.
 *
 * The policy module owns truth about which browser is running; session.json is
 * this module's durable mirror. When policy answers with a different id the
 * mirror is stale (browser relaunched) and gets adopted from policy, so an
 * affinity check can never pass against a dead session just because the local
 * file was never updated.
 *
 * @returns {{browserId: string, mintedAt?: string, lastActiveAt?: string, lastUrl?: string, source: string}}
 */
function getSession() {
  ensureDir();

  let mirror = null;
  try {
    const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    if (s && s.browserId) mirror = s;
  } catch { /* missing or corrupt: mint/adopt below */ }

  const authoritative = policySession();
  if (authoritative) {
    const merged = { ...(mirror || {}), ...authoritative, source: 'browse-policy' };
    // Persist the adoption so a later call with policy absent still sees it.
    if (!mirror || mirror.browserId !== authoritative.browserId) {
      try { fs.writeFileSync(SESSION_FILE, JSON.stringify(merged, null, 2)); } catch { /* read-only fs */ }
    }
    return merged;
  }

  if (mirror) return { ...mirror, source: 'session-file' };
  const fresh = { browserId: crypto.randomUUID(), mintedAt: new Date().toISOString(), source: 'minted' };
  try { fs.writeFileSync(SESSION_FILE, JSON.stringify(fresh, null, 2)); } catch { /* read-only fs */ }
  return fresh;
}

/**
 * Stamp the session after a successful launch/open.
 * @param {object} [extra] fields to merge in (e.g. { lastUrl })
 * @returns {object} the stamped session
 */
function touchSession(extra = {}) {
  const s = { ...getSession(), ...extra, lastActiveAt: new Date().toISOString() };
  try { fs.writeFileSync(SESSION_FILE, JSON.stringify(s, null, 2)); } catch { /* ignore */ }
  return s;
}

/**
 * Affinity check: does the caller's browserId still match the live session?
 *
 * Returns a machine-readable verdict. MISMATCH means the caller's handle is
 * stale (the browser was relaunched since it was acquired) and the caller MUST
 * re-acquire via observe/tabs before acting. UNKNOWN means no id was supplied —
 * reported explicitly rather than passing as MATCH, so a caller that cannot
 * prove affinity is distinguishable from one that proved it.
 *
 * @param {string|null|undefined} browserId
 * @returns {{affinity: 'MATCH'|'MISMATCH'|'UNKNOWN', browserId?: string, expected?: string, got?: string|null, source?: string, hint?: string}}
 */
function checkAffinity(browserId) {
  const s = getSession();
  const live = s.browserId;
  const got = browserId == null || browserId === '' ? null : String(browserId);
  if (got === null) {
    return {
      affinity: 'UNKNOWN', browserId: live, got: null, source: s.source,
      hint: 'no browserId supplied — pass the id returned by browser_open/browser_observe, or use browser_observe to acquire one',
    };
  }
  if (got === live) return { affinity: 'MATCH', browserId: live, source: s.source };
  return {
    affinity: 'MISMATCH', expected: live, got, source: s.source,
    hint: 'call browser_observe or browser_tabs to re-acquire current session id',
  };
}

/**
 * Affinity GATE. Tools sit behind this rather than calling checkAffinity and
 * re-implementing the decision.
 *
 * Enforcement, not advice: when a caller presents a stale browserId the action
 * must not run against whatever page happens to be in front of it. `require`
 * (default true) turns an unknown/mismatched id into a refusal. Callers that
 * legitimately have no session handle yet pass require:false and still get the
 * verdict, so the decision is auditable rather than implicit.
 *
 * @param {string|null|undefined} browserId
 * @param {{require?: boolean, tool?: string, reason?: string}} [opts]
 * @returns {{allowed: boolean, verdict: object, tool?: string, reason?: string}}
 */
function enforceAffinity(browserId, opts = {}) {
  const { require: mustMatch = true, tool = null, reason = null } = opts;
  const verdict = checkAffinity(browserId);
  const compatible = verdict.affinity === 'MATCH' || !mustMatch;
  return {
    allowed: compatible,
    verdict,
    tool: tool || null,
    reason: compatible ? (reason || null) : (reason || verdict.hint),
  };
}

// ── B3: approval verdicts ───────────────────────────────────────────────

/**
 * Machine-readable approval verdict for a tool call.
 *
 * Profiling happens BEFORE the operator bypass: a denied tool stays denied even
 * when the operator asked for it, so "operator-initiated" cannot quietly widen
 * a profile's reach. Only an ask/confirm action is bypassable.
 *
 * @param {string} toolName
 * @param {{profile?: string, operatorInitiated?: boolean}} [context]
 * @returns {{decision: 'ALLOW'|'DENY'|'APPROVAL_REQUIRED', reason: string, profile: string, explicit: boolean}}
 */
function approvalState(toolName, context = {}) {
  const pm = require('../permission-manager');
  const r = pm.evaluate(context.profile || 'standard', toolName);
  if (r.action === 'allow') return { decision: 'ALLOW', reason: 'profile allows', profile: r.profile, explicit: r.explicit };
  if (r.action === 'deny') return { decision: 'DENY', reason: 'profile denies', profile: r.profile, explicit: r.explicit };
  if (context.operatorInitiated === true) return { decision: 'ALLOW', reason: 'operator-initiated bypass', profile: r.profile, explicit: false };
  return { decision: 'APPROVAL_REQUIRED', reason: `profile "${r.profile}" requires ${r.action}`, profile: r.profile, explicit: r.explicit };
}

module.exports = {
  recordReceipt,
  recall,
  recencyWeight,
  getSession,
  touchSession,
  checkAffinity,
  enforceAffinity,
  approvalState,
  MEM_DIR,
  RECEIPTS,
  SESSION_FILE,
  RECALL_HALF_LIFE_DAYS,
};
