'use strict';

/**
 * lib/learning/gap-ledger.js — Gap Ledger
 *
 * Persistent ledger of repeated failure patterns.
 * A gap is only recorded when corroborated across independent sessions.
 * A gap is only closed when subsequent evidence shows resolution.
 *
 * Evidence threshold: 3 independent sessions before a gap is opened.
 * Resolution threshold: 3 consecutive successful runs.
 */

const fs = require('fs');
const path = require('path');

const LEDGER_FILE = path.join(__dirname, '..', '..', 'data', 'learning', 'gap-ledger.json');
const LOG_FILE = path.join(__dirname, '..', '..', 'var', 'learning-gap-ledger.log');

function ensureDir() {
  const dir = path.dirname(LEDGER_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadLedger() {
  ensureDir();
  if (!fs.existsSync(LEDGER_FILE)) return { version: 1, gaps: {}, openedAt: {} };
  try {
    return JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  } catch (_) {
    return { version: 1, gaps: {}, openedAt: {} };
  }
}

function saveLedger(ledger) {
  ensureDir();
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(ledger, null, 2), 'utf8');
}

function makeKey(pattern) {
  // Normalise so the same failure in different sessions maps to one key
  return pattern.toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/**
 * Record a gap occurrence from one session.
 * Opens a gap entry when CORROBORATION_THRESHOLD independent sessions report it.
 *
 * @param {string} sessionId - to prevent double-counting within same session
 * @param {string} pattern - human-readable failure description
 * @param {object} evidence - { transcript, tool, error, receipt }
 * @returns {object} { gapId, wasOpened, wasCorroborated }
 */
function recordGap(sessionId, pattern, evidence = {}) {
  const ledger = loadLedger();
  const key = makeKey(pattern);
  const now = Date.now();

  if (!ledger.gaps[key]) {
    ledger.gaps[key] = {
      key,
      pattern,
      sessions: [],
      evidence: [],
      openedAt: null,
      closedAt: null,
      status: 'latent',    // latent → corroborated → open → closed
      resolution: null,
      resolvedRuns: 0,
    };
  }

  const gap = ledger.gaps[key];

  // One entry per session maximum
  if (gap.sessions.includes(sessionId)) {
    safeLog('GAP', `gap ${key} already has session ${sessionId}, skipping`);
    return { gapId: key, wasOpened: false, wasCorroborated: false };
  }

  gap.sessions.push(sessionId);
  gap.evidence.push({
    sessionId,
    transcript: (evidence.transcript || '').slice(0, 300),
    tool: evidence.tool || null,
    error: evidence.error || null,
    receiptId: evidence.receiptId || null,
    timestamp: now,
  });

  const CORROBORATION_THRESHOLD = 3;
  if (gap.status === 'latent' && gap.sessions.length >= CORROBORATION_THRESHOLD) {
    gap.status = 'open';
    gap.openedAt = now;
    safeLog('GAP', `gap OPENED: ${key} (${gap.sessions.length} sessions)`);
  } else {
    safeLog('GAP', `gap corroborated: ${key} (${gap.sessions.length}/${CORROBORATION_THRESHOLD})`);
  }

  saveLedger(ledger);
  return {
    gapId: key,
    wasOpened: gap.status === 'open' && gap.openedAt === now,
    wasCorroborated: gap.sessions.length >= CORROBORATION_THRESHOLD,
  };
}

/**
 * Record a successful resolution attempt for an open gap.
 * Closes the gap after RESOLUTION_THRESHOLD consecutive successes.
 *
 * @param {string} gapId - gap key
 * @param {string} sessionId - session reporting success
 * @param {object} resolution - what fixed it
 * @returns {object} { closed }
 */
function recordResolution(gapId, sessionId, resolution = {}) {
  const ledger = loadLedger();
  const key = makeKey(gapId); // gapId may be the pattern string or the key

  // Find by key or by pattern match
  const found = ledger.gaps[key] || Object.values(ledger.gaps).find(g => g.pattern === gapId || makeKey(g.pattern) === key);
  if (!found) return { closed: false, reason: 'gap_not_found' };

  const gap = found;
  if (gap.status === 'closed') return { closed: false, reason: 'already_closed' };

  gap.resolvedRuns = (gap.resolvedRuns || 0) + 1;
  gap.lastResolutionAttempt = { sessionId, resolution, timestamp: Date.now() };

  const RESOLUTION_THRESHOLD = 3;
  if (gap.resolvedRuns >= RESOLUTION_THRESHOLD) {
    gap.status = 'closed';
    gap.closedAt = Date.now();
    gap.resolution = resolution.fix || 'resolved after ' + gap.resolvedRuns + ' successful runs';
    safeLog('GAP', `gap CLOSED: ${key}`);
    saveLedger(ledger);
    return { closed: true };
  }

  saveLedger(ledger);
  return { closed: false, resolvedRuns: gap.resolvedRuns, needed: RESOLUTION_THRESHOLD };
}

/**
 * Get all open gaps, sorted by evidence count descending.
 */
function getOpenGaps() {
  const ledger = loadLedger();
  return Object.values(ledger.gaps)
    .filter(g => g.status === 'open')
    .sort((a, b) => (b.evidence?.length || 0) - (a.evidence?.length || 0));
}

/**
 * Get gap summary for proposal generation.
 */
function getGapSummary() {
  const ledger = loadLedger();
  const open = Object.values(ledger.gaps).filter(g => g.status === 'open');
  const latent = Object.values(ledger.gaps).filter(g => g.status === 'latent');
  const closed = Object.values(ledger.gaps).filter(g => g.status === 'closed');
  return {
    open: open.length,
    latent: latent.length,
    closed: closed.length,
    openGaps: open.map(g => ({
      key: g.key,
      pattern: g.pattern,
      sessions: g.sessions.length,
      openedAt: g.openedAt,
    })),
  };
}

function safeLog(tag, msg) {
  try {
    const entry = `[${new Date().toISOString()}] [${tag}] ${msg}\n`;
    fs.appendFileSync(LOG_FILE, entry, 'utf8');
  } catch (_) {}
}

module.exports = {
  recordGap,
  recordResolution,
  getOpenGaps,
  getGapSummary,
  makeKey,
};
