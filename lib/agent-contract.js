'use strict';

/**
 * agent-contract — the canonical I/O contract for tower agents
 * (criteria #5 input contract + #6 output contract of the agent standard).
 *
 * This is NOT an invented schema. It codifies the contract every spawnable
 * agent ALREADY honors via agent_tower.js:
 *
 *   INPUT   spawnAgent(agentName: string, task: string, options?: object)
 *   OUTPUT  { success: boolean, output: string, toolCalls: array,
 *             provider: string, model: string }   // on success
 *           { success: false, error: string }      // on failure
 *
 * By declaring it here (with validators), criteria #5/#6 become verifiable
 * facts an agent can be checked against — not a promise. An agent "has a
 * contract" iff its executor conforms to this shape.
 */

const INPUT_CONTRACT = {
  required: ['agentName', 'task'],
  properties: {
    agentName: { type: 'string' },
    task: { type: 'string' },
    options: { type: 'object', optional: true },
  },
};

const OUTPUT_CONTRACT = {
  success: {
    required: ['success', 'output'],
    properties: {
      success: { const: true },
      output: { type: 'string' },
      toolCalls: { type: 'array' },
      provider: { type: 'string' },
      model: { type: 'string' },
    },
  },
  failure: {
    required: ['success', 'error'],
    properties: {
      success: { const: false },
      error: { type: 'string' },
    },
  },
};

/** Validate a spawnAgent input pair. Returns { ok, errors }. */
function validateInput(agentName, task) {
  const errors = [];
  if (typeof agentName !== 'string' || !agentName) errors.push('agentName must be a non-empty string');
  if (typeof task !== 'string' || !task) errors.push('task must be a non-empty string');
  return { ok: errors.length === 0, errors };
}

/** Validate a spawnAgent return value against the output contract. */
function validateOutput(result) {
  const errors = [];
  if (!result || typeof result !== 'object') return { ok: false, errors: ['result must be an object'] };
  if (result.success === true) {
    if (typeof result.output !== 'string') errors.push('success output must be a string');
    if (result.toolCalls && !Array.isArray(result.toolCalls)) errors.push('toolCalls must be an array');
  } else if (result.success === false) {
    if (typeof result.error !== 'string') errors.push('failure must carry an error string');
  } else {
    errors.push('result.success must be a boolean');
  }
  return { ok: errors.length === 0, errors };
}

module.exports = { INPUT_CONTRACT, OUTPUT_CONTRACT, validateInput, validateOutput };

if (require.main === module) {
  // self-check: the tower's real shapes must pass, malformed must fail.
  const assert = require('assert');
  assert.ok(validateInput('robot', 'do X').ok, 'valid input should pass');
  assert.ok(!validateInput('', '').ok, 'empty input should fail');
  assert.ok(validateOutput({ success: true, output: 'done', toolCalls: [] }).ok, 'valid success should pass');
  assert.ok(validateOutput({ success: false, error: 'boom' }).ok, 'valid failure should pass');
  assert.ok(!validateOutput({ success: true }).ok, 'success without output should fail');
  assert.ok(!validateOutput({}).ok, 'missing success should fail');
  console.log('agent-contract self-check: PASS');
}
