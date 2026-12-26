'use strict';
/**
 * lib/nosignups/drive.js — NoSignups browser driver.
 *
 * Per spec §"ROUTING ORDER": when the router matches a verified NoSignups
 * candidate, the agent either:
 *   (a) offers the tool to the operator (widget), or
 *   (b) drives it via browser automation under operator lease.
 *
 * This module composes existing `lib/browser-session.js` primitives:
 *   open(url) → click/type/evaluate/screenshot/observe → return captured state.
 *
 * NO new browser automation engine. NO upstream code. NO bundling.
 */

const catalogue = require('./catalogue');

// ── Action types ────────────────────────────────────────────────────────

const ALLOWED_ACTIONS = Object.freeze(['open', 'click', 'type', 'wait', 'screenshot', 'evaluate', 'observe']);

function validateActions(actions) {
  if (!Array.isArray(actions)) return { ok: false, reason: 'actions must be an array' };
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (!a || typeof a !== 'object') return { ok: false, reason: `action #${i} is not an object` };
    if (!ALLOWED_ACTIONS.includes(a.kind)) return { ok: false, reason: `action #${i} has unknown kind: ${a.kind}` };
    if (['click', 'wait'].includes(a.kind) && (typeof a.selector !== 'string' || !a.selector.trim())) {
      return { ok: false, reason: `action #${i} (${a.kind}) requires a non-empty selector` };
    }
    if (a.kind === 'type' && (typeof a.selector !== 'string' || !a.selector.trim())) {
      return { ok: false, reason: `action #${i} (type) requires a selector` };
    }
    if (a.kind === 'type' && typeof a.text !== 'string') {
      return { ok: false, reason: `action #${i} (type) requires a text string` };
    }
    if (a.kind === 'evaluate' && typeof a.expression !== 'string') {
      return { ok: false, reason: `action #${i} (evaluate) requires an expression string` };
    }
  }
  return { ok: true };
}

// ── Browser-session loader (with mock seam) ─────────────────────────────

/**
 * Load the browser-session module. Tests can pre-set globalThis.__NOSIGNUPS_BROWSER__
 * to a mock object exposing the primitives we need.
 */
function loadBrowserSession() {
  // If the test mock seam is set (any value, including null/undefined),
  // honour it — that lets tests prove fail-closed behaviour. We only fall
  // through to the real module when the seam was never touched.
  if ('__NOSIGNUPS_BROWSER__' in globalThis) return globalThis.__NOSIGNUPS_BROWSER__ || null;
  try { return require('../browser-session'); } catch { return null; }
}

/**
 * Validate that an entry is drivable per spec.
 */
function validateHealthEntry(entry) {
  if (!entry) return { ok: false, reason: 'entry is null' };
  if (entry.healthStatus === 'BROKEN') return { ok: false, reason: 'entry is BROKEN' };
  if (entry.classification === 'REJECT') return { ok: false, reason: 'entry is REJECT' };
  if (!entry.browserDrivable) return { ok: false, reason: 'entry is not browser-drivable' };
  if (entry.healthStatus !== 'VERIFIED') return { ok: false, reason: `entry not VERIFIED (got ${entry.healthStatus})` };
  if (typeof entry.liveUrl !== 'string' || !entry.liveUrl.trim()) {
    return { ok: false, reason: 'entry has no liveUrl' };
  }
  try {
    const u = new URL(entry.liveUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, reason: 'entry liveUrl is not http(s)' };
    }
  } catch {
    return { ok: false, reason: 'entry liveUrl is not a valid URL' };
  }
  return { ok: true };
}

// ── Drive loop ──────────────────────────────────────────────────────────

/**
 * Drive a NoSignups entry. Returns:
 *   { ok, entryId, screenshotPath?, observedState?, actionsRun, durationMs }
 *   { ok: false, reason }
 *
 * @param {object} opts
 * @param {string} opts.entryId          catalogue entry id
 * @param {Array}  [opts.actions=[]]    action sequence (defaults to open+observe)
 * @param {number} [opts.maxWaitMs=30000]
 * @param {string} [opts.agentId]
 * @param {string} [opts.sessionId]
 */
async function driveTool(opts = {}) {
  const { entryId, actions = [], maxWaitMs = 30000, agentId, sessionId } = opts;
  if (!entryId || typeof entryId !== 'string') {
    return { ok: false, reason: 'entryId is required' };
  }

  // Look up entry from current catalogue state.
  const allEntries = catalogue.getState().entries || [];
  const entry = allEntries.find(e => e.id === entryId);
  if (!entry) return { ok: false, reason: `no such entry: ${entryId}` };

  const validation = validateHealthEntry(entry);
  if (!validation.ok) return { ok: false, reason: validation.reason };

  const actionCheck = validateActions(actions);
  if (!actionCheck.ok) return { ok: false, reason: actionCheck.reason };

  const browser = loadBrowserSession();
  if (!browser || typeof browser.open !== 'function') {
    return { ok: false, reason: 'browser-session unavailable; cannot drive' };
  }

  const startedAt = Date.now();
  const trace = [];
  let screenshotPath = null;
  let observedState = null;
  let actionsRun = 0;

  try {
    // Default action sequence: open + observe.
    const effectiveActions = actions.length > 0
      ? actions
      : [{ kind: 'open', url: entry.liveUrl }, { kind: 'observe' }];

    for (let i = 0; i < effectiveActions.length; i++) {
      const a = effectiveActions[i];
      const elapsed = Date.now() - startedAt;
      if (elapsed > maxWaitMs) {
        return { ok: false, reason: `maxWaitMs exceeded at action #${i}`, actionsRun, durationMs: elapsed };
      }
      const r = await runAction(browser, a, entry);
      trace.push({ i, kind: a.kind, ok: r.ok, detail: r.detail || null });
      if (!r.ok) {
        return {
          ok: false, reason: `action #${i} (${a.kind}) failed: ${r.reason || 'unknown'}`,
          actionsRun, trace, durationMs: Date.now() - startedAt,
        };
      }
      if (r.screenshotPath) screenshotPath = r.screenshotPath;
      if (r.observedState) observedState = r.observedState;
      actionsRun++;
    }

    return {
      ok: true,
      entryId,
      screenshotPath,
      observedState,
      actionsRun,
      trace,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'drive threw: ' + (err.message || String(err)),
      actionsRun,
      trace,
      durationMs: Date.now() - startedAt,
    };
  }
}

/**
 * Run a single action against the browser session. Returns
 *   { ok, detail?, screenshotPath?, observedState?, reason? }
 */
async function runAction(browser, action, entry) {
  switch (action.kind) {
    case 'open': {
      const url = action.url || entry.liveUrl;
      const r = await browser.open(url).catch(e => ({ ok: false, error: e.message }));
      return r && r.ok !== false
        ? { ok: true, detail: `opened ${url}` }
        : { ok: false, reason: (r && r.error) || 'open failed' };
    }
    case 'click': {
      if (typeof browser.click !== 'function') return { ok: false, reason: 'browser.click not available' };
      const r = await browser.click(action.selector).catch(e => ({ ok: false, error: e.message }));
      return r && r.ok !== false
        ? { ok: true, detail: `clicked ${action.selector}` }
        : { ok: false, reason: (r && r.error) || 'click failed' };
    }
    case 'type': {
      if (typeof browser.type !== 'function') return { ok: false, reason: 'browser.type not available' };
      const r = await browser.type(action.selector, action.text).catch(e => ({ ok: false, error: e.message }));
      return r && r.ok !== false
        ? { ok: true, detail: `typed into ${action.selector}` }
        : { ok: false, reason: (r && r.error) || 'type failed' };
    }
    case 'wait': {
      if (typeof browser.waitForSelector !== 'function') {
        // Fallback: a fixed sleep if the browser session doesn't expose waitForSelector.
        const ms = Number.isFinite(action.timeout) ? action.timeout : 1000;
        await new Promise(r => setTimeout(r, Math.min(ms, 5000)));
        return { ok: true, detail: `waited ${ms}ms (fallback sleep)` };
      }
      const ms = Number.isFinite(action.timeout) ? action.timeout : 5000;
      const r = await browser.waitForSelector(action.selector, ms).catch(e => ({ ok: false, error: e.message }));
      return r && r.ok !== false
        ? { ok: true, detail: `waited for ${action.selector}` }
        : { ok: false, reason: (r && r.error) || 'wait timed out' };
    }
    case 'screenshot': {
      if (typeof browser.screenshot !== 'function') return { ok: false, reason: 'browser.screenshot not available' };
      const name = action.name || ('nosignups-' + Date.now() + '.png');
      const r = await browser.screenshot({ name }).catch(e => ({ ok: false, error: e.message }));
      if (r && r.ok !== false) {
        const p = (r && r.path) || (r && r.filePath) || null;
        return { ok: true, detail: `screenshot ${name}`, screenshotPath: p };
      }
      return { ok: false, reason: (r && r.error) || 'screenshot failed' };
    }
    case 'evaluate': {
      if (typeof browser.evaluate !== 'function') return { ok: false, reason: 'browser.evaluate not available' };
      const r = await browser.evaluate(action.expression).catch(e => ({ ok: false, error: e.message }));
      return r && r.ok !== false
        ? { ok: true, detail: `evaluated expression` }
        : { ok: false, reason: (r && r.error) || 'evaluate failed' };
    }
    case 'observe': {
      if (typeof browser.observe !== 'function') return { ok: false, reason: 'browser.observe not available' };
      const r = await browser.observe().catch(e => ({ ok: false, error: e.message }));
      return r && r.ok !== false
        ? { ok: true, detail: 'observed page', observedState: r }
        : { ok: false, reason: (r && r.error) || 'observe failed' };
    }
    default:
      return { ok: false, reason: `unsupported action: ${action.kind}` };
  }
}

/**
 * Capture the current page state (read-only). Used by the widget's "preview"
 * affordance and by drive loops that want a snapshot before the next action.
 */
async function observePage() {
  const browser = loadBrowserSession();
  if (!browser || typeof browser.observe !== 'function') {
    return { ok: false, reason: 'browser.observe not available' };
  }
  try {
    const r = await browser.observe();
    return r && r.ok !== false
      ? { ok: true, observedState: r }
      : { ok: false, reason: (r && r.error) || 'observe failed' };
  } catch (e) {
    return { ok: false, reason: 'observe threw: ' + e.message };
  }
}

module.exports = {
  driveTool,
  observePage,
  validateHealthEntry,
  validateActions,
  ALLOWED_ACTIONS,
  // exports for tests
  runAction,
  loadBrowserSession,
};
