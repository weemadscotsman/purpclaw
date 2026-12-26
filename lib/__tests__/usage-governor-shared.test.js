'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function freshGovernor() {
  for (const name of [
    'NVIDIA_API_KEY_PURP1', 'NVIDIA_API_KEY_PURP2', 'NVIDIA_API_KEY_PURP3',
    'NVIDIA_API_KEY_PURP4', 'NVIDIA_API_KEY_PURP5', 'NVIDIA_API_KEY_BACKUP1',
    'NVIDIA_API_KEY_BACKUP2', 'NVIDIA_API_KEY_BACKUP3', 'NVIDIA_API_KEY_BACKUP4',
    'NVIDIA_API_KEY_HERMES',
  ]) process.env[name] = '';
  process.env.NVIDIA_API_KEY = 'nvapi-test-shared-ledger-secret';
  const file = require.resolve('../usage-governor');
  delete require.cache[file];
  return require('../usage-governor');
}

test('NIM has one shared three-call burst across CHAT, WORK, VOICE and PODCAST', () => {
  const governor = freshGovernor();
  const roles = ['chat_coordinator', 'builder_code_repair', 'tts_voice'];
  const grants = roles.map(role => governor.gateCheck({ role, provider: 'nvidia', model: 'free-model' }));
  assert.equal(grants.every(x => x.ok), true);
  const podcast = governor.gateCheck({ role: 'swarm_orchestrator', provider: 'nvidia', model: 'free-model' });
  assert.equal(podcast.ok, false);
  assert.match(podcast.reason, /^key_concurrency:/);
  grants.forEach(g => governor.recordResult({ callId: g.callId, status: 'ok' }));
});

test('plan quota exhaustion is terminal until reset and distinct from minute RPM', () => {
  const governor = freshGovernor();
  const first = governor.gateCheck({ role: 'chat_coordinator', provider: 'nvidia', model: 'free-model' });
  assert.equal(first.ok, true);
  const resetAt = Date.now() + 3_600_000;
  governor.recordResult({ callId: first.callId, status: 'quota', resetAt });
  const blocked = governor.gateCheck({ role: 'chat_coordinator', provider: 'nvidia', model: 'free-model' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /^provider_quota_exhausted:/);
  assert.ok(blocked.cooldownMs > 3_500_000);
});

test('telemetry exposes safe aliases and counters but never credential material', () => {
  const governor = freshGovernor();
  const gate = governor.gateCheck({ role: 'chat_coordinator', provider: 'nvidia', model: 'free-model' });
  assert.equal(gate.ok, true);
  governor.recordResult({ callId: gate.callId, status: 'ok' });
  const output = JSON.stringify(governor.status());
  assert.doesNotMatch(output, /nvapi-test-shared-ledger-secret/);
  assert.match(output, /NVIDIA_API_KEY/);
  assert.match(output, /requestsInHardWindow/);
});

test('llm provider classifies plan quota separately from ordinary rate limiting', () => {
  const llm = require('../llm-provider');
  const quota = llm.classifyProviderError(new Error('Usage limit exhausted. Add credits or try again at Sep 4, 2026, 4:37 AM.'));
  const rpm = llm.classifyProviderError(new Error('HTTP 429: too many requests'));
  assert.equal(quota.failureClass, 'PROVIDER_QUOTA_EXHAUSTED');
  assert.equal(rpm.failureClass, 'RATE_LIMIT');
});

test('real llm dispatch boundary cannot bypass the shared governor', async () => {
  const governor = freshGovernor();
  const held = ['chat_coordinator', 'builder_code_repair', 'tts_voice'].map(role =>
    governor.gateCheck({ role, provider: 'nvidia', model: 'free-model' }));
  assert.equal(held.every(x => x.ok), true);
  process.env.LLM_FALLBACK = 'off';
  const llmFile = require.resolve('../llm-provider');
  delete require.cache[llmFile];
  const llm = require('../llm-provider');
  const cfg = {
    providerName: 'nvidia', provider: llm.PROVIDERS.nvidia,
    baseUrl: 'https://invalid.example', apiKey: process.env.NVIDIA_API_KEY,
    model: 'free-model', format: 'openai', authHeader: 'Bearer', extraHeaders: {},
  };
  await assert.rejects(
    llm.chat([{ role: 'user', content: 'must never reach transport' }], { maxQueueWaitMs: 0 }, cfg),
    error => error && error.code === 'PROVIDER_RATE_GOVERNED',
  );
  held.forEach(g => governor.recordResult({ callId: g.callId, status: 'ok' }));
});

test('shared queue services interactive work before podcast/background backlog', async () => {
  const governor = freshGovernor();
  const held = ['chat_coordinator', 'builder_code_repair', 'tts_voice'].map(role =>
    governor.gateCheck({ role, provider: 'nvidia', model: 'free-model' }));
  const order = [];
  const background = governor.acquire({
    role: 'swarm_orchestrator', provider: 'nvidia', model: 'free-model',
    priority: 'background', requestId: 'background-1', maxQueueWaitMs: 6000,
  }).then(gate => { order.push('background'); return gate; });
  const interactive = governor.acquire({
    role: 'chat_coordinator', provider: 'nvidia', model: 'free-model',
    priority: 'interactive', requestId: 'interactive-1', maxQueueWaitMs: 6000,
  }).then(gate => { order.push('interactive'); return gate; });
  governor.recordResult({ callId: held.pop().callId, status: 'ok' });
  const interactiveGate = await interactive;
  assert.equal(interactiveGate.ok, true);
  assert.equal(order[0], 'interactive');
  governor.recordResult({ callId: interactiveGate.callId, status: 'ok' });
  const backgroundGate = await background;
  assert.equal(backgroundGate.ok, true);
  governor.recordResult({ callId: backgroundGate.callId, status: 'ok' });
  held.forEach(g => governor.recordResult({ callId: g.callId, status: 'ok' }));
});

test('429 honors Retry-After and uses a provider/key circuit', () => {
  const governor = freshGovernor();
  const gate = governor.gateCheck({ role: 'chat_coordinator', provider: 'nvidia', model: 'free-model' });
  governor.recordResult({ callId: gate.callId, status: 'rate_limit', retryAfterMs: 90_000 });
  const blocked = governor.gateCheck({ role: 'chat_coordinator', provider: 'nvidia', model: 'free-model' });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.cooldownMs >= 89_000);
});
