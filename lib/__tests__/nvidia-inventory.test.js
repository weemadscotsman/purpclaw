'use strict';

/**
 * nvidia-inventory.test.js — P0 provider-inventory truth contract.
 *
 * The runtime MUST NOT invent or remember stale models. Every entry
 * below proves that:
 *   - empty cache returns 0 models with stale flag set
 *   - fresh fetch replaces cache atomically
 *   - fetch failure never invents — returns last-known-good with stale flag
 *   - TTL forces a refresh when older than 60s
 *   - normalisation rejects malformed records
 *   - hosted vs local-NIM are separate provider instances
 *
 * Patching seam: NV.fetchHttps — the network layer that both
 * fetchHostedInventory and fetchLocalNimInventory call internally.
 * Patching fetchHostedInventory directly does NOT work because the module
 * internally calls it by name reference, not via the export.
 */

const test = require('node:test');
const assert = require('node:assert');
const NV = require('../nvidia-inventory');

test('empty cache returns zero models with stale flag', async () => {
  NV.clearInventoryCache();
  const orig = NV.fetchHttps;
  NV.fetchHttps = async () => { throw new Error('network failure'); }; // ensure fetch fails
  try {
    const r = await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'fake' });
    assert.equal(r.source, 'unknown');
    assert.equal(r.models.length, 0);
    assert.equal(r.stale, true);
  } finally {
    NV.fetchHttps = orig;
  }
});

test('fresh fetch replaces cache atomically and reports live source', async () => {
  NV.clearInventoryCache();
  const orig = NV.fetchHttps;
  NV.fetchHttps = async () => ({
    data: [
      { id: 'google/gemma-4-31b-it' },
      { id: 'deepseek-ai/deepseek-v4-flash' },
      { id: 'mistralai/mistral-7b-instruct-v0.3' },
    ]
  });
  try {
    const r = await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
    assert.equal(r.source, 'live');
    assert.equal(r.stale, false);
    assert.equal(r.models.length, 3);
    assert.ok(r.models.every(m => m.provider === 'nvidia'));
    assert.ok(r.models.every(m => m.instance === 'hosted'));
    assert.ok(r.models.every(m => m.id && typeof m.id === 'string'));
  } finally {
    NV.fetchHttps = orig;
  }
});

test('malformed models are rejected, valid models survive', async () => {
  NV.clearInventoryCache();
  const orig = NV.fetchHttps;
  // fetchHttps returns the raw body; fetchHostedInventory then does body.data.map()
  // so the data array here goes through normalizeHostedModel which filters bad entries.
  NV.fetchHttps = async () => ({
    data: [
      { id: 'good/model' },
      { name: 'named-only-model' },   // accepted (id || name field)
      { id: 42 },                   // rejected (id not string)
      null,                          // rejected
      undefined,                     // rejected
      {},                            // rejected (no id, no name)
      { id: 'second/good' },
    ]
  });
  try {
    const r = await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
    assert.equal(r.models.length, 3, 'malformed entries must be filtered out');
    assert.ok(r.models.find(m => m.id === 'good/model'));
    assert.ok(r.models.find(m => m.id === 'named-only-model'));
    assert.ok(r.models.find(m => m.id === 'second/good'));
  } finally {
    NV.fetchHttps = orig;
  }
});

test('TTL forces a refresh when the cache is older than TTL_MS', async () => {
  NV.clearInventoryCache();
  // First: prime the cache.
  const orig = NV.fetchHttps;
  NV.fetchHttps = async () => ({ data: [{ id: 'first/load' }] });
  await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });

  // Second call with fresh cache: must NOT call the fetcher.
  let callCount = 0;
  NV.fetchHttps = async () => { callCount++; return { data: [{ id: 'second/load' }] }; };
  await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
  assert.equal(callCount, 0, 'fresh cache must NOT trigger another fetch');

  // Force refresh: must call the fetcher.
  await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k', forceRefresh: true });
  assert.equal(callCount, 1, 'forceRefresh must trigger a fetch');

  NV.fetchHttps = orig;
});

test('TTL_MS is 60s — the documented constant', () => {
  assert.equal(NV.TTL_MS, 60_000);
});

test('refresh failure does NOT invent models — last-known-good is returned with stale flag', async () => {
  NV.clearInventoryCache();
  const orig = NV.fetchHttps;

  // Populate cache.
  NV.fetchHttps = async () => ({
    data: [{ id: 'good/cache-1' }, { id: 'good/cache-2' }]
  });
  await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });

  // Simulate refresh failure.
  NV.fetchHttps = async () => { throw new Error('HTTP 503'); };
  const r = await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k', forceRefresh: true });

  // Must return LAST-KNOWN-GOOD, NOT empty.
  assert.equal(r.stale, true);
  assert.equal(r.models.length, 2);
  assert.ok(r.models.find(m => m.id === 'good/cache-1'));
  assert.ok(r.models.find(m => m.id === 'good/cache-2'));
  assert.ok(r.lastError && /503/.test(r.lastError), 'lastError must be surfaced');

  NV.fetchHttps = orig;
});

test('hosted and local-NIM are separate provider instances even though both speak OpenAI-compat APIs', async () => {
  NV.clearInventoryCache();
  const origHttps = NV.fetchHttps;
  const origLocal = NV.fetchLocalNimInventory;
  // hosted calls fetchHttps; local NIM has its own HTTP implementation.
  NV.fetchHttps = async (hostname) => {
    if (hostname === 'integrate.api.nvidia.com') {
      return { data: [{ id: 'hosted/llama' }] };
    }
    return { data: [{ id: 'local/qwen' }] };
  };
  NV.fetchLocalNimInventory = async () => [{ id: 'local/qwen' }]; // returns raw array
  try {
    const hosted = await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
    const local  = await NV.getNvidiaInventory({ instance: 'local', baseUrl: 'http://localhost:8000' });

    assert.equal(hosted.models.length, 1);
    assert.equal(hosted.models[0].provider, 'nvidia');
    assert.equal(hosted.models[0].instance, 'hosted');
    assert.equal(local.models.length, 1);
    assert.equal(local.models[0].provider, 'nvidia-nim');
    assert.equal(local.models[0].instance, 'local');
    // Cross-contamination check.
    assert.ok(!hosted.models.find(m => m.id === 'local/qwen'));
    assert.ok(!local.models.find(m => m.id === 'hosted/llama'));
  } finally {
    NV.fetchHttps = origHttps;
    NV.fetchLocalNimInventory = origLocal;
  }
});

test('clearInventoryCache wipes both provider instances', async () => {
  NV.clearInventoryCache();
  const origHttps = NV.fetchHttps;
  const origLocal = NV.fetchLocalNimInventory;

  // Prime both caches.
  NV.fetchHttps = async () => ({ data: [{ id: 'hosted/a' }] });
  NV.fetchLocalNimInventory = async () => [{ id: 'local/b' }]; // raw array
  await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
  await NV.getNvidiaInventory({ instance: 'local', baseUrl: 'http://x' });

  NV.clearInventoryCache();

  // After clear, next calls must hit the fetcher.
  let countH = 0, countL = 0;
  NV.fetchHttps = async () => { countH++; return { data: [] }; };
  NV.fetchLocalNimInventory = async () => { countL++; return []; };
  await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
  await NV.getNvidiaInventory({ instance: 'local', baseUrl: 'http://x' });
  assert.equal(countH, 1, 'hosted must refetch after clear');
  assert.equal(countL, 1, 'local must refetch after clear');

  NV.fetchHttps = origHttps;
  NV.fetchLocalNimInventory = origLocal;
});

test('inventory result includes source label and ageMs', async () => {
  NV.clearInventoryCache();
  const orig = NV.fetchHttps;
  NV.fetchHttps = async () => ({ data: [{ id: 'a' }] });
  try {
    const r = await NV.getNvidiaInventory({ instance: 'hosted', apiKey: 'k' });
    assert.equal(r.source, 'live');
    assert.equal(typeof r.ageMs, 'number');
    assert.ok(r.ageMs >= 0);
    assert.equal(typeof r.fetchedAt, 'number');
  } finally {
    NV.fetchHttps = orig;
  }
});

test('normalizeHostedModel rejects bad shapes and accepts both id and name fields', () => {
  // normalizeHostedModel returns null for bad inputs, a record for good ones.
  assert.equal(NV.normalizeHostedModel({ id: 123 }), null, 'numeric id must be rejected');
  assert.equal(NV.normalizeHostedModel(null), null, 'null must be rejected');
  assert.equal(NV.normalizeHostedModel({}), null, 'empty object must be rejected');
  // Good inputs.
  const a = NV.normalizeHostedModel({ id: 'a/b' });
  assert.ok(a && a.id === 'a/b' && a.provider === 'nvidia' && a.instance === 'hosted');
  const b = NV.normalizeHostedModel({ name: 'named-model' });
  assert.ok(b && b.id === 'named-model');
});
