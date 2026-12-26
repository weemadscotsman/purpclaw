'use strict';

// Agent-definition upgrades are staged separately from ordinary agent.create.
// Receipt verification is an injected trusted-host dependency: the current
// proof-ledger stores unsigned claims, so the default deliberately fails closed.
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const AGENTS = require('./agent-component');
const PROOF_LEDGER = require('./proof-ledger');
const DB_PATH = AGENTS.DB;
const db = new DatabaseSync(DB_PATH);
const UPGRADE_SCHEMA = `PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS agent_upgrade_candidates (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  definition TEXT NOT NULL,
  candidate_hash TEXT NOT NULL,
  baseline_definition TEXT,
  baseline_state TEXT,
  baseline_hash TEXT,
  proposer_id TEXT,
  executor_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_upgrade_candidates_agent ON agent_upgrade_candidates(agent_id, created_at);
`;

const REQUIRED_RECEIPT_TYPES = Object.freeze(['syntax', 'runtime', 'independent_audit']);
const canonicalize = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalize(value[key])).join(',') + '}';
};
const hash = value => crypto.createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
const now = () => new Date().toISOString();
const uid = () => `agent-upgrade-${crypto.randomUUID()}`;
const err = (code, message) => Object.assign(new Error(message), { code });

function canonicalReceiptVerifier({ ledger = PROOF_LEDGER, signatureVerifier = null } = {}) {
  return {
    resolveAndVerify({ receiptIds, candidate, proposerId, executorId }) {
      const rows = ledger.recent(1000).filter(row => receiptIds.includes(row.id));
      if (rows.length !== receiptIds.length) {
        throw err('AGENT_UPGRADE_RECEIPTS', 'receipt IDs must resolve to three rows in the canonical proof ledger.');
      }
      if (!signatureVerifier || typeof signatureVerifier.verifyReceipt !== 'function') {
        throw err('AGENT_UPGRADE_VERIFIER_UNAVAILABLE', 'Canonical proof rows are unsigned claims; no trusted receipt signature verifier is configured.');
      }
      // The verifier must throw on invalid/untrusted signatures and return the
      // authenticated payload for each durable canonical row.
      const expected = { candidateId: candidate.id, agentId: candidate.agentId, candidateHash: candidate.candidateHash, baselineHash: candidate.baselineHash, proposerId, executorId };
      return rows.map(row => signatureVerifier.verifyReceipt(row, expected));
    },
  };
}
function requireTrustedVerifier(verifier) {
  if (!verifier || typeof verifier.resolveAndVerify !== 'function') {
    throw err('AGENT_UPGRADE_VERIFIER_UNAVAILABLE', 'Agent upgrade blocked: trusted canonical receipt-store signature verifier is not configured.');
  }
  return verifier;
}

function createGate({ database = db, componentStore = AGENTS, receiptVerifier = canonicalReceiptVerifier() } = {}) {
  database.exec(UPGRADE_SCHEMA);
  function activeRecord(id) {
    const row = database.prepare('SELECT id,name,definition,state,created_at,updated_at FROM agent_components WHERE id=?').get(id);
    return row ? { ...row, definition: JSON.parse(row.definition), state: JSON.parse(row.state) } : null;
  }

  function candidate(id) {
    const row = database.prepare('SELECT * FROM agent_upgrade_candidates WHERE id=?').get(id);
    if (!row) throw err('AGENT_UPGRADE_CANDIDATE_NOT_FOUND', `agent upgrade candidate not found: ${id}`);
    return {
      id: row.id, agentId: row.agent_id, name: row.name,
      definition: JSON.parse(row.definition), candidateHash: row.candidate_hash,
      baselineDefinition: row.baseline_definition ? JSON.parse(row.baseline_definition) : null,
      baselineState: row.baseline_state ? JSON.parse(row.baseline_state) : null,
      baselineHash: row.baseline_hash, proposerId: row.proposer_id,
      executorId: row.executor_id, status: row.status,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  function createCandidate(definitionValue) {
    const requested = definitionValue?.definition || definitionValue;
    const existing = componentStore.get(requested?.id || requested?.name);
    const definition = componentStore.normalize({ ...requested, ...(existing ? { id: existing.definition.id } : {}) });
    const baselineDefinition = existing?.definition || null;
    const baselineState = existing?.state || null;
    const id = uid(), stamp = now(), candidateHash = hash(definition), baselineHash = baselineDefinition ? hash(baselineDefinition) : null;
    database.prepare(`INSERT INTO agent_upgrade_candidates
      (id,agent_id,name,definition,candidate_hash,baseline_definition,baseline_state,baseline_hash,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, definition.id, definition.name, JSON.stringify(definition), candidateHash,
        baselineDefinition ? JSON.stringify(baselineDefinition) : null, baselineState ? JSON.stringify(baselineState) : null,
        baselineHash, 'candidate', stamp, stamp);
    return candidate(id);
  }

  function propose(candidateId, { proposerId, executorId } = {}) {
    const current = candidate(candidateId);
    if (current.status !== 'candidate') throw err('AGENT_UPGRADE_STATE', `candidate must be in candidate state (found ${current.status})`);
    if (!proposerId || !executorId || proposerId === executorId) {
      throw err('AGENT_UPGRADE_ACTORS', 'proposal requires distinct non-empty proposerId and executorId.');
    }
    database.prepare(`UPDATE agent_upgrade_candidates SET proposer_id=?,executor_id=?,status='proposed',updated_at=? WHERE id=? AND status='candidate'`)
      .run(String(proposerId), String(executorId), now(), candidateId);
    return candidate(candidateId);
  }

  function verifyReceiptSet(proposal, receiptIds) {
    const verifier = requireTrustedVerifier(receiptVerifier);
    if (!Array.isArray(receiptIds) || receiptIds.length !== REQUIRED_RECEIPT_TYPES.length || receiptIds.some(id => typeof id !== 'string' || !id.trim()) || new Set(receiptIds).size !== receiptIds.length) {
      throw err('AGENT_UPGRADE_RECEIPTS', 'promotion requires three distinct persisted receipt IDs.');
    }
    // The dependency must resolve IDs from the canonical store and cryptographically
    // verify signed payloads. Caller-supplied receipt bodies and pass flags never enter.
    const receipts = verifier.resolveAndVerify({
      receiptIds: [...receiptIds],
      candidate: { id: proposal.id, agentId: proposal.agentId, candidateHash: proposal.candidateHash, baselineHash: proposal.baselineHash },
      proposerId: proposal.proposerId,
      executorId: proposal.executorId,
    });
    if (!Array.isArray(receipts) || receipts.length !== 3) throw err('AGENT_UPGRADE_RECEIPTS', 'trusted verifier did not return exactly three canonical receipts.');
    const byType = new Map();
    for (const receipt of receipts) {
      if (!receipt || typeof receipt !== 'object' || !receipt.id || !receipt.type || byType.has(receipt.type)) {
        throw err('AGENT_UPGRADE_RECEIPTS', 'trusted verifier returned malformed or duplicate receipt types.');
      }
      if (!receiptIds.includes(receipt.id) || receipt.candidateId !== proposal.id || receipt.agentId !== proposal.agentId ||
          receipt.candidateHash !== proposal.candidateHash || receipt.baselineHash !== proposal.baselineHash ||
          receipt.proposerId !== proposal.proposerId || receipt.executorId !== proposal.executorId) {
        throw err('AGENT_UPGRADE_RECEIPTS', 'canonical receipt is not bound to this candidate and active baseline.');
      }
      if (receipt.verification?.result !== 'pass') {
        throw err('AGENT_UPGRADE_RECEIPTS', 'canonical verification receipt is not a signed passing result.');
      }
      if (!receipt.actorId || receipt.actorId === proposal.proposerId || receipt.actorId === proposal.executorId || receipt.actorId === proposal.agentId) {
        throw err('AGENT_UPGRADE_INDEPENDENCE', 'verification receipt actor must be distinct from proposer and executor.');
      }
      byType.set(receipt.type, receipt);
    }
    if (REQUIRED_RECEIPT_TYPES.some(type => !byType.has(type))) throw err('AGENT_UPGRADE_RECEIPTS', `required typed receipts: ${REQUIRED_RECEIPT_TYPES.join(', ')}.`);
    if (new Set(receipts.map(r => r.actorId)).size !== 3) throw err('AGENT_UPGRADE_INDEPENDENCE', 'three typed receipts must come from three distinct verifier actors.');
    return receipts;
  }

  function promote(candidateId, { receiptIds } = {}) {
    const proposal = candidate(candidateId);
    if (proposal.status !== 'proposed') throw err('AGENT_UPGRADE_STATE', `candidate must be proposed (found ${proposal.status})`);
    const receipts = verifyReceiptSet(proposal, receiptIds);
    const stamp = now();
    database.exec('BEGIN IMMEDIATE');
    try {
      const latest = candidate(candidateId);
      if (latest.status !== 'proposed' || latest.candidateHash !== proposal.candidateHash || latest.baselineHash !== proposal.baselineHash) {
        throw err('AGENT_UPGRADE_CAS', 'candidate changed while verification was in progress.');
      }
      const active = activeRecord(proposal.agentId);
      const activeHash = active ? hash(active.definition) : null;
      if (activeHash !== proposal.baselineHash) throw err('AGENT_UPGRADE_CAS', 'active agent definition changed since candidate creation.');
      if (active) {
        database.prepare(`UPDATE agent_components SET name=?,definition=?,updated_at=? WHERE id=? AND definition=?`)
          .run(proposal.name, JSON.stringify(proposal.definition), stamp, proposal.agentId, JSON.stringify(active.definition));
        const reread = activeRecord(proposal.agentId);
        if (!reread || hash(reread.definition) !== proposal.candidateHash) throw err('AGENT_UPGRADE_CAS', 'active definition compare-and-swap failed.');
      } else {
        const state = { version: '1.0', session_id: null, runs: 0, last_result: null };
        database.prepare('INSERT INTO agent_components(id,name,definition,state,created_at,updated_at) VALUES(?,?,?,?,?,?)')
          .run(proposal.agentId, proposal.name, JSON.stringify(proposal.definition), JSON.stringify(state), stamp, stamp);
      }
      database.prepare(`UPDATE agent_upgrade_candidates SET status='promoted',updated_at=? WHERE id=? AND status='proposed'`).run(stamp, candidateId);
      database.exec('COMMIT');
      return { ...candidate(candidateId), promoted: true, receiptIds: receipts.map(item => item.id) };
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  function rollback(candidateId) {
    const proposal = candidate(candidateId);
    if (proposal.status !== 'promoted') throw err('AGENT_UPGRADE_STATE', `candidate must be promoted to roll back (found ${proposal.status})`);
    const stamp = now();
    database.exec('BEGIN IMMEDIATE');
    try {
      const active = activeRecord(proposal.agentId);
      if (!active || hash(active.definition) !== proposal.candidateHash) throw err('AGENT_UPGRADE_CAS', 'active agent no longer matches the promoted candidate; rollback refused.');
      if (proposal.baselineDefinition) {
        database.prepare('UPDATE agent_components SET name=?,definition=?,updated_at=? WHERE id=?')
          .run(proposal.baselineDefinition.name, JSON.stringify(proposal.baselineDefinition), stamp, proposal.agentId);
      } else {
        database.prepare('DELETE FROM agent_components WHERE id=? AND definition=?').run(proposal.agentId, JSON.stringify(proposal.definition));
        if (activeRecord(proposal.agentId)) throw err('AGENT_UPGRADE_CAS', 'new agent rollback compare-and-swap failed.');
      }
      database.prepare(`UPDATE agent_upgrade_candidates SET status='rolled-back',updated_at=? WHERE id=? AND status='promoted'`).run(stamp, candidateId);
      database.exec('COMMIT');
      return { ...candidate(candidateId), rolledBack: true };
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  return { createCandidate, propose, promote, rollback, getCandidate: candidate };
}

const gate = createGate();
module.exports = { ...gate, createGate, canonicalReceiptVerifier, REQUIRED_RECEIPT_TYPES, canonicalize, hash, DB_PATH };
