'use strict';

/**
 * lib/learning/collector.js — Session Collector
 *
 * Collects agent sessions from multiple sources for evidence analysis.
 * Sources: PurpClaw WorkSessions, Hermes SQLite, external (Claude/Codex/Grok/Cursor).
 *
 * LEARNING ≠ LOGGING
 * A session is only useful for learning if it contains:
 *   - tool calls + outcomes
 *   - verification receipts
 *   - measurable outcomes
 *
 * Architecture:
 *   SessionCollector → Distiller → EvidenceAnalyzer → GapLedger → GradientFold → Proposal → HumanGate
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ── Source adapters ──────────────────────────────────────────────────────────

/** PurpClaw WorkSession — primary source, already has receipts + verification */
async function collectPurpSessions({ since = 0, limit = 50 } = {}) {
  const sessions = [];
  try {
    const { SessionRepository } = require('../session-repository');
    const repo = new SessionRepository();
    const rows = repo.listSince(since, limit);
    for (const row of rows) {
      sessions.push({
        source: 'purpclaw',
        sessionId: row.session_id,
        startedAt: row.created_at,
        endedAt: row.updated_at,
        turns: row.turn_count || 0,
        provider: row.provider || null,
        model: row.model || null,
        workspace: row.workspace || null,
        hasReceipts: row.receipt_count > 0,
        hasVerification: row.verification_count > 0,
        outcome: row.outcome || null,       // 'success'|'failure'|'cancelled'|null
        qualityScore: row.quality_score || null,
        // Raw transcript for distillation
        transcript: row.transcript || [],
        // Receipts for strong evidence
        receipts: row.receipts || [],
      });
    }
  } catch (e) {
    safeLog('COLLECT', 'PurpClaw collector failed: ' + e.message);
  }
  return sessions;
}

/** Hermes SQLite adapter — reads ~/.hermes/state.db directly */
async function collectHermesSessions({ since = 0, limit = 50 } = {}) {
  const sessions = [];
  try {
    const HermesState = require('../runtime/hermes-state');
    const hs = new HermesState();
    const rows = hs.listRecentSessions(since, limit);
    for (const row of rows) {
      // Exclude gateway/cron/WhatsApp — wrong cwd attribution
      if (row.type === 'gateway' || row.type === 'cron' || row.type === 'whatsapp') continue;
      sessions.push({
        source: 'hermes',
        sessionId: row.id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        turns: row.turn_count || 0,
        provider: row.provider || null,
        model: row.model || null,
        workspace: row.cwd || null,
        type: row.type || null,
        outcome: row.outcome || null,
        transcript: row.transcript || [],
      });
    }
  } catch (e) {
    safeLog('COLLECT', 'Hermes collector skipped: ' + e.message);
  }
  return sessions;
}

/** Stub adapters — implemented by backpass research donor */
async function collectClaudeSessions(opts) {
  safeLog('COLLECT', 'Claude adapter: not yet wired (backpass research donor)');
  return [];
}
async function collectCodexSessions(opts) {
  safeLog('COLLECT', 'Codex adapter: not yet wired (backpass research donor)');
  return [];
}
async function collectGrokSessions(opts) {
  safeLog('COLLECT', 'Grok adapter: not yet wired (backpass research donor)');
  return [];
}
async function collectCursorSessions(opts) {
  safeLog('COLLECT', 'Cursor adapter: not yet wired (backpass research donor)');
  return [];
}

// ── Redaction ────────────────────────────────────────────────────────────────

const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/g,           // OpenAI key
  /sk-ant-[a-zA-Z0-9]{20,}/g,        // Anthropic key
  /ghp_[a-zA-Z0-9]{20,}/g,           // GitHub token
  /glpat-[a-zA-Z0-9]{20,}/g,         // GitLab token
  /nmcd-[a-zA-Z0-9]{20,}/g,          // NPM token
  /xox[baprs]-[a-zA-Z0-9]{10,}/g,     // Slack/Discord token
  /Bearer\s+[a-zA-Z0-9._-]+/g,       // Generic Bearer
  /password["\s:=]+[^\s"']+/gi,       // password=
  /api[_-]?key["\s:=]+[^\s"']+/gi,    // api_key=
];

function redact(text) {
  if (!text || typeof text !== 'string') return text || '';
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[REDACTED_SECRET]');
  }
  return result;
}

// ── Distillation ─────────────────────────────────────────────────────────────

/**
 * Distill a raw session transcript into structured interaction events.
 * Removes tool-call noise (repeated retries, empty calls) before analysis.
 * Returns a cleaned event stream.
 */
function distillSession(session) {
  const events = [];
  const transcript = session.transcript || [];

  for (const turn of transcript) {
    const role = turn.role || turn.speaker || 'unknown';
    const content = turn.content || '';

    // Skip empty turns
    if (!content && !turn.toolCalls) continue;

    // Detect tool calls
    if (turn.toolCalls && Array.isArray(turn.toolCalls)) {
      for (const tc of turn.toolCalls) {
        const name = tc.name || tc.tool || 'unknown';
        const args = tc.arguments || {};
        const outcome = tc.outcome || tc.result || null;
        const receipt = tc.receipt || null;
        const error = tc.error || null;

        events.push({
          type: 'tool_call',
          turn: turn.number || events.length,
          tool: name,
          args: redact(JSON.stringify(args)),
          outcome,
          error: error ? redact(String(error)) : null,
          receipt: receipt ? {
            id: receipt.id || receipt.receiptId || null,
            status: receipt.status || receipt.verificationStatus || null,
          } : null,
          durationMs: tc.durationMs || null,
          provider: session.provider,
          model: session.model,
          sessionId: session.sessionId,
          source: session.source,
        });
      }
    }

    // Detect user messages
    if (role === 'user') {
      events.push({
        type: 'user_message',
        turn: turn.number || events.length,
        content: redact(content.slice(0, 500)),  // truncate long context
        sessionId: session.sessionId,
        source: session.source,
      });
    }

    // Detect assistant messages
    if (role === 'assistant' || role === 'agent') {
      events.push({
        type: 'assistant_message',
        turn: turn.number || events.length,
        content: redact(content.slice(0, 1000)),
        sessionId: session.sessionId,
        source: session.source,
      });
    }
  }

  return events;
}

// ── Session collection ────────────────────────────────────────────────────────

const COLLECTORS = {
  purpclaw: collectPurpSessions,
  hermes: collectHermesSessions,
  claude: collectClaudeSessions,
  codex: collectCodexSessions,
  grok: collectGrokSessions,
  cursor: collectCursorSessions,
};

async function collectSessions(sources = ['purpclaw', 'hermes'], opts = {}) {
  const results = [];
  for (const source of sources) {
    const collector = COLLECTORS[source];
    if (!collector) {
      safeLog('COLLECT', `Unknown source: ${source}`);
      continue;
    }
    try {
      const sessions = await collector(opts);
      for (const session of sessions) {
        session.events = distillSession(session);
      }
      results.push(...sessions);
    } catch (e) {
      safeLog('COLLECT', `Collector ${source} failed: ${e.message}`);
    }
  }
  return results;
}

// ── Safe logger ─────────────────────────────────────────────────────────────

const LOG = path.join(__dirname, '..', '..', 'var', 'learning-collector.log');
function safeLog(tag, msg) {
  try {
    const entry = `[${new Date().toISOString()}] [${tag}] ${msg}\n`;
    fs.appendFileSync(LOG, entry, 'utf8');
  } catch (_) {}
}

module.exports = {
  collectSessions,
  distillSession,
  redact,
  collectPurpSessions,
  collectHermesSessions,
};
