'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const agentLoop = require('../agent-loop');

test('canonical persona and both prompt builders name the operator as Eddie', () => {
  const persona = require('../persona-voice').getPersonaVoice();
  const prompts = [
    agentLoop.buildSystemPrompt(),
    agentLoop.buildChatSystemPrompt(),
  ];

  assert.match(persona, /Eddie/);
  assert.doesNotMatch(persona, /\bTed\b/i);
  for (const prompt of prompts) {
    const start = prompt.indexOf('# WHO YOU ARE');
    const end = prompt.indexOf('# Session state', start);
    assert.notEqual(start, -1, 'prompt includes canonical persona block');
    assert.notEqual(end, -1, 'persona block ends before session state');
    const injectedPersona = prompt.slice(start, end);
    assert.match(injectedPersona, /Eddie/);
    assert.doesNotMatch(injectedPersona, /\bTed\b/i);
  }
});
