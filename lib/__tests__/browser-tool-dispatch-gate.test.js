'use strict';
/**
 * lib/__tests__/browser-tool-dispatch-gate.test.js
 * ════════════════════════════════════════════════════════════════════════
 * The browser tool dispatch gate: lib/tools-pc.js browser tools must consult
 * lib/browse-policy.js evaluate() BEFORE driving the browser.
 *
 * Two classes of test, deliberately separated:
 *
 *   A. STRUCTURAL / FAIL-CLOSED tests — run TODAY against code that exists.
 *      These assert the real browser tool surface and, critically, that a
 *      BROKEN policy module cannot silently unregister the browser tools
 *      (lib/tools/index.js wraps registerAll() in try/catch, so a throwing
 *      require would drop every PC tool, not just browser ones).
 *
 *   B. GATE tests — written against the CONTRACT (browse-policy.evaluate()
 *      returning {decision,code,reason}) and run only once lib/browse-policy.js
 *      actually exists. Until then they are EXPLICIT SKIPS with a printed
 *      reason, never silent passes.
 *
 * The policy is injected via require.cache so the REAL gate wiring in
 * tools-pc.js is exercised — no production file is modified or stubbed in
 * place. A fake browser-session is injected the same way, so a DENY can be
 * proven to short-circuit BEFORE the browser is ever driven.
 */

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-browse-gate-'));
process.env.PURPCLAW_DATA = TMP_ROOT;
process.env.PURPCLAW_STATE_DIR = TMP_ROOT;

const LIB = path.join(__dirname, '..');
const POLICY_PATH = path.join(LIB, 'browse-policy.js');
const TOOLS_PC = path.join(LIB, 'tools-pc.js');
const BROWSER_SESSION = path.join(LIB, 'browser-session.js');
const POLICY_EXISTS = fs.existsSync(POLICY_PATH);
const ABSENT_REASON =
  'MODULE_ABSENT: lib/browse-policy.js does not exist yet — the dispatch gate under test is unimplemented';

if (!POLICY_EXISTS) console.log(`# SKIP-REASON: ${ABSENT_REASON}`);

const BROWSER_TOOLS = [
  'browser_open', 'browser_screenshot', 'browser_get_content', 'browser_click',
  'browser_type', 'browser_tabs', 'browser_observe', 'browser_play',
  'browser_js', 'browser_close', 'browser_memory',
];

/** Fresh registry stub matching the ToolRegistry surface tools-pc uses. */
function freshRegistry() {
  const m = new Map();
  return { register: (t) => m.set(t.name, t), get: (n) => m.get(n), size: () => m.size, names: () => [...m.keys()] };
}

/** Drop a module (and its dependents) from the require cache so it re-resolves. */
function evict(...absPaths) {
  for (const p of absPaths) {
    try { delete require.cache[require.resolve(p)]; } catch { /* never loaded */ }
  }
  // tools-pc lazily requires browser-session / browser-memory inside execute(),
  // but purge every lib/ top-level module so injected fakes win.
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(LIB + path.sep) && !key.includes(`${path.sep}__tests__${path.sep}`)) {
      try { delete require.cache[key]; } catch { /* ignore */ }
    }
  }
}

/**
 * Install a fake module at `targetPath` and re-require tools-pc against it.
 * Returns { reg, policyCalls, browserCalls }.
 */
function withInjected({ policy, policyThrows = false, browserThrows = false }) {
  evict(TOOLS_PC);

  const policyCalls = [];
  const browserCalls = [];

  if (policyThrows) {
    require.cache[POLICY_PATH] = new Module(`${POLICY_PATH}\0broken`, null);
    require.cache[POLICY_PATH].filename = POLICY_PATH;
    require.cache[POLICY_PATH].loaded = true;
    require.cache[POLICY_PATH].exports = new Proxy({}, {
      get(_t, prop) {
        if (prop === '__esModule') return false;
        throw new Error(`browse-policy is broken: ${String(prop)} accessed`);
      },
    });
  } else if (policy) {
    const mod = new Module(`${POLICY_PATH}\0fake`, null);
    mod.filename = POLICY_PATH;
    mod.loaded = true;
    mod.exports = policy(policyCalls);
    require.cache[POLICY_PATH] = mod;
  }

  const bs = new Module(`${BROWSER_SESSION}\0fake`, null);
  bs.filename = BROWSER_SESSION;
  bs.loaded = true;
  bs.exports = new Proxy({}, {
    get(_t, prop) {
      return (...args) => {
        browserCalls.push({ method: String(prop), args });
        if (browserThrows) throw new Error('browser-session exploded (test guard)');
        return Promise.resolve({ ok: true, url: 'https://example.com/', tabs: [], running: true, value: 1, path: 'p.png', content: 'x', title: 'T', clicked: 'c', by: 'text', typed: 't' });
      };
    },
  });
  require.cache[BROWSER_SESSION] = bs;

  const reg = freshRegistry();
  require(TOOLS_PC).registerAll(reg);
  return { reg, policyCalls, browserCalls };
}

function cleanupInjection() {
  try { delete require.cache[POLICY_PATH]; } catch { /* ignore */ }
  try { delete require.cache[BROWSER_SESSION]; } catch { /* ignore */ }
  evict(TOOLS_PC);
}

// ══ A. STRUCTURAL — these execute against code that exists today ══════════

test('the global tool registry exposes the browser surface', () => {
  // `const { tools } = require('../tools')` destructures the backing Map, and
  // the registry constructor now hangs a bound `list()` off that Map so both
  // spellings work: `tools.list()` and `[...tools.keys()]`. This test used to
  // assert `typeof tools.list === 'undefined'` and fail once it appeared — the
  // assertion existed only to force this comment to be revisited, so it is
  // replaced by the real requirement: both probes must agree.
  const { tools } = require('../tools');
  const names = [...tools.keys()];
  const browserNames = names.filter(n => n.startsWith('browser_'));
  assert.ok(browserNames.length >= BROWSER_TOOLS.length,
    `the global registry must expose the browser surface; found ${browserNames.length}: ${browserNames.join(',')}`);
  for (const name of BROWSER_TOOLS) {
    assert.ok(names.includes(name), `global registry is missing ${name}`);
  }
  assert.strictEqual(typeof tools.list, 'function',
    'tools.list() must stay available on the destructured Map');
  assert.deepStrictEqual(
    tools.list().map(t => t.name).filter(n => n.startsWith('browser_')).sort(),
    browserNames.slice().sort(),
    'tools.list() and [...tools.keys()] must describe the same browser surface',
  );
});

test('registerAll() wires the full browser tool surface', () => {
  const reg = freshRegistry();
  require(TOOLS_PC).registerAll(reg);
  const registered = reg.names().filter(n => n.startsWith('browser_'));
  assert.deepStrictEqual(registered.slice().sort(), BROWSER_TOOLS.slice().sort(),
    `browser tool surface drifted. expected ${BROWSER_TOOLS.length}, got ${registered.length}: ${registered.join(',')}`);
});

test('every browser tool is dispatchable: description, object inputSchema, and an execute function', () => {
  const reg = freshRegistry();
  require(TOOLS_PC).registerAll(reg);
  for (const name of BROWSER_TOOLS) {
    const t = reg.get(name);
    assert.ok(t, `${name} must be registered`);
    assert.strictEqual(typeof t.execute, 'function', `${name}.execute must be a function`);
    assert.ok(typeof t.description === 'string' && t.description.length > 0, `${name}.description must be non-empty`);
    assert.ok(t.inputSchema && t.inputSchema.type === 'object', `${name}.inputSchema must be an object schema`);
  }
});

test('a BROKEN browse-policy require does not unregister the browser tools', () => {
  // lib/tools/index.js wraps registerAll() in a bare try/catch. If tools-pc
  // requires browse-policy eagerly and that require throws, EVERY pc tool
  // vanishes from the registry with no error surfaced. The browser surface
  // must survive an unusable policy module.
  const { reg } = withInjected({ policyThrows: true });
  try {
    const registered = reg.names().filter(n => n.startsWith('browser_'));
    assert.deepStrictEqual(registered.slice().sort(), BROWSER_TOOLS.slice().sort(),
      `a broken policy module must not drop browser tools; got ${registered.length}: ${registered.join(',')}`);
  } finally {
    cleanupInjection();
  }
});

test('browser_tabs and browser_memory dispatch return machine-readable results', async () => {
  const reg = freshRegistry();
  require(TOOLS_PC).registerAll(reg);
  const tabs = await reg.get('browser_tabs').execute({});
  assert.strictEqual(tabs.ok, true, 'browser_tabs must return ok:true');
  assert.strictEqual(typeof tabs.content, 'string', 'browser_tabs must return string content');

  const mem = await reg.get('browser_memory').execute({});
  assert.strictEqual(mem.ok, true, 'browser_memory must return ok:true');
  const parsed = JSON.parse(mem.content);
  assert.ok(parsed.session && parsed.session.browserId,
    `browser_memory must report a session browserId; got ${JSON.stringify(parsed).slice(0, 200)}`);
});

test('browser_memory approval_for returns a verdict object for a named tool', async () => {
  const reg = freshRegistry();
  require(TOOLS_PC).registerAll(reg);
  const res = await reg.get('browser_memory').execute({ approval_for: 'browser_open' });
  assert.strictEqual(res.ok, true, 'approval lookup must succeed');
  const v = JSON.parse(res.content);
  assert.ok(['ALLOW', 'DENY', 'APPROVAL_REQUIRED'].includes(v.decision),
    `approval verdict must be machine-readable; got ${JSON.stringify(v)}`);
  assert.ok(typeof v.reason === 'string' && v.reason.length > 0, 'approval verdict must carry a reason');
});

// ══ B. GATE — contract tests, skipped until browse-policy exists ══════════

test('GATE: the gate calls browse-policy.evaluate() before driving the browser', { skip: POLICY_EXISTS ? false : ABSENT_REASON }, async () => {
  const { reg, policyCalls, browserCalls } = withInjected({
    policy: (calls) => ({
      evaluate: (input) => {
        calls.push(input);
        return { decision: 'ALLOW', code: 'TEST_ALLOW', reason: 'gate test allow' };
      },
    }),
  });
  try {
    const res = await reg.get('browser_open').execute({ url: 'https://example.com/' });
    assert.ok(policyCalls.length > 0,
      'browser_open must consult browse-policy.evaluate() before executing — no policy call was made');
    const call = policyCalls[0];
    assert.ok(call && (call.tool || call.url || call.args),
      `evaluate() must receive the call context; got ${JSON.stringify(call)}`);
    assert.strictEqual(res.ok, true, 'an ALLOW verdict must let the tool run');
    assert.ok(browserCalls.length > 0, 'the browser should have been driven after ALLOW');
  } finally {
    cleanupInjection();
  }
});

test('GATE: a DENY verdict short-circuits before the browser is driven', { skip: POLICY_EXISTS ? false : ABSENT_REASON }, async () => {
  const { reg, policyCalls, browserCalls } = withInjected({
    browserThrows: true, // any browser call at all will throw loudly
    policy: (calls) => ({
      evaluate: (input) => {
        calls.push(input);
        return { decision: 'DENY', code: 'TEST_DENY', reason: 'gate test deny' };
      },
    }),
  });
  try {
    const res = await reg.get('browser_open').execute({ url: 'https://example.com/' });
    assert.ok(policyCalls.length > 0, 'the gate must be consulted for browser_open');
    assert.strictEqual(browserCalls.length, 0,
      `a DENY verdict must stop the call BEFORE the browser is touched; browser was driven: ${JSON.stringify(browserCalls)}`);
    assert.notStrictEqual(res.ok, true,
      `a DENY verdict must not return ok:true; got ${JSON.stringify(res)}`);
  } finally {
    cleanupInjection();
  }
});

test('GATE: an ASK verdict is reported to the caller instead of silently proceeding', { skip: POLICY_EXISTS ? false : ABSENT_REASON }, async () => {
  const { reg, browserCalls } = withInjected({
    policy: () => ({
      evaluate: () => ({ decision: 'ASK', code: 'TEST_ASK', reason: 'gate test needs approval' }),
    }),
  });
  try {
    const res = await reg.get('browser_open').execute({ url: 'https://example.com/' });
    assert.notStrictEqual(res.ok, true,
      `an unresolved ASK must not report plain success; got ${JSON.stringify(res)}`);
    assert.strictEqual(browserCalls.length, 0,
      `an unresolved ASK must not drive the browser; drove: ${JSON.stringify(browserCalls)}`);
  } finally {
    cleanupInjection();
  }
});

test('GATE: a kill switch engaged in the policy denies browser dispatch', { skip: POLICY_EXISTS ? false : ABSENT_REASON }, async () => {
  const real = require(POLICY_PATH);
  const wasOn = real.killSwitch();
  real.setKillSwitch(true, 'browser dispatch gate test');
  try {
    const { reg, browserCalls } = withInjected({ browserThrows: true });
    try {
      const res = await reg.get('browser_open').execute({ url: 'https://example.com/' });
      assert.notStrictEqual(res.ok, true,
        `with the kill switch engaged, browser_open must not succeed; got ${JSON.stringify(res)}`);
      assert.strictEqual(browserCalls.length, 0,
        `the kill switch must stop the call before the browser is driven; drove: ${JSON.stringify(browserCalls)}`);
    } finally {
      cleanupInjection();
    }
  } finally {
    real.setKillSwitch(wasOn, 'browser dispatch gate test restore');
  }
});

test('GATE: a host denied in the policy denies browser_open for that host', { skip: POLICY_EXISTS ? false : ABSENT_REASON }, async () => {
  const real = require(POLICY_PATH);
  const host = `gate-denied-${Date.now()}.example`;
  real.denyHost(host);
  try {
    const { reg, browserCalls } = withInjected({ browserThrows: true });
    try {
      const res = await reg.get('browser_open').execute({ url: `https://${host}/page` });
      assert.notStrictEqual(res.ok, true,
        `a denied host must not be browsable; got ${JSON.stringify(res)}`);
      assert.strictEqual(browserCalls.length, 0,
        `a denied host must not reach the browser; drove: ${JSON.stringify(browserCalls)}`);
    } finally {
      cleanupInjection();
    }
  } finally {
    try { real.allowHost(host); } catch { /* best effort */ }
  }
});

after(() => {
  cleanupInjection();
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});
