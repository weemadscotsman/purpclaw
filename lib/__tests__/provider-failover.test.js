'use strict';

const assert = require('assert');
const llm = require('../llm-provider');
const agentLoop = require('../agent-loop');
const providerHealth = require('../provider_health');

async function collect(iterable) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}

async function main() {
  for (const provider of ['openai', 'minimax', 'nvidia']) providerHealth.resetProviderHealth(provider);
  // Provider-local failures may glide; a malformed request must stop instead
  // of being sprayed across every configured API.
  assert.equal(llm.retryableProviderError('Provider rate-limited (HTTP 429)'), true);
  assert.equal(llm.retryableProviderError('Provider server error HTTP 503'), true);
  assert.equal(llm.retryableProviderError('Provider authentication failed HTTP 401'), true);
  assert.equal(llm.retryableProviderError('socket ECONNRESET'), true);
  assert.equal(llm.retryableProviderError('aborted'), true);
  assert.equal(llm.retryableProviderError(''), true);
  assert.equal(llm.retryableProviderError('Malformed request HTTP 400'), false);
  assert.equal(llm.retryableProviderError('model not found HTTP 404'), false);
  assert.deepEqual(llm.classifyProviderError(new Error('HTTP 429 too many requests')), {
    retryable: true, reason: 'rate_limit', statusCode: 429, detail: 'HTTP 429',
    failureClass: 'RATE_LIMIT',
  });
  assert.deepEqual(llm.classifyProviderError(new Error('')), {
    retryable: true, reason: 'empty_provider_error', statusCode: null,
    detail: 'provider returned an empty error', failureClass: 'BAD_RESPONSE',
  });

  // Ranking starts with the configured primary and does not invent a local
  // fallback when the operator disabled one.
  const fakeEnv = {
    LLM_PROVIDER: 'nvidia',
    LLM_API_KEY: 'main-placeholder',
    NVIDIA_API_KEY: 'nvidia-placeholder',
    MINIMAX_API_KEY: 'minimax-placeholder',
    LLM_FALLBACK: 'off',
  };
  const eligible = llm.eligibleProviders({ env: fakeEnv });
  assert.deepEqual(eligible.slice(0, 2), ['nvidia', 'minimax']);
  assert.equal(llm.eligibleProviders({ env: fakeEnv, prefer: 'minimax' })[0], 'minimax');
  assert.equal(eligible.includes('ollama'), false);
  assert.equal(eligible.includes('lmstudio'), false);
  assert.equal(llm.normalizeProviderName('claude'), 'anthropic');
  assert.equal(llm.normalizeProviderName('not-a-provider'), null);

  // Provider-specific configuration must not inherit the main provider's
  // generic key when Auto moves to a different vendor.
  const before = {
    LLM_PROVIDER: process.env.LLM_PROVIDER,
    LLM_API_KEY: process.env.LLM_API_KEY,
    MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  try {
    process.env.LLM_PROVIDER = 'minimax';
    process.env.LLM_API_KEY = 'generic-local-placeholder';
    process.env.MINIMAX_API_KEY = 'minimax-specific-key';
    delete process.env.OPENAI_API_KEY;
    const minimax = llm._configForProvider('minimax');
    const openai = llm._configForProvider('openai');
    assert.equal(minimax.apiKey, 'minimax-specific-key');
    assert.notEqual(openai.apiKey, 'generic-local-placeholder', 'generic main key leaked into a different provider');
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  // Simulate the real streaming lifecycle: candidate one 429s, candidate two
  // succeeds, and candidate one's model ID is not reused on candidate two.
  const calls = [];
  async function* failThenServe(_messages, opts) {
    calls.push({ provider: opts.provider, model: opts.model });
    if (opts.provider === 'minimax') throw new Error('HTTP 429 too many requests');
    yield { content: 'served', model: 'nvidia/llama', done: false };
    yield { content: '', model: 'nvidia/llama', done: true };
  }
  // MODEL-ONLY PIN LAW (2026-08-26): opts.model is now a HARD PIN (fail-closed,
  // no cross-provider rescue), so this failover battery must run pure AUTO.
  // Passing a model here used to rely on the old loose-hint behavior the leak
  // audit retired.
  const autoOpts = { __explicitAuto: true };
  const events = await collect(llm.streamChatAuto([{ role: 'user', content: 'hello' }], autoOpts, {
    eligibleProviders: () => ['minimax', 'nvidia'],
    streamChat: failThenServe,
  }));
  assert.deepEqual(calls, [
    { provider: 'minimax', model: undefined },
    { provider: 'nvidia', model: undefined },
  ]);
  assert.equal(events[0].type, 'provider-failover');
  assert.equal(events[0].from, 'minimax');
  assert.equal(events[0].to, 'nvidia');
  assert.equal(events[0].reason, 'rate_limit');
  assert.equal(events[0].statusCode, 429);
  assert.equal(events.find(e => e.content === 'served').provider, 'nvidia');
  assert.equal(autoOpts.__providerAttempts[0].provider, 'minimax');
  assert.equal(autoOpts.__providerAttempts[0].reason, 'rate_limit');
  assert.equal(autoOpts.__providerAttempts[0].statusCode, 429);
  assert.equal(autoOpts.__providerAttempts[0].cooldownMs, 60_000);
  assert.ok(autoOpts.__providerAttempts[0].cooldownUntil > Date.now());
  assert.deepEqual(autoOpts.__providerAttempts[1], {
    provider: 'nvidia', ok: true, model: null, started_at: autoOpts.__providerAttempts[1].started_at, ended_at: autoOpts.__providerAttempts[1].ended_at,
  });
  assert.equal(providerHealth.getRegistryStatus().minimax.onCooldown, true);
  assert.equal(providerHealth.getRegistryStatus().nvidia.state, providerHealth.ProviderState.AVAILABLE);

  // A gateway may terminate before yielding and provide an empty Error. That
  // is still a provider-local transport failure: AUTO must glide to the next
  // independently configured provider and retain the attempt provenance.
  const emptyCalls = [];
  async function* emptyThenServe(_messages, opts) {
    emptyCalls.push(opts.provider);
    if (opts.provider === 'minimax') throw new Error('');
    yield { content: 'recovered', model: 'nvidia/llama', done: false };
    yield { content: '', model: 'nvidia/llama', done: true };
  }
  const emptyOpts = { __explicitAuto: true };
  const emptyEvents = await collect(llm.streamChatAuto([{ role: 'user', content: 'hello' }], emptyOpts, {
    eligibleProviders: () => ['minimax', 'nvidia'],
    streamChat: emptyThenServe,
  }));
  assert.deepEqual(emptyCalls, ['minimax', 'nvidia']);
  assert.equal(emptyEvents[0].type, 'provider-failover');
  assert.equal(emptyEvents[0].reason, 'empty_provider_error');
  assert.equal(emptyEvents.find(e => e.content === 'recovered').provider, 'nvidia');
  assert.equal(emptyOpts.__providerAttempts[0].reason, 'empty_provider_error');
  assert.deepEqual(emptyOpts.__providerAttempts[1], {
    provider: 'nvidia', ok: true, model: null, started_at: emptyOpts.__providerAttempts[1].started_at, ended_at: emptyOpts.__providerAttempts[1].ended_at,
  });

  // The next Auto ranking skips the cooled-down provider, then permits it
  // again after health is reset/a successful probe occurs.
  const cooldownEnv = {
    LLM_PROVIDER: 'minimax', MINIMAX_API_KEY: 'minimax-placeholder',
    NVIDIA_API_KEY: 'nvidia-placeholder', LLM_FALLBACK: 'off',
  };
  assert.equal(llm.eligibleProviders({ env: cooldownEnv })[0], 'nvidia');
  providerHealth.resetProviderHealth('minimax');
  assert.equal(llm.eligibleProviders({ env: cooldownEnv })[0], 'minimax');

  // Once output has reached the user, retrying would duplicate/splice a reply.
  const partialCalls = [];
  async function* partialThenFail(_messages, opts) {
    partialCalls.push(opts.provider);
    yield { content: 'partial', done: false };
    throw new Error('HTTP 503 after partial output');
  }
  await assert.rejects(async () => {
    await collect(llm.streamChatAuto([], { __explicitAuto: true }, {
      eligibleProviders: () => ['minimax', 'nvidia'],
      streamChat: partialThenFail,
    }));
  }, /503/);
  assert.deepEqual(partialCalls, ['minimax']);

  // The agent loop buffers a whole turn behind the execution gate, so it may
  // explicitly discard a partial provider draft and continue. The reset event
  // makes that discard observable and prevents a spliced answer.
  const bufferedCalls = [];
  async function* partialThenRecover(_messages, opts) {
    bufferedCalls.push(opts.provider);
    if (opts.provider === 'minimax') {
      yield { content: 'discard-me', done: false };
      throw new Error('aborted');
    }
    yield { content: 'clean-answer', done: false };
    yield { content: '', done: true };
  }
  const bufferedEvents = await collect(llm.streamChatAuto([], { allowPartialFailover: true, __explicitAuto: true }, {
    eligibleProviders: () => ['minimax', 'nvidia'],
    streamChat: partialThenRecover,
  }));
  assert.deepEqual(bufferedCalls, ['minimax', 'nvidia']);
  assert.equal(bufferedEvents.find(e => e.type === 'provider-retry-reset').reason, 'unavailable');
  assert.equal(bufferedEvents.find(e => e.type === 'provider-failover').to, 'nvidia');
  assert.equal(bufferedEvents.find(e => e.content === 'clean-answer').provider, 'nvidia');

  // Agent-loop integration: Auto forwards failover evidence and the actual
  // provider. Explicit composer aliases bypass Auto and normalize correctly.
  const originalAuto = llm.streamChatAuto;
  const originalStream = llm.streamChat;
  try {
    llm.streamChatAuto = async function* (_messages, opts) {
      opts.__providerAttempts = [
        { provider: 'minimax', ok: false, reason: 'rate_limit', statusCode: 429 },
        { provider: 'nvidia', ok: true },
      ];
      yield { type: 'provider-failover', from: 'minimax', to: 'nvidia', reason: 'rate_limit', statusCode: 429, detail: 'HTTP 429' };
      yield { content: 'hello', model: 'nvidia/llama', provider: 'nvidia', done: false };
      yield { content: '', model: 'nvidia/llama', provider: 'nvidia', done: true };
    };
    llm.streamChat = async function* () { throw new Error('explicit stream unexpectedly called'); };
    const turnEvents = await collect(agentLoop.agentTurn({
      messages: [{ role: 'user', content: 'hello' }],
      opts: { envelope: { provider: 'auto' }, tools: [] },
    }));
    assert.equal(turnEvents.find(e => e.type === 'provider-failover').statusCode, 429);
    assert.equal(turnEvents.find(e => e.type === 'token').provider, 'nvidia');
    const turnDone = turnEvents.find(e => e.type === 'turn-done');
    assert.equal(turnDone.provider, 'nvidia');
    assert.equal(turnDone.providerAttempts[1].provider, 'nvidia');

    let explicitProvider = null;
    let autoCalled = false;
    llm.streamChatAuto = async function* () { autoCalled = true; yield { done: true }; };
    llm.streamChat = async function* (_messages, opts) {
      explicitProvider = opts.provider;
      yield { content: 'explicit', model: 'claude-test', done: false };
      yield { content: '', model: 'claude-test', done: true };
    };
    const explicitEvents = await collect(agentLoop.agentTurn({
      messages: [{ role: 'user', content: 'hello' }],
      opts: { envelope: { provider: 'claude' }, tools: [] },
    }));
    assert.equal(autoCalled, false);
    assert.equal(explicitProvider, 'anthropic');
    assert.equal(explicitEvents.find(e => e.type === 'turn-done').provider, 'anthropic');
  } finally {
    llm.streamChatAuto = originalAuto;
    llm.streamChat = originalStream;
  }

  console.log('provider failover: OK (stream glide, partial-output guard, explicit-provider integrity)');
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
