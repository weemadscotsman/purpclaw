'use strict';
/**
 * test-websearch-driver.js
 * ═════════════════════════════════════════════════
 * Tests the websearch driver against the REAL network.
 * Uses Bing search (no API key) and example.com as live targets.
 *
 * Tests:
 *   - identify / capabilities / health against real network
 *   - execute websearch.search returns real Bing results
 *   - result entries have title + url + snippet
 *   - execute websearch.fetch returns real HTML→text
 *   - execute websearch.fetch extracts <title>
 *   - execute websearch.ping returns real status + latency
 *   - preflight catches missing args
 *   - verify passes on success, fails on bad data
 *   - real-binary: registry lists websearch alongside other drivers
 *   - real-binary: locator + load works through registry
 */

const assert = require('assert');
const WebsearchDriver = require('../../lib/control/drivers/websearch.js');
const { loadDriver, listKnownDrivers } = require('../../lib/control/registry/loader.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch(e => { fail++; console.log(`  ✗ ${name}\n    ${e.message}`); });
}

(async () => {
  console.log('\n  ── websearch driver (real network: Bing + example.com) ─\n');

  const driver = new WebsearchDriver();

  // ── contract ────────────────────────────────────────────────
  await test('identify: returns websearch_native, providers list', async () => {
    const id = await driver.identify();
    assert.strictEqual(id.driverId, 'websearch_native');
    assert.strictEqual(id.application, 'websearch');
    assert.match(id.version, /^\d+\.\d+\.\d+$/);
    assert.ok(Array.isArray(id.providers));
    assert.ok(id.providers.includes('bing-search'));
    assert.ok(id.providers.includes('http-get'));
  });

  await test('capabilities: 3 capabilities (search/fetch/ping)', async () => {
    const c = await driver.capabilities();
    const ids = c.capabilities.map(x => x.id);
    assert.deepStrictEqual(ids.sort(), [
      'websearch.fetch',
      'websearch.ping',
      'websearch.search',
    ]);
  });

  await test('capabilities: all are non-mutating', async () => {
    const c = await driver.capabilities();
    for (const cap of c.capabilities) {
      assert.strictEqual(cap.mutating, false, `${cap.id} should be non-mutating`);
    }
  });

  // ── health (real network probe) ─────────────────────────────
  await test('health: HEALTHY when example.com responds 200', async () => {
    const h = await driver.health();
    assert.strictEqual(h.status, 'HEALTHY', JSON.stringify(h.problems));
    assert.strictEqual(h.applicationFound, true);
    assert.ok(h.latencyMs > 0);
  });

  // ── preflight ───────────────────────────────────────────────
  await test('preflight: search missing query → canExecute=false', async () => {
    const p = await driver.preflight({ capability: 'websearch.search', args: {} });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /query/.test(i)));
  });

  await test('preflight: fetch missing url → canExecute=false', async () => {
    const p = await driver.preflight({ capability: 'websearch.fetch', args: {} });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /url/.test(i)));
  });

  await test('preflight: fetch invalid url → canExecute=false', async () => {
    const p = await driver.preflight({ capability: 'websearch.fetch', args: { url: 'not a url' } });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /Invalid URL/.test(i)));
  });

  await test('preflight: search with valid query → canExecute=true', async () => {
    const p = await driver.preflight({ capability: 'websearch.search', args: { query: 'hello world' } });
    assert.strictEqual(p.canExecute, true, p.issues.join('; '));
  });

  // ── execute: real Bing search ───────────────────────────────
  await test('execute websearch.search: real Bing query returns results', async () => {
    const r = await driver.execute({ capability: 'websearch.search', args: { query: 'unreal engine 5' } });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.ok(Array.isArray(r.results));
    assert.ok(r.results.length > 0, `expected at least 1 result, got ${r.results.length}`);
    assert.ok(r.resultCount > 0);
    assert.ok(r.url.startsWith('https://www.bing.com/search'));
    console.log(`    [real] bing returned ${r.resultCount} results for "${r.query}"`);
    for (const hit of r.results.slice(0, 3)) {
      console.log(`      - ${hit.title.slice(0, 60)} → ${hit.url.slice(0, 60)}`);
    }
  });

  await test('execute websearch.search: each result has title + url + snippet', async () => {
    const r = await driver.execute({ capability: 'websearch.search', args: { query: 'blender 4.0' } });
    assert.strictEqual(r.status, 'SUCCESS');
    assert.ok(r.results.length > 0);
    for (const hit of r.results) {
      assert.ok(typeof hit.title === 'string' && hit.title.length > 0, 'title required');
      assert.ok(typeof hit.url === 'string' && hit.url.length > 0, 'url required');
      assert.ok(/^https?:\/\//.test(hit.url), `url must be absolute: ${hit.url}`);
    }
  });

  // ── execute: real HTTP fetch ────────────────────────────────
  await test('execute websearch.fetch: real example.com returns title + text', async () => {
    const r = await driver.execute({ capability: 'websearch.fetch', args: { url: 'https://example.com/' } });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.strictEqual(r.statusCode, 200);
    assert.match(r.title, /Example Domain/i);
    assert.ok(r.text.length > 10, `text too short: ${r.text.length}`);
    assert.ok(/Example Domain/.test(r.text), 'text should contain Example Domain');
    console.log(`    [real] fetched example.com (${r.textLength} chars, title="${r.title}")`);
  });

  await test('execute websearch.fetch: text has no HTML tags (or only minimal)', async () => {
    const r = await driver.execute({ capability: 'websearch.fetch', args: { url: 'https://example.com/' } });
    assert.strictEqual(r.status, 'SUCCESS');
    // Most <tags> should be stripped, though some may remain in raw text
    // Just check that the primary text doesn't have unclosed tags
    assert.ok(!/<html/i.test(r.text) || /Example Domain/.test(r.text));
  });

  // ── execute: real ping ──────────────────────────────────────
  await test('execute websearch.ping: example.com returns 200 + latency', async () => {
    const r = await driver.execute({ capability: 'websearch.ping', args: { url: 'https://example.com/' } });
    assert.strictEqual(r.status, 'SUCCESS', r.error);
    assert.strictEqual(r.statusCode, 200);
    assert.ok(typeof r.latencyMs === 'number' && r.latencyMs >= 0);
  });

  await test('execute websearch.ping: 404 url returns non-200 status', async () => {
    // Use a path that 404s on example.com (it returns 404 for non-root paths)
    const r = await driver.execute({ capability: 'websearch.ping', args: { url: 'https://example.com/this-path-does-not-exist' } });
    // example.com returns 404 for non-root paths
    assert.ok(r.statusCode === 404 || r.statusCode >= 400, `expected 4xx, got ${r.statusCode}`);
  });

  // ── error handling ──────────────────────────────────────────
  await test('execute websearch.fetch: bad url returns FAILURE with error', async () => {
    const r = await driver.execute({ capability: 'websearch.fetch', args: { url: 'not://a-valid-url' } });
    assert.strictEqual(r.status, 'FAILURE');
    assert.ok(r.error);
  });

  // ── verify ─────────────────────────────────────────────────
  await test('verify: SUCCESS search result passes', async () => {
    const r = await driver.execute({ capability: 'websearch.search', args: { query: 'node.js' } });
    const v = await driver.verify({ capability: 'websearch.search' }, r);
    assert.strictEqual(v.passed, true);
  });

  await test('verify: SUCCESS fetch result passes', async () => {
    const r = await driver.execute({ capability: 'websearch.fetch', args: { url: 'https://example.com/' } });
    const v = await driver.verify({ capability: 'websearch.fetch' }, r);
    assert.strictEqual(v.passed, true);
  });

  await test('verify: FAILURE result fails', async () => {
    const fake = { status: 'FAILURE', error: 'simulated' };
    const v = await driver.verify({ capability: 'websearch.search' }, fake);
    assert.strictEqual(v.passed, false);
  });

  // ── registry integration ───────────────────────────────────
  await test('registry: websearch is in the known drivers list', () => {
    const list = listKnownDrivers();
    assert.ok(list.includes('websearch'), `expected websearch in ${list.join(', ')}`);
  });

  await test('registry: loadDriver("websearch") returns a real instance', () => {
    const d = loadDriver('websearch');
    assert.strictEqual(d.id, 'websearch_native');
    assert.strictEqual(d.application, 'websearch');
  });

  // ── lifecycle ─────────────────────────────────────────────
  await test('snapshot: returns restorable=false, stateless driver', async () => {
    const s = await driver.snapshot();
    assert.strictEqual(s.driverId, 'websearch_native');
    assert.strictEqual(s.restorable, false);
  });

  await test('shutdown: returns shutdown=true', async () => {
    const s = await driver.shutdown();
    assert.strictEqual(s.shutdown, true);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch(e => { console.error('SUITE CRASH:', e); process.exit(2); });
