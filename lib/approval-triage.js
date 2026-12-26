'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Persisted to agent_work/approval_triage.jsonl
const ROOT = path.resolve(__dirname, '..');
const TRIAGE_DIR = path.join(ROOT, 'agent_work');
const TRIAGE_FILE = path.join(TRIAGE_DIR, 'approval_triage.jsonl');

const MIN_APPROVALS_TO_AUTO_APPROVE = 3;
const MIN_DENIALS_TO_AUTO_DENY = 3;
const PATTERN_TTL_DAYS = 30;

function ensureDir() { fs.mkdirSync(TRIAGE_DIR, { recursive: true }); }

function argsHash(args = {}) {
  try { return crypto.createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16); }
  catch { return 'unhashable'; }
}

function contextHash(sessionId, tool, args) {
  const parts = [tool, argsHash(args), String(sessionId || 'no-session')];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

function readHistory() {
  try {
    const raw = fs.readFileSync(TRIAGE_FILE, 'utf8');
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - PATTERN_TTL_DAYS);
    return raw.split('\n')
      .filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean)
      .filter(e => new Date(e.decidedAt) > cutoff);
  } catch {
    return [];
  }
}

function append(entry) {
  ensureDir();
  fs.appendFileSync(TRIAGE_FILE, JSON.stringify(entry) + '\n');
}

function findHistory(tool, ah) {
  const history = readHistory();
  return history.filter(e =>
    e.tool === tool &&
    e.argsHash === ah &&
    e.decision === 'approved'
  ).length;
}

function findDenialCount(tool, ah) {
  const history = readHistory();
  return history.filter(e =>
    e.tool === tool &&
    e.argsHash === ah &&
    e.decision === 'denied'
  ).length;
}

// Decision order matters: denials first, HIGH_STAKES before approvals
function triage(request) {
  const { tool, arguments: args = {}, sessionId, risks = [] } = request;
  const ah = argsHash(args);
  const ch = contextHash(sessionId, tool, args);

  const approvalCount = findHistory(tool, ah);
  const denialCount = findDenialCount(tool, ah);

  // 3+ denials → auto-denied even for HIGH_STAKES (the human has spoken)
  if (denialCount >= MIN_DENIALS_TO_AUTO_DENY) {
    return {
      decision: 'auto_denied',
      reason: `${denialCount} prior denials for this exact (tool, args) pattern — auto-blocked`,
      approval_count: approvalCount,
    };
  }

  // HIGH_STAKES destructive tools always escalate (never auto-approve)
  const HIGH_STAKES = ['delete', 'remove', 'wipe', 'drop', 'kill', 'truncate', 'exec', 'chmod', 'chown'];
  if (HIGH_STAKES.some(k => tool.toLowerCase().includes(k)) && risks.includes('destructive')) {
    return { decision: 'escalate', reason: `HIGH_STAKES destructive tool '${tool}' requires explicit approval`, approval_count: approvalCount };
  }

  // 3+ approvals → auto-approve
  if (approvalCount >= MIN_APPROVALS_TO_AUTO_APPROVE) {
    return {
      decision: 'auto_approved',
      reason: `${approvalCount} prior approvals for this (tool, args) pattern — auto-approved`,
      approval_count: approvalCount,
    };
  }

  return {
    decision: 'escalate',
    reason: `Novel approval request (tool=${tool}, prior approvals=${approvalCount})`,
    approval_count: approvalCount,
  };
}

function record({ tool, arguments: args = {}, sessionId, decision, reason }) {
  const ah = argsHash(args);
  const ch = contextHash(sessionId, tool, args);
  append({
    id: `triage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    tool,
    argsHash: ah,
    contextHash: ch,
    decision,
    reason: reason || null,
    decidedAt: new Date().toISOString(),
    sessionId: sessionId || null,
  });

  // Mirror into the durable spine as an affective memory (operator sentiment).
  try {
    const gw = require('./memory-gateway');
    const polarity = decision === 'approved' ? 'positive' : decision === 'denied' ? 'negative' : 'neutral';
    if (polarity !== 'neutral') {
      gw.record({
        layer: 'affective',
        kind: 'approval-signal',
        source: 'approval-triage',
        importance: polarity === 'negative' ? 0.85 : 0.5,
        scope: { tool, argsHash: ah, sessionId: sessionId || null },
        content: { text: `Operator ${decision} ${tool}${reason ? ': ' + reason : ''}` },
      });
    }
  } catch { /* spine mirror is best-effort */ }
}

function pending() {
  return readHistory().filter(e => e.decision === 'pending');
}

function reset() {
  try { fs.unlinkSync(TRIAGE_FILE); } catch {}
}

module.exports = {
  triage,
  record,
  reset,
  pending,
  findDenialCount,
  MIN_APPROVALS_TO_AUTO_APPROVE,
  MIN_DENIALS_TO_AUTO_DENY,
};
