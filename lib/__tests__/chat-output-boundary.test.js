'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ThinkingFilter, filterVisibleStream } = require('../stream-thinking-filter');
const { explicitlyForbidsTools, shouldRequireTools } = require('../tools/tool-intent-gate');

async function* chunks(items) {
  for (const item of items) yield item;
}

test('thinking filter withholds split and mixed-case markers before visible output', async () => {
  const result = [];
  for await (const chunk of filterVisibleStream(chunks([
    { content: 'Answer: <thi' },
    { content: 'NK>private reasoning' },
    { content: '</THINK> done', reasoning: 'separate private channel' },
  ]))) result.push(chunk);

  assert.equal(result.map(chunk => chunk.content || '').join(''), 'Answer:  done');
  assert.equal(result.some(chunk => /private reasoning|separate private channel/.test(chunk.content || '')), false);
  assert.equal(result.some(chunk => chunk.reasoning === 'separate private channel'), true);
});

test('unfinished partial thinking marker is dropped at end of stream', () => {
  const filter = new ThinkingFilter();
  assert.equal(filter.push('Visible text <thi'), 'Visible text ');
  assert.equal(filter.flush(), '');
});

test('explicit no-tools intent overrides action-word matching', () => {
  const prompt = 'Do not call tools or modify anything; reply with one short sentence.';
  assert.equal(explicitlyForbidsTools(prompt), true);
  assert.equal(shouldRequireTools(prompt), false);
  assert.equal(shouldRequireTools('Please inspect the status.'), true);
});

test('agent loop never dispatches a model tool call after explicit no-tools request', async () => {
  const llm = require('../llm-provider');
  const originalAuto = llm.streamChatAuto;
  let providerTurns = 0;
  llm.streamChatAuto = async function* () {
    providerTurns++;
    yield { content: 'One <thi' };
    yield { content: 'NK>private</TH' };
    yield { content: 'INK> short answer.' };
    yield { content: '', reasoning: 'provider reasoning metadata' };
    yield { type: 'tool-call', tool: 'ls', args: { path: '.' }, id: 'forbidden-tool' };
    yield { done: true };
  };
  try {
    const { runAgent } = require('../agent-loop');
    const events = [];
    for await (const event of runAgent({
      prompt: 'Do not call tools or modify anything. Reply with one short sentence.',
      provider: 'auto',
      opts: { maxTurns: 1 },
    })) events.push(event);

    assert.equal(providerTurns, 1);
    assert.equal(events.filter(event => event.type === 'tool-call').length, 0);
    assert.equal(events.find(event => event.type === 'done')?.turns, 1);
    const visible = events.filter(event => event.type === 'token').map(event => event.content).join('');
    assert.equal(visible, 'One  short answer.');
    assert.doesNotMatch(visible, /private|reasoning|<think/i);
  } finally {
    llm.streamChatAuto = originalAuto;
  }
});
