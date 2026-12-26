'use strict';
/**
 * lib/nosignups/router.js — NoSignups router hook for the agent loop.
 *
 * Per spec `docs/PURPTOOLS_NOSIGNUPS_ROUTER_SPEC.md`:
 *
 *   USER TASK → native PurpClaw tool?  YES → use
 *             → installed plugin?       YES → use
 *             → verified NoSignups?     YES → offer/drive via browser automation
 *             → web research / explain unavailable
 *
 * The router is the LAST entry in the chain. Native + plugin tools ALWAYS win.
 * It exists so that when an LLM emits a tool name the runtime doesn't have
 * (e.g. "compress_pdf"), the agent doesn't fail silently — it gets routed to a
 * verified NoSignups candidate that DOES handle it.
 *
 * Every decision is recorded via `catalogue.recordDecision` for provenance.
 */

const catalogue = require('./catalogue');

// ── Tool-name normalization ─────────────────────────────────────────────

/**
 * Canonicalise a candidate tool name into search tokens.
 *   "compress_pdf"  → ["compress", "pdf"]
 *   "image-convert" → ["image", "convert"]
 *   "diagram.draw"  → ["diagram", "draw"]
 */
function tokenize(s) {
  return String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// ── Tool listing (best-effort, never throws) ────────────────────────────

/**
 * Get the set of tool names already claimed by the runtime.
 * Tries the canonical lib/tools registry, falls back to an empty set if
 * the registry can't be loaded (e.g. during test isolation).
 */
function listNativeToolNames() {
  try {
    const reg = require('../tools');
    if (reg && typeof reg.list === 'function') {
      return new Set(reg.list().map(t => String(t.name || '').toLowerCase()));
    }
  } catch { /* fall through */ }
  return new Set();
}

// ── Router ──────────────────────────────────────────────────────────────

/**
 * tryRoutedDispatch — the agent-loop hook. Mirrors the signature of
 * `lib/control/agent-loop-bridge.tryRoutedDispatch`.
 *
 * Returns one of:
 *   { handled: false }                                            — caller falls through
 *   { handled: true, route: 'nosignups_drive', entry, score, matchedOn, args }
 *
 * NEVER overrides a native OR plugin tool. If the tool name matches a native
 * tool, returns {handled:false} AND records a NATIVE_WINS decision so the
 * provenance log shows the chain correctly.
 */
async function tryRoutedDispatch(toolName, args, toolContext = {}) {
  const name = String(toolName || '').trim();
  const lower = name.toLowerCase();
  const { agentId, sessionId } = toolContext;

  // Empty / non-string tool names never route.
  if (!lower) {
    return { handled: false };
  }

  // 1. Native / plugin ALWAYS wins. If the runtime claims this name, log it
  //    for the provenance chain and bail.
  const native = listNativeToolNames();
  if (native.has(lower)) {
    catalogue.recordDecision({
      entryId: null,
      decision: 'NATIVE_WINS',
      reason: `native tool claims name '${lower}'; nosignups not consulted`,
      agentId, sessionId, query: lower,
    });
    return { handled: false };
  }

  // 2. Try to find a NoSignups candidate that matches the tool name.
  //    First, make sure the catalogue is loaded. If the in-memory state is
  //    already LOADED (test seed or prior load), skip reload — otherwise load
  //    from cache or network.
  const cur = catalogue.getState();
  if (cur.phase === 'EMPTY' || cur.entries.length === 0) {
    await catalogue.loadCatalogue({ allowNetwork: toolContext.allowNetwork !== false });
  }
  // The catalogue's search splits on whitespace; tool names like
  // "compress_pdf" need splitting on non-alphanumerics first so each fragment
  // ("compress", "pdf") contributes to the score independently.
  const searchQuery = tokenize(name).join(' ');
  const hits = catalogue.search(searchQuery, { limit: 5 });

  if (hits.length === 0) {
    catalogue.recordDecision({
      entryId: null,
      decision: 'NOT_FOUND',
      reason: `no catalogue entry matches '${name}'`,
      agentId, sessionId, query: name,
    });
    return { handled: false };
  }

  // 3. Best hit. REJECT / BROKEN entries cannot be served — record and bail.
  const best = hits[0];
  if (best.entry.healthStatus === 'BROKEN'
      || best.entry.classification === 'REJECT'
      || best.score <= 0) {
    catalogue.recordDecision({
      entryId: best.entry.id,
      decision: 'REJECTED',
      reason: `best hit '${best.entry.id}' is ${best.entry.healthStatus}/${best.entry.classification}; score=${best.score}`,
      agentId, sessionId, query: name,
    });
    return { handled: false };
  }

  // 4. Offer / drive via the browser driver. Caller (agent loop) decides
  //    whether to actually invoke driveTool() based on operator confirmation.
  catalogue.recordDecision({
    entryId: best.entry.id,
    decision: 'OFFERED',
    reason: `matched via ${best.matchedOn} (score=${best.score}); routing to nosignups_drive`,
    agentId, sessionId, query: name,
  });
  return {
    handled: true,
    route: 'nosignups_drive',
    entry: best.entry,
    score: best.score,
    matchedOn: best.matchedOn,
    args: args || {},
  };
}

/**
 * Manual entry resolution (operator-driven search, e.g. from the widget).
 */
function resolveEntry(query, opts = {}) {
  const hits = catalogue.search(query, opts);
  return hits.length > 0 ? hits[0].entry : null;
}

/**
 * Direct decision recorder (the driver uses this when actually invoking).
 */
function recordDriven({ entryId, ok, reason, agentId, sessionId }) {
  return catalogue.recordDecision({
    entryId,
    decision: ok ? 'DRIVEN' : 'DRIVE_FAILED',
    reason: reason || (ok ? 'drive succeeded' : 'drive failed'),
    agentId, sessionId,
  });
}

module.exports = {
  tryRoutedDispatch,
  resolveEntry,
  recordDriven,
  // helpers (exported for tests)
  tokenize,
  listNativeToolNames,
};
