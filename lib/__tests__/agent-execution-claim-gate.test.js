'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-claim-gate-test-'));
process.env.PURPCLAW_STATE_DIR = TEST_STATE_ROOT;

test.after(() => {
  const tempRoot = path.resolve(os.tmpdir());
  const resolved = path.resolve(TEST_STATE_ROOT);
  if (path.dirname(resolved) === tempRoot && path.basename(resolved).startsWith('purpclaw-claim-gate-test-')) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

test('live loop withholds false completion until mutation and later observation both run', async () => {
  const llm = require('../llm-provider');
  const tools = require('../tools');
  const bridge = require('../control/agent-loop-bridge');
  const originalStream = llm.streamChatAuto;
  const originalInvoke = tools.invoke;
  const originalRoutedDispatch = bridge.tryRoutedDispatch;
  let modelTurn = 0;
  let artifactWritten = false;

  llm.streamChatAuto = async function* fakeStream() {
    modelTurn++;
    if (modelTurn === 1) {
      yield { content: 'Built it. Saved as toy.html and it is ready.', provider: 'synthetic', model: 'synthetic-model' };
    } else if (modelTurn === 2) {
      yield { type: 'tool-call', tool: 'read', args: { path: 'toy.html' }, id: 'read-before-write' };
    } else if (modelTurn === 3) {
      yield { content: 'I created and saved the upgraded toy.', provider: 'synthetic', model: 'synthetic-model' };
    } else if (modelTurn === 4) {
      yield { type: 'tool-call', tool: 'write', args: { path: 'toy.html', content: '<h1>upgraded</h1>' }, id: 'real-write' };
    } else if (modelTurn === 5) {
      yield { content: 'Done. I updated and saved the toy.', provider: 'synthetic', model: 'synthetic-model' };
    } else if (modelTurn === 6) {
      yield { type: 'tool-call', tool: 'read', args: { path: 'toy.html' }, id: 'read-after-write' };
    } else if (modelTurn === 7) {
      yield { content: 'I created, saved, and launched the upgraded toy.', provider: 'synthetic', model: 'synthetic-model' };
    } else if (modelTurn === 8) {
      yield { type: 'tool-call', tool: 'browser_open', args: { url: 'http://127.0.0.1:7780/toy.html' }, id: 'open-toy' };
    } else if (modelTurn === 9) {
      yield { type: 'tool-call', tool: 'browser_observe', args: {}, id: 'observe-toy' };
    } else {
      yield { content: '<think>private execution summary</think>\nI updated and saved toy.html; the follow-up read and live browser observation confirmed the new content.', provider: 'synthetic', model: 'synthetic-model' };
    }
    yield { done: true, provider: 'synthetic', model: 'synthetic-model' };
  };

  tools.invoke = async (name) => {
    if (name === 'write') {
      artifactWritten = true;
      return { ok: true, path: 'toy.html', bytes: 17 };
    }
    return { ok: true, path: 'toy.html', content: artifactWritten ? '<h1>upgraded</h1>' : '<h1>before</h1>' };
  };
  bridge.tryRoutedDispatch = async () => null;

  try {
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: 'build me a particle toy',
      provider: 'auto',
      opts: {
        operatorInitiated: true,
        envelope: { access: 'full-system', provider: 'auto', memory: 'off' },
      },
    })) events.push(event);

    const visibleTokens = events.filter(event => event.type === 'token').map(event => event.content).join('');
    assert.equal(visibleTokens, 'I updated and saved toy.html; the follow-up read and live browser observation confirmed the new content.');
    assert.doesNotMatch(visibleTokens, /Built it\. Saved as toy\.html/);
    assert.doesNotMatch(visibleTokens, /Done\. I updated/);
    assert.doesNotMatch(visibleTokens, /private execution summary|<think>/);

    const toolsRun = events.filter(event => event.type === 'tool-call').map(event => event.tool);
    assert.deepEqual(toolsRun, ['read', 'write', 'read', 'browser_open', 'browser_observe']);
    // The first unsupported draft is intercepted by the tool-intent gate;
    // later unsupported drafts are held by the completion gate.
    assert.equal(events.filter(event => event.type === 'completion-gate').length, 3);

    const done = events.find(event => event.type === 'done');
    assert.ok(done);
    assert.equal(done.totalContent, visibleTokens);
    assert.equal(done.maxTurnsHit, undefined);

    const mission = require('../missions').list({ limit: 1 }).missions[0];
    assert.ok(mission, 'the verified run must be durable in the mission ledger');
    assert.equal(mission.completionGate?.ok, true);
    assert.equal(mission.completionGate?.retries, 3);
    assert.equal(mission.status, 'complete', 'Accuracy Fish and the completion gate must consume the same evidence');
  } finally {
    llm.streamChatAuto = originalStream;
    tools.invoke = originalInvoke;
    bridge.tryRoutedDispatch = originalRoutedDispatch;
  }
});

test('short imperative follow-ups inherit the previous actionable execution contract', () => {
  const { effectiveExecutionPrompt, stripInternalNarration, DEFAULT_AGENT_TOOLS } = require('../agent-loop');
  const inherited = effectiveExecutionPrompt('go nuts bro', [
    { role: 'user', content: 'go make a toy' },
    { role: 'assistant', content: 'The first version is live.' },
  ]);
  assert.match(inherited, /go make a toy/);
  assert.match(inherited, /Continuation instruction: go nuts bro/);
  assert.equal(stripInternalNarration('<think>never persist me</think>\nDone.'), 'Done.');
  const structuredNames = DEFAULT_AGENT_TOOLS.map(tool => tool.function.name);
  assert(structuredNames.includes('write'));
  assert(structuredNames.includes('browser_observe'));
  assert(structuredNames.includes('capability_list'));
  assert(structuredNames.length < require('../tools').list().length,
    'the live request should use a focused structured surface, not all registered tools');
});

test('an abort after one tool prevents dispatch of the next tool in the same model turn', async () => {
  const llm = require('../llm-provider');
  const tools = require('../tools');
  const bridge = require('../control/agent-loop-bridge');
  const originalStream = llm.streamChatAuto;
  const originalInvoke = tools.invoke;
  const originalRoutedDispatch = bridge.tryRoutedDispatch;
  const controller = new AbortController();
  const invoked = [];
  llm.streamChatAuto = async function* twoToolCalls() {
    yield { type: 'tool-call', tool: 'read', args: { path: 'first.txt' }, id: 'first' };
    yield { type: 'tool-call', tool: 'read', args: { path: 'second.txt' }, id: 'second' };
    yield { done: true, provider: 'synthetic', model: 'synthetic-model' };
  };
  bridge.tryRoutedDispatch = async () => null;
  tools.invoke = async (name, args) => {
    invoked.push(args.path);
    controller.abort(new Error('operator cancelled'));
    return { ok: true, path: args.path, content: 'observed' };
  };
  try {
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: 'read both files', provider: 'auto',
      opts: {
        signal: controller.signal,
        operatorInitiated: true,
        envelope: { access: 'full-system', provider: 'auto', memory: 'off' },
      },
    })) events.push(event);
    assert.deepEqual(invoked, ['first.txt']);
    const done = events.find(event => event.type === 'done');
    assert.equal(done?.ok, false);
    assert.equal(done?.status, 'interrupted');
  } finally {
    llm.streamChatAuto = originalStream;
    tools.invoke = originalInvoke;
    bridge.tryRoutedDispatch = originalRoutedDispatch;
  }
});

test('a held claim at the turn boundary receives bounded recovery and one finalization turn', async () => {
  const llm = require('../llm-provider');
  const tools = require('../tools');
  const bridge = require('../control/agent-loop-bridge');
  const originalStream = llm.streamChatAuto;
  const originalInvoke = tools.invoke;
  const originalRoutedDispatch = bridge.tryRoutedDispatch;
  let modelTurn = 0;

  llm.streamChatAuto = async function* boundaryStream() {
    modelTurn++;
    if (modelTurn === 1) {
      yield { type: 'tool-call', tool: 'read', args: { path: 'boundary.html' }, id: 'boundary-read' };
    } else if (modelTurn === 2) {
      yield { content: 'I created and saved boundary.html.', provider: 'synthetic', model: 'synthetic-model' };
    } else if (modelTurn === 3) {
      yield { type: 'tool-call', tool: 'edit', args: { path: 'boundary.html', old: 'before', new: 'after' }, id: 'boundary-edit' };
    } else {
      yield { content: 'I created and saved boundary.html; its verified mutation receipt confirms the result.', provider: 'synthetic', model: 'synthetic-model' };
    }
    yield { done: true, provider: 'synthetic', model: 'synthetic-model' };
  };
  bridge.tryRoutedDispatch = async () => null;
  tools.invoke = async name => name === 'edit'
    ? { ok: true, path: 'boundary.html', stateChanged: true, verified: true }
    : { ok: true, path: 'boundary.html', content: 'before' };

  try {
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: 'make a tiny boundary file',
      provider: 'auto',
      opts: {
        operatorInitiated: true,
        envelope: { access: 'full-system', provider: 'auto', memory: 'off' },
      },
    })) events.push(event);

    assert.equal(events.filter(event => event.type === 'completion-gate').length, 1);
    assert.equal(events.filter(event => event.type === 'completion-ready').length, 1);
    const done = events.find(event => event.type === 'done');
    assert.ok(done);
    assert.equal(done.turns, 4);
    assert.equal(done.maxTurnsHit, undefined);
    assert.match(done.totalContent, /verified mutation receipt/);
  } finally {
    llm.streamChatAuto = originalStream;
    tools.invoke = originalInvoke;
    bridge.tryRoutedDispatch = originalRoutedDispatch;
  }
});

test('a final-turn launch receives one deterministic observe turn and one answer turn', async () => {
  const llm = require('../llm-provider');
  const tools = require('../tools');
  const bridge = require('../control/agent-loop-bridge');
  const originalStream = llm.streamChatAuto;
  const originalInvoke = tools.invoke;
  const originalRoutedDispatch = bridge.tryRoutedDispatch;
  let modelTurn = 0;

  llm.streamChatAuto = async function* finalLaunchStream() {
    modelTurn++;
    if (modelTurn === 1) {
      yield { type: 'tool-call', tool: 'write', args: { path: 'toy.html', content: '<h1>toy</h1>' }, id: 'late-write' };
      yield { type: 'tool-call', tool: 'read', args: { path: 'toy.html' }, id: 'late-read' };
      yield { type: 'tool-call', tool: 'browser_open', args: { url: 'file:///project/toy.html' }, id: 'late-open' };
    } else {
      yield { content: 'The toy is live; the browser observation confirmed the final artifact.', provider: 'synthetic', model: 'synthetic-model' };
    }
    yield { done: true, provider: 'synthetic', model: 'synthetic-model' };
  };
  bridge.tryRoutedDispatch = async () => null;
  tools.invoke = async (name, args) => {
    if (name === 'write') return { ok: true, path: args.path, stateChanged: true };
    if (name === 'read') return { ok: true, path: args.path, content: '<h1>toy</h1>' };
    if (name === 'browser_open') return { ok: true, url: args.url };
    if (name === 'browser_observe') return { ok: true, content: '{"title":"toy"}' };
    return { ok: false, error: `unexpected tool ${name}` };
  };

  try {
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: 'make a toy', provider: 'auto',
      opts: { operatorInitiated: true,
        envelope: { access: 'full-system', provider: 'auto', memory: 'off' } },
    })) events.push(event);

    assert.deepEqual(events.filter(event => event.type === 'tool-call').map(event => event.tool),
      ['write', 'read', 'browser_open', 'browser_observe']);
    assert.equal(events.filter(event => event.type === 'completion-ready').length, 1);
    const done = events.find(event => event.type === 'done');
    assert.ok(done);
    assert.equal(done.turns, 3);
    assert.equal(done.maxTurnsHit, undefined);
    assert.equal(done.ok, true);
    assert.equal(done.status, 'complete');
    assert.match(done.totalContent, /browser observation confirmed/);
  } finally {
    llm.streamChatAuto = originalStream;
    tools.invoke = originalInvoke;
    bridge.tryRoutedDispatch = originalRoutedDispatch;
  }
});

test('the agent loop has no implicit 100-turn ceiling', { timeout: 30_000 }, async () => {
  const llm = require('../llm-provider');
  const tools = require('../tools');
  const bridge = require('../control/agent-loop-bridge');
  const originalStream = llm.streamChatAuto;
  const originalInvoke = tools.invoke;
  const originalRoutedDispatch = bridge.tryRoutedDispatch;
  let modelTurn = 0;
  const requestedReads = 101;

  llm.streamChatAuto = async function* longRunStream() {
    modelTurn++;
    if (modelTurn <= requestedReads) {
      yield { type: 'tool-call', tool: 'read', args: { path: `evidence-${modelTurn}.txt` }, id: `read-${modelTurn}` };
    } else {
      yield { content: `I inspected all ${requestedReads} requested evidence files and completed the review.`, provider: 'synthetic', model: 'synthetic-model' };
    }
    yield { done: true, provider: 'synthetic', model: 'synthetic-model' };
  };
  tools.invoke = async (_name, args) => ({ ok: true, path: args.path, content: 'verified' });
  bridge.tryRoutedDispatch = async () => null;

  try {
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: `inspect ${requestedReads} evidence files and complete a review`,
      provider: 'auto',
      opts: { operatorInitiated: true, envelope: { access: 'full-system', provider: 'auto', memory: 'off' } },
    })) events.push(event);

    assert.equal(modelTurn, requestedReads + 1);
    assert.equal(events.filter(event => event.type === 'tool-call').length, requestedReads);
    const done = events.find(event => event.type === 'done');
    assert.ok(done);
    assert.equal(done.turns, requestedReads + 1);
    assert.equal(done.maxTurnsHit, undefined);
  } finally {
    llm.streamChatAuto = originalStream;
    tools.invoke = originalInvoke;
    bridge.tryRoutedDispatch = originalRoutedDispatch;
  }
});

test('gateway reports explicit turn-limit exhaustion as failure, never completion', async () => {
  const { AgentGateway } = require('../agent-gateway');
  const gateway = new AgentGateway({
    provider: 'ollama',
    model: 'synthetic-model',
    runner: async function* ({ opts }) {
      assert.equal(opts.maxTurns, 2, 'explicit operator limit reaches the runner unchanged');
      yield { type: 'done', turns: 2, totalContent: 'Partial work only.', maxTurnsHit: true };
    },
  });

  await assert.rejects(
    gateway.submit({ prompt: 'finish the requested task', max_turns: 2 }),
    error => error.code === 'AGENT_TURN_LIMIT' && /before verified completion/.test(error.message),
  );
});
