'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const OR = require('../openrouter-catalog');
const NIM = require('../nim-catalog');
const REG = require('../model-registry');
const ROUTER = require('../smart-router');

test('OpenRouter free classification fails closed on missing or paid pricing', () => {
  assert.equal(OR.isFreeModel({ id: 'vendor/model', pricing: {} }), false);
  assert.equal(OR.isFreeModel({ id: 'vendor/model', pricing: { prompt: '0' } }), false);
  assert.equal(OR.isFreeModel({ id: 'vendor/model', pricing: { prompt: '0', completion: '0', request: '0.01' } }), false);
  assert.equal(OR.isFreeModel({ id: 'vendor/model', pricing: { prompt: '0', completion: '0' } }), true);
  assert.equal(OR.isFreeModel({ id: 'vendor/model:free' }), true);
});

test('NVIDIA catalogue records distinguish authenticated availability from free pricing', () => {
  const model = NIM.normalize({ id: 'vendor/model', owned_by: 'vendor' });
  assert.equal(model.provider, 'nvidia');
  assert.equal(model.available_to_key, true);
  assert.equal(model.access, 'developer-credit-backed');
  assert.equal(model.free, 'unknown');
});

test('named AUTO pools preserve provider boundaries and strict free truth', async () => {
  const original = REG.modelsForTask;
  const seenProviders = [];
  REG.modelsForTask = async (_task, provider) => {
    seenProviders.push(provider);
    if (provider === 'openrouter') return [
      { provider, id: 'paid', free: false, context_length: 1000, input_modalities: ['text'] },
      { provider, id: 'unknown', free: 'unknown', context_length: 2000, input_modalities: ['text'] },
      { provider, id: 'free', free: true, context_length: 3000, input_modalities: ['text'] },
    ];
    if (provider === 'nvidia') return [
      { provider, id: 'nim-model', free: 'unknown', available_to_key: true, context_length: 0, input_modalities: ['text'] },
    ];
    return [];
  };
  try {
    const openrouter = await ROUTER.selectModel({ taskClass: 'CHAT', pool: 'openrouter_free' }, {});
    assert.equal(openrouter.selected.id, 'free');
    assert.equal(openrouter.candidates, 1);
    assert.equal(openrouter.poolId, 'openrouter_free');

    const nim = await ROUTER.selectModel({ taskClass: 'CHAT', pool: 'nim' }, {});
    assert.equal(nim.selected.id, 'nim-model');
    assert.equal(nim.selected.provider, 'nvidia');
    assert.equal(nim.poolId, 'nim');
    assert.deepEqual(seenProviders, ['openrouter', 'nvidia']);
  } finally {
    REG.modelsForTask = original;
  }
});

test('canonical static registry does not invent NVIDIA availability', () => {
  const source = require('node:fs').readFileSync(require.resolve('../model-registry'), 'utf8');
  assert.doesNotMatch(source, /free:\s*true,?\s*\/\/ NIM free tier/);
  assert.match(source, /pid === 'nvidia'/);
});
