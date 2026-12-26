'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
process.env.PURPCLAW_SESSION_DB = ':memory:';
const { createGate, canonicalReceiptVerifier, REQUIRED_RECEIPT_TYPES } = require('../../lib/agent-upgrade-gate');
const AGENTS = require('../../lib/agent-component');

function fixture(receiptVerifier = null) {
  const database = new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE agent_components(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,definition TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`);
  const componentStore = {
    normalize(value) { return { schema: 'purpclaw.agent-component.v1', id: value.id || `agent-${value.name}`, name: value.name, instructions: value.instructions || '' }; },
    get(idOrName) {
      const row = database.prepare('SELECT * FROM agent_components WHERE id=? OR name=?').get(idOrName, idOrName);
      return row ? { definition: JSON.parse(row.definition), state: JSON.parse(row.state) } : null;
    },
  };
  const gate = createGate({ database, componentStore, receiptVerifier });
  return { database, gate };
}

function trustedTestVerifier() {
  return {
    resolveAndVerify({ receiptIds, candidate, proposerId, executorId }) {
      return REQUIRED_RECEIPT_TYPES.map((type, index) => ({
        id: receiptIds[index], type, candidateId: candidate.id, agentId: candidate.agentId,
        candidateHash: candidate.candidateHash,
        baselineHash: candidate.baselineHash, verification: { result: 'pass' }, actorId: `verifier-${index}`,
        proposerId, executorId,
      }));
    },
  };
}

test('agent upgrade promotion fails closed without a trusted canonical receipt verifier', () => {
  const { gate } = fixture(canonicalReceiptVerifier({ ledger: { recent: () => [] } }));
  const candidate = gate.createCandidate({ name: 'example', instructions: 'new definition' });
  gate.propose(candidate.id, { proposerId: 'planner', executorId: 'builder' });
  assert.throws(
    () => gate.promote(candidate.id, { receiptIds: ['syntax-1', 'runtime-1', 'audit-1'], verified: true }),
    error => error.code === 'AGENT_UPGRADE_RECEIPTS',
  );
});


test('canonical proof-ledger rows fail closed when no signature verifier exists', () => {
  const verifier = canonicalReceiptVerifier({
    ledger: { recent: () => [{ id: 'one' }, { id: 'two' }, { id: 'three' }] },
  });
  assert.throws(
    () => verifier.resolveAndVerify({ receiptIds: ['one', 'two', 'three'] }),
    error => error.code === 'AGENT_UPGRADE_VERIFIER_UNAVAILABLE',
  );
});
test('proposal rejects proposer/executor identity reuse', () => {
  const { gate } = fixture(trustedTestVerifier());
  const candidate = gate.createCandidate({ name: 'example', instructions: 'new definition' });
  assert.throws(() => gate.propose(candidate.id, { proposerId: 'same', executorId: 'same' }), error => error.code === 'AGENT_UPGRADE_ACTORS');
});

test('candidate promotion and rollback are compare-and-swap guarded', () => {
  const { database, gate } = fixture(trustedTestVerifier());
  const before = { schema: 'purpclaw.agent-component.v1', id: 'agent-example', name: 'example', instructions: 'old definition' };
  database.prepare('INSERT INTO agent_components VALUES(?,?,?,?,?,?)').run(before.id, before.name, JSON.stringify(before), JSON.stringify({ runs: 4 }), 'created', 'updated');
  const candidate = gate.createCandidate({ ...before, instructions: 'new definition' });
  gate.propose(candidate.id, { proposerId: 'planner', executorId: 'builder' });
  const promoted = gate.promote(candidate.id, { receiptIds: ['receipt-syntax', 'receipt-runtime', 'receipt-audit'] });
  assert.equal(promoted.promoted, true);
  assert.equal(JSON.parse(database.prepare('SELECT definition FROM agent_components WHERE id=?').get(before.id).definition).instructions, 'new definition');
  database.prepare('UPDATE agent_components SET state=? WHERE id=?').run(JSON.stringify({ runs: 5, session_id: 'new-session', last_result: { ok: true } }), before.id);
  const rolledBack = gate.rollback(candidate.id);
  assert.equal(rolledBack.rolledBack, true);
  const restored = database.prepare('SELECT definition,state FROM agent_components WHERE id=?').get(before.id);
  assert.equal(JSON.parse(restored.definition).instructions, 'old definition');
  assert.deepEqual(JSON.parse(restored.state), { runs: 5, session_id: 'new-session', last_result: { ok: true } });
});

test('receipt verifier output must bind all three types to distinct independent actors', () => {
  const verifier = { resolveAndVerify(input) {
    return trustedTestVerifier().resolveAndVerify(input).map(receipt => ({ ...receipt, actorId: 'one-actor' }));
  } };
  const { gate } = fixture(verifier);
  const candidate = gate.createCandidate({ name: 'example', instructions: 'new definition' });
  gate.propose(candidate.id, { proposerId: 'planner', executorId: 'builder' });
  assert.throws(() => gate.promote(candidate.id, { receiptIds: ['one', 'two', 'three'] }), error => error.code === 'AGENT_UPGRADE_INDEPENDENCE');
});
test('explicit agent.create cannot update an existing definition', () => {
  const definition = { id: 'agent-explicit', name: 'explicit', instructions: 'first' };
  AGENTS.create(definition);
  assert.throws(() => AGENTS.create({ ...definition, instructions: 'overwrite' }));
  assert.equal(AGENTS.get(definition.id).definition.instructions, 'first');
});

test('promotion rejects replayed receipt payload for another same-hash candidate', () => {
  let otherCandidateId = null;
  const verifier = { resolveAndVerify(input) {
    return trustedTestVerifier().resolveAndVerify(input).map(receipt => ({ ...receipt, candidateId: otherCandidateId }));
  } };
  const { gate } = fixture(verifier);
  const candidate = gate.createCandidate({ name: 'example', instructions: 'same definition' });
  const other = gate.createCandidate({ name: 'example', instructions: 'same definition' });
  otherCandidateId = other.id;
  assert.equal(candidate.candidateHash, other.candidateHash);
  gate.propose(candidate.id, { proposerId: 'planner', executorId: 'builder' });
  assert.throws(() => gate.promote(candidate.id, { receiptIds: ['one', 'two', 'three'] }), error => error.code === 'AGENT_UPGRADE_RECEIPTS');
});

test('promotion rejects the target agent acting as auditor', () => {
  const verifier = { resolveAndVerify(input) {
    return REQUIRED_RECEIPT_TYPES.map((type, index) => ({
      id: input.receiptIds[index], type, candidateId: input.candidate.id, agentId: input.candidate.agentId,
      candidateHash: input.candidate.candidateHash, baselineHash: input.candidate.baselineHash,
      verification: { result: 'pass' }, actorId: index === 2 ? input.candidate.agentId : 'reviewer-' + index,
      proposerId: input.proposerId, executorId: input.executorId,
    }));
  } };
  const { gate } = fixture(verifier);
  const candidate = gate.createCandidate({ name: 'example', instructions: 'new definition' });
  gate.propose(candidate.id, { proposerId: 'planner', executorId: 'builder' });
  assert.throws(() => gate.promote(candidate.id, { receiptIds: ['one', 'two', 'three'] }), error => error.code === 'AGENT_UPGRADE_INDEPENDENCE');
});
test('stale in-flight run completion persists runtime state without reverting a promoted definition', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE agent_components(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,definition TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);');
  const promoted = { schema: 'purpclaw.agent-component.v1', id: 'agent-race', name: 'race', instructions: 'promoted definition' };
  db.prepare('INSERT INTO agent_components VALUES(?,?,?,?,?,?)').run(promoted.id, promoted.name, JSON.stringify(promoted), JSON.stringify({ runs: 2, session_id: 'prior' }), 'created', 'updated');
  AGENTS.persistRunState(promoted.id, { session_id: 'run-session', message: 'done', output: { ok: true }, usage: {}, trace_id: 'trace' }, db);
  const row = db.prepare('SELECT definition,state FROM agent_components WHERE id=?').get(promoted.id);
  assert.deepEqual(JSON.parse(row.definition), promoted);
  assert.equal(JSON.parse(row.state).runs, 3);
  assert.equal(JSON.parse(row.state).session_id, 'run-session');
});
