'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-redaction-test-'));
process.env.PURPCLAW_STATE_DIR = TEST_STATE_ROOT;

const REDACTOR = require('../secret-redactor');

test.after(() => {
  const tempRoot = path.resolve(os.tmpdir());
  const resolved = path.resolve(TEST_STATE_ROOT);
  if (path.dirname(resolved) === tempRoot && path.basename(resolved).startsWith('purpclaw-redaction-test-')) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

const syntheticKeys = [
  `nvapi-${'A'.repeat(64)}`,
  `nvapi-${'B'.repeat(64)}`,
  `nvapi-${'C'.repeat(64)}`,
  `nvapi-${'D'.repeat(64)}`,
];

test('NVIDIA NIM keys are fully redacted for model context', () => {
  const raw = `PURPCLAW native acceptance\n${syntheticKeys.join('\n')}`;
  const safe = REDACTOR.sanitizeToolResult('clipboard_read', {
    ok: true,
    content: raw,
    ps: raw, // routed Windows driver mirrors the raw text in both fields
  });

  assert.equal(safe.redacted, true);
  assert.equal(safe.count, 4, 'duplicate fields must count unique credentials once');
  assert.match(safe.result.content, /Clipboard contains sensitive credentials: 4 probable API key values detected\. Values redacted\./);
  assert.equal((safe.result.content.match(/\[REDACTED:api-key\]/g) || []).length, 4);
  for (const key of syntheticKeys) assert.doesNotMatch(JSON.stringify(safe.result), new RegExp(key));
  assert.deepEqual(safe.result.redaction.findings, [{ kind: 'api-key', count: 4 }]);
});

test('ordinary clipboard text passes through unchanged', () => {
  const raw = { ok: true, content: 'remember to buy milk' };
  const safe = REDACTOR.sanitizeToolResult('clipboard.read', raw);
  assert.equal(safe.redacted, false);
  assert.deepEqual(safe.result, raw);
});

test('nested errors and structured tool data are also model-safe', () => {
  const key = `gsk_${'Z'.repeat(40)}`;
  const safe = REDACTOR.sanitizeToolResult('web.fetch', {
    ok: false,
    error: `upstream rejected ${key}`,
    data: { headers: { authorization: `Bearer ${key}` } },
  });

  const serialized = JSON.stringify(safe.result);
  assert.doesNotMatch(serialized, new RegExp(key));
  assert.match(serialized, /\[REDACTED:api-key\]/);
  assert.match(serialized, /\[REDACTED:bearer-token\]/);
  assert.equal(safe.count, 1, 'the same key in multiple wrappers is one unique secret');
});

test('agent loop sanitizes before feedback, payload extraction, and model messages', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'agent-loop.js'), 'utf8');
  const boundary = source.indexOf('SECRET_REDACTOR.sanitizeToolResult(call.tool, result)');
  const feedback = source.indexOf('FEEDBACK.captureToolResult', boundary);
  const payload = source.indexOf('const payload =', boundary);
  const modelMessage = source.indexOf("messages.push({ role: 'user', content: toolContent })", boundary);

  assert.ok(boundary >= 0, 'agent-loop must enforce the tool-result security boundary');
  assert.ok(feedback > boundary, 'training capture must receive only sanitized results');
  assert.ok(payload > boundary, 'UI/event payload extraction must receive only sanitized results');
  assert.ok(modelMessage > boundary, 'model context must receive only sanitized results');
});

test('live agent loop never emits or returns raw clipboard keys to the next model turn', async () => {
  const llm = require('../llm-provider');
  const tools = require('../tools');
  const originalStream = llm.streamChatAuto;
  const originalInvoke = tools.invoke;
  const raw = syntheticKeys.join('\n');
  const modelTurns = [];
  let calls = 0;

  llm.streamChatAuto = async function* fakeStream(messages) {
    modelTurns.push(JSON.parse(JSON.stringify(messages)));
    calls++;
    if (calls === 1) {
      yield { type: 'tool-call', tool: 'clipboard_read', args: {}, id: 'synthetic-clipboard' };
      yield { done: true, provider: 'synthetic-provider' };
      return;
    }
    yield { content: 'Clipboard checked safely.', provider: 'synthetic-provider', model: 'synthetic-model' };
    yield { done: true, provider: 'synthetic-provider' };
  };
  tools.invoke = async () => ({ ok: true, content: raw });

  try {
    // Require after stubbing the shared tool/provider modules. The loop loads
    // the provider lazily and uses this same registry object for execution.
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: 'Read the clipboard.',
      provider: 'auto',
      opts: {
        maxTurns: 3,
        operatorInitiated: true,
        envelope: { access: 'full-system', provider: 'auto', memory: 'off' },
      },
    })) events.push(event);

    const toolResult = events.find(event => event.type === 'tool-result');
    assert.ok(toolResult, 'the live loop must emit a tool-result event');
    assert.match(toolResult.content, /4 probable API key values detected/);
    const allEvents = JSON.stringify(events);
    const secondTurn = JSON.stringify(modelTurns[1]);
    for (const key of syntheticKeys) {
      assert.doesNotMatch(allEvents, new RegExp(key), 'UI/event stream leaked a raw key');
      assert.doesNotMatch(secondTurn, new RegExp(key), 'next model turn leaked a raw key');
    }
    assert.match(secondTurn, /\[REDACTED:api-key\]/);
  } finally {
    llm.streamChatAuto = originalStream;
    tools.invoke = originalInvoke;
  }
});
