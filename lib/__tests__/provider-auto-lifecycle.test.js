'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Set the portable state root before loading any runtime module. This proves
// the real mission ledger without contaminating the operator's live history.
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-auto-failover-'));
process.env.PURPCLAW_STATE_DIR = stateRoot;
process.env.PURPCLAW_EVENTBUS = 'off';

const { runAgent } = require('../agent-loop');
const MISSIONS = require('../missions');
const HEALTH = require('../provider_health');

async function main() {
  HEALTH.resetProviderHealth('openai');
  HEALTH.resetProviderHealth('minimax');
  const calls = [];
  const runtime = {
    eligibleProviders: () => ['openai', 'minimax'],
    streamChat: async function* (_messages, opts) {
      calls.push(opts.provider);
      if (opts.provider === 'openai') throw new Error('HTTP 429 too many requests');
      yield { content: 'Hello from the fallback provider.', model: 'MiniMax-M2.7', done: false };
      yield { content: '', model: 'MiniMax-M2.7', done: true };
    },
  };

  const events = [];
  for await (const event of runAgent({
    prompt: 'Reply with a short greeting.',
    opts: {
      sessionId: 'auto-failover-acceptance',
      envelope: { provider: 'auto', access: 'read-only', memory: 'off' },
      providerRuntime: runtime,
      tools: [],
      maxTurns: 2,
    },
  })) events.push(event);

  assert.deepEqual(calls, ['openai', 'minimax']);
  const failover = events.find(event => event.type === 'provider-failover');
  assert(failover, 'no provider-failover event was emitted');
  assert.equal(failover.from, 'openai');
  assert.equal(failover.to, 'minimax');
  assert.equal(failover.statusCode, 429);
  assert.equal(failover.cooldownMs, 60_000);

  const done = events.find(event => event.type === 'done');
  assert(done, 'mission did not complete');
  assert.equal(done.provider, 'minimax');
  assert.equal(done.providerAttempts.length, 2);
  assert.equal(done.providerAttempts[0].provider, 'openai');
  assert.equal(done.providerAttempts[0].ok, false);
  assert.equal(done.providerAttempts[1].provider, 'minimax');
  assert.equal(done.providerAttempts[1].ok, true);

  const ledger = MISSIONS.list({ limit: 10 }).missions;
  assert.equal(ledger.length, 1, 'acceptance mission was not persisted once');
  assert.equal(ledger[0].provider, 'minimax');
  assert.equal(ledger[0].providerAttempts.length, 2);
  assert.equal(ledger[0].providerFailovers.length, 1);
  assert.equal(ledger[0].providerFailovers[0].statusCode, 429);
  assert.equal(ledger[0].providerFailovers[0].to, 'minimax');
  assert.equal(HEALTH.getRegistryStatus().openai.onCooldown, true);

  console.log('AUTO lifecycle: OK (OpenAI 429 -> MiniMax success -> complete durable attempt chain)');
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(stateRoot, { recursive: true, force: true });
});
