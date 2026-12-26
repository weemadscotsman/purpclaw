'use strict';

const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.PURPCLAW_STATE_DIR = path.join(os.tmpdir(), `purpclaw-semantic-chat-${crypto.randomUUID()}`);

const SEMANTIC = require('../semantic-chat');
const MISSIONS = require('../missions');

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

(async () => {
  const plan = SEMANTIC.eligible('Open Notepad', { mode: 'plan', access: 'full-system' });
  assert(plan.handled === false && plan.reason === 'plan-mode', 'plan mode must never execute');

  const unknown = SEMANTIC.eligible('Explain why the sky is blue', { mode: 'execute', access: 'review' });
  assert(unknown.handled === false && unknown.reason === 'no-match', 'unknown language must fall through to the LLM');

  const network = await SEMANTIC.execute({
    message: 'Inspect current network status and IP',
    envelope: { mode: 'execute', access: 'review' },
    sessionId: 'semantic-network-test',
    source: 'test',
  });
  assert(network.handled && network.ok, network.reply);
  assert(network.dispatch.driver.id === 'windows_pc_native', 'network inspection must route native');
  assert(network.dispatch.verification.passed === true, 'network observation must verify');
  assert(network.mission && MISSIONS.get(network.mission.missionId), 'semantic turn must be durable in the mission ledger');

  const refused = await SEMANTIC.execute({
    message: 'Open Notepad',
    envelope: { mode: 'execute', access: 'read-only' },
    sessionId: 'semantic-permission-test',
    source: 'test',
  });
  assert(refused.handled && refused.ok === false, 'read-only app launch must fail closed');
  assert(/permission/i.test(refused.reply), `expected permission refusal, got: ${refused.reply}`);

  console.log('semantic-chat.test.js: PASS');
})().catch(error => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
