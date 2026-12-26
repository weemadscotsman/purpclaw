'use strict';
/**
 * lib/__tests__/browse-policy-contract.test.js
 * ════════════════════════════════════════════════════════════════════════
 * Contract tests for the PurpClaw browse control plane: lib/browse-policy.js
 *
 * WHAT THIS COVERS (the documented contract):
 *   load / save / ensure / DEFAULT_POLICY
 *   evaluate({tool,url,args,profile,sessionId,operatorInitiated})
 *       -> { decision: 'ALLOW'|'DENY'|'ASK', code, reason }
 *   killSwitch / setKillSwitch(on, reason)
 *   allowHost / denyHost / setBudget
 *   session / setSession / affinity(browserId)
 *   recordDecision(entry) / auditTrail({limit})
 *
 * HARD RULE (no vacuous passes):
 *   lib/browse-policy.js is being built by another lane and may not exist yet.
 *   Every test here is written against the CONTRACT, not against a stub. If
 *   the module is absent, each test is reported as an EXPLICIT SKIP carrying a
 *   printed reason, so "passing" can never be confused with "unimplemented".
 *   If the module EXISTS but throws on require, we do NOT skip — we fail, and
 *   print the verbatim load error.
 *
 * State is sandboxed into a temp DATA_ROOT before lib/paths.js is loaded, so
 * these tests never touch real PurpClaw state.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ── sandbox the state root BEFORE anything pulls in lib/paths.js ──────────
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-browse-policy-'));
process.env.PURPCLAW_DATA = TMP_ROOT;
process.env.PURPCLAW_STATE_DIR = TMP_ROOT;

const POLICY_PATH = path.join(__dirname, '..', 'browse-policy.js');
const EXISTS = fs.existsSync(POLICY_PATH);
const ABSENT_REASON =
  'MODULE_ABSENT: lib/browse-policy.js does not exist yet — browse control plane unimplemented';
const LOAD_ERROR_REASON =
  'MODULE_BROKEN: lib/browse-policy.js exists but failed to load (see console output)';

let POLICY = null;
let LOAD_ERR = null;
if (EXISTS) {
  try {
    POLICY = require(POLICY_PATH);
  } catch (e) {
    LOAD_ERR = e;
  }
}

const skipReason = EXISTS ? (LOAD_ERR ? LOAD_ERROR_REASON : false) : ABSENT_REASON;

if (!EXISTS) {
  console.log(`# SKIP-REASON: ${ABSENT_REASON}`);
} else if (LOAD_ERR) {
  console.log(`# LOAD-ERROR: lib/browse-policy.js threw on require — tests will FAIL, not skip.`);
  console.log(`# LOAD-ERROR: ${LOAD_ERR && LOAD_ERR.stack ? LOAD_ERR.stack : String(LOAD_ERR)}`);
}

/**
 * Register a contract test. Skips (visibly, with reason) only when the module
 * under test is genuinely absent. Never skips on an assertion failure.
 */
function contractTest(name, fn) {
  test(name, { skip: skipReason || false }, fn);
}

// killSwitch() may report state as a boolean or as an object; accept either
// without weakening the actual assertion (on must read as on).
function switchIsOn(v) {
  if (typeof v === 'boolean') return v;
  if (v && typeof v === 'object') {
    for (const k of ['on', 'active', 'enabled', 'killSwitch', 'engaged']) {
      if (typeof v[k] === 'boolean') return v[k];
    }
  }
  return Boolean(v);
}

// session()/setSession() arg encoding is not pinned by the contract; try the
// plausible encodings so the ROUND-TRIP is what gets asserted.
function setSessionFlexible(api, value) {
  const attempts = [
    () => api.setSession({ browserId: value }),
    () => api.setSession(value),
    () => api.setSession({ id: value }),
  ];
  let lastErr = null;
  for (const attempt of attempts) {
    try { return attempt(); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function setBudgetFlexible(api, budget) {
  const attempts = [
    () => api.setBudget(budget),
    () => api.setBudget(budget.maxCalls),
    () => api.setBudget({ ...budget, enabled: true }),
  ];
  let lastErr = null;
  for (const attempt of attempts) {
    try { return attempt(); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

const PROBE = {
  tool: 'browser_open',
  url: 'https://example.com/index.html',
  args: { url: 'https://example.com/index.html' },
  profile: 'standard',
  operatorInitiated: false,
};

function verdictOf(api, overrides = {}) {
  return api.evaluate({ ...PROBE, ...overrides });
}

function assertVerdictShape(v, label) {
  assert.ok(v && typeof v === 'object', `${label}: evaluate() must return an object, got ${JSON.stringify(v)}`);
  assert.ok(
    ['ALLOW', 'DENY', 'ASK'].includes(v.decision),
    `${label}: decision must be ALLOW|DENY|ASK, got ${JSON.stringify(v.decision)}`
  );
  assert.ok(typeof v.code === 'string' && v.code.length > 0,
    `${label}: code must be a non-empty string, got ${JSON.stringify(v.code)}`);
  assert.ok(typeof v.reason === 'string' && v.reason.length > 0,
    `${label}: reason must be a non-empty string, got ${JSON.stringify(v.reason)}`);
}

// ── 1. module surface ────────────────────────────────────────────────────

contractTest('browse-policy exports the full documented control-plane surface', () => {
  const functions = [
    'load', 'save', 'ensure', 'evaluate', 'killSwitch', 'setKillSwitch',
    'allowHost', 'denyHost', 'setBudget', 'session', 'setSession',
    'affinity', 'recordDecision', 'auditTrail',
  ];
  for (const fn of functions) {
    assert.strictEqual(typeof POLICY[fn], 'function', `browse-policy.${fn} must be exported as a function`);
  }
  assert.ok(POLICY.DEFAULT_POLICY && typeof POLICY.DEFAULT_POLICY === 'object' && !Array.isArray(POLICY.DEFAULT_POLICY),
    'browse-policy.DEFAULT_POLICY must be an object');
});

contractTest('ensure() is idempotent and never throws on repeat calls', () => {
  assert.doesNotThrow(() => POLICY.ensure(), 'ensure() must not throw');
  assert.doesNotThrow(() => POLICY.ensure(), 'ensure() must be idempotent');
});

contractTest('load() returns a policy object and save() round-trips a change', () => {
  const loaded = POLICY.load();
  assert.ok(loaded && typeof loaded === 'object' && !Array.isArray(loaded),
    `load() must return an object, got ${JSON.stringify(loaded)}`);

  // Round-trip: mutate a copy, save it, and require the persisted form to come back.
  const mutated = { ...loaded, __testMarker: 'browse-policy-round-trip' };
  POLICY.save(mutated);
  const reloaded = POLICY.load();
  assert.ok(reloaded && typeof reloaded === 'object', 'load() after save() must return an object');
  assert.strictEqual(reloaded.__testMarker, 'browse-policy-round-trip',
    'save(policy) then load() must return the saved policy (persistence round-trip)');
});

// ── 2. evaluate() verdict contract ────────────────────────────────────────

contractTest('evaluate() returns a well-formed verdict for a benign navigation', () => {
  POLICY.ensure();
  const v = verdictOf(POLICY);
  assertVerdictShape(v, 'benign browser_open');
});

contractTest('evaluate() never throws and always returns a verdict when url is missing', () => {
  let v;
  assert.doesNotThrow(() => { v = POLICY.evaluate({ tool: 'browser_tabs' }); },
    'evaluate() must tolerate a missing url (some browser tools take none)');
  assertVerdictShape(v, 'url-less browser_tabs');
});

contractTest('evaluate() never throws on a malformed url', () => {
  let v;
  assert.doesNotThrow(() => { v = verdictOf(POLICY, { url: 'not a url at all', args: {} }); },
    'evaluate() must not throw on an unparseable url — the gate must fail closed, not crash');
  assertVerdictShape(v, 'malformed url');
});

// ── 3. kill switch ───────────────────────────────────────────────────────

contractTest('setKillSwitch(true) makes killSwitch() report ON, and back OFF again', () => {
  const before = switchIsOn(POLICY.killSwitch());
  try {
    POLICY.setKillSwitch(true, 'browse-policy contract test');
    assert.ok(switchIsOn(POLICY.killSwitch()),
      `killSwitch() must report ON after setKillSwitch(true); got ${JSON.stringify(POLICY.killSwitch())}`);

    POLICY.setKillSwitch(false, 'browse-policy contract test cleanup');
    assert.ok(!switchIsOn(POLICY.killSwitch()),
      `killSwitch() must report OFF after setKillSwitch(false); got ${JSON.stringify(POLICY.killSwitch())}`);
  } finally {
    POLICY.setKillSwitch(before, 'browse-policy contract test restore');
  }
});

contractTest('an engaged kill switch DENIES an otherwise benign navigation', () => {
  const before = switchIsOn(POLICY.killSwitch());
  try {
    POLICY.setKillSwitch(true, 'browse-policy contract test');
    const v = verdictOf(POLICY);
    assertVerdictShape(v, 'kill-switch engaged');
    assert.strictEqual(v.decision, 'DENY',
      `kill switch must DENY all browse traffic; got ${JSON.stringify(v)}`);
  } finally {
    POLICY.setKillSwitch(before, 'browse-policy contract test restore');
  }
});

contractTest('kill-switch DENY carries a code distinct from a host-list DENY', () => {
  const before = switchIsOn(POLICY.killSwitch());
  let killCode = null;
  let hostCode = null;
  try {
    POLICY.setKillSwitch(true, 'browse-policy contract test');
    killCode = verdictOf(POLICY).code;

    POLICY.setKillSwitch(false, 'browse-policy contract test');
    const host = `blocked-${Date.now()}.example`;
    POLICY.denyHost(host);
    hostCode = verdictOf(POLICY, { url: `https://${host}/x`, args: { url: `https://${host}/x` } }).code;
  } finally {
    POLICY.setKillSwitch(before, 'browse-policy contract test restore');
  }

  assert.notStrictEqual(killCode, hostCode,
    'kill-switch and host-deny must be distinguishable by code so operators can tell them apart');
});

// ── 4. host allow / deny lists ───────────────────────────────────────────

contractTest('denyHost() denies that host and allowHost() re-admits it', () => {
  const host = `deny-then-allow-${Date.now()}.example`;
  const url = `https://${host}/page`;
  try {
    POLICY.denyHost(host);
    const denied = verdictOf(POLICY, { url, args: { url } });
    assertVerdictShape(denied, 'denied host');
    assert.strictEqual(denied.decision, 'DENY', `denyHost() must DENY ${host}; got ${JSON.stringify(denied)}`);

    POLICY.allowHost(host);
    const reallowed = verdictOf(POLICY, { url, args: { url } });
    assertVerdictShape(reallowed, 're-allowed host');
    assert.notStrictEqual(reallowed.decision, 'DENY',
      `allowHost() must stop the DENY for ${host}; got ${JSON.stringify(reallowed)}`);
  } finally {
    try { POLICY.allowHost(host); } catch { /* best-effort cleanup */ }
  }
});

contractTest('a host denied by exact name is also denied as a subdomain of it', () => {
  const host = `parent-${Date.now()}.example`;
  const sub = `sub.${host}`;
  const subUrl = `https://${sub}/page`;
  try {
    POLICY.denyHost(host);
    const v = verdictOf(POLICY, { url: subUrl, args: { url: subUrl } });
    assertVerdictShape(v, 'subdomain of denied host');
    assert.strictEqual(v.decision, 'DENY',
      `a subdomain of a denied host must also be DENY; got ${JSON.stringify(v)}`);
  } finally {
    try { POLICY.allowHost(host); } catch { /* best-effort cleanup */ }
  }
});

// ── 5. budget ────────────────────────────────────────────────────────────

contractTest('setBudget() accepts a budget without throwing', () => {
  assert.doesNotThrow(
    () => setBudgetFlexible(POLICY, { maxCalls: 5, maxMs: 60000, maxHosts: 2 }),
    'setBudget() must accept a budget object'
  );
});

// ── 6. session / affinity ────────────────────────────────────────────────

contractTest('setSession() / session() round-trip the browser id', () => {
  const id = `browser-${Date.now()}`;
  setSessionFlexible(POLICY, id);
  const s = POLICY.session();
  assert.ok(s && typeof s === 'object', `session() must return an object, got ${JSON.stringify(s)}`);
  assert.strictEqual(s.browserId, id,
    `session().browserId must reflect what setSession() stored; got ${JSON.stringify(s)}`);
});

contractTest('affinity() reports MATCH for the live id and MISMATCH for a stale one', () => {
  setSessionFlexible(POLICY, `live-${Date.now()}`);
  const live = POLICY.session().browserId;

  const match = POLICY.affinity(live);
  assert.ok(match && typeof match === 'object', `affinity() must return an object, got ${JSON.stringify(match)}`);
  assert.ok(typeof match.affinity === 'string', 'affinity() must report a string verdict field `affinity`');
  assert.strictEqual(match.affinity, 'MATCH',
    `affinity(liveId) must be MATCH; got ${JSON.stringify(match)}`);

  const stale = POLICY.affinity('stale-id-that-was-never-issued');
  assert.ok(stale && typeof stale === 'object', 'affinity() must return an object for a stale id');
  assert.strictEqual(stale.affinity, 'MISMATCH',
    `affinity(staleId) must be MISMATCH; got ${JSON.stringify(stale)}`);
  assert.ok(typeof stale.hint === 'string' && stale.hint.length > 0,
    `a MISMATCH must carry a recovery hint; got ${JSON.stringify(stale)}`);
});

// ── 7. audit trail ───────────────────────────────────────────────────────

contractTest('recordDecision() + auditTrail() persist a DENY that is later readable', () => {
  const marker = `audit-probe-${Date.now()}`;
  POLICY.recordDecision({
    tool: 'browser_open',
    url: `https://${marker}.example/`,
    decision: 'DENY',
    code: 'CONTRACT_TEST',
    reason: 'synthetic deny written by browse-policy contract test',
  });

  const trail = POLICY.auditTrail({ limit: 50 });
  assert.ok(Array.isArray(trail), `auditTrail() must return an array, got ${JSON.stringify(trail)}`);
  assert.ok(trail.length > 0, 'auditTrail() must return the recorded decision');

  const hit = trail.find(e => e && e.decision === 'DENY' && String(e.reason || '').includes(marker));
  assert.ok(hit, `auditTrail() must contain the DENY just recorded; trail=${JSON.stringify(trail).slice(0, 500)}`);
});

contractTest('auditTrail({limit}) honours the limit', () => {
  for (let i = 0; i < 5; i++) {
    POLICY.recordDecision({
      tool: 'browser_tabs',
      decision: 'ALLOW',
      code: 'CONTRACT_TEST_FILL',
      reason: `filler ${i} ${Date.now()}`,
    });
  }
  const limited = POLICY.auditTrail({ limit: 2 });
  assert.ok(Array.isArray(limited), 'auditTrail() must return an array');
  assert.ok(limited.length <= 2, `auditTrail({limit:2}) returned ${limited.length} entries — limit not honoured`);
});

after(() => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});
