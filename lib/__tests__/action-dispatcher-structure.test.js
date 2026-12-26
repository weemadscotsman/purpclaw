'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildActionPlan } = require('../action-dispatcher');

test('agent remains a reachable real dispatch route', () => {
  const plan = buildActionPlan('agent', 'inspect the current runtime');
  assert.equal(plan.path, '/api/spawn');
  assert.equal(plan.dispatchable, true);
});

test('unregistered scheduled/plugins surfaces cannot report fake local success', () => {
  assert.throws(() => buildActionPlan('scheduled'), /unknown capability: scheduled/);
  assert.throws(() => buildActionPlan('plugins'), /unknown capability: plugins/);
});
