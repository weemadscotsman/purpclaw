/**
 * The gate must not brick the voice browse path.
 *
 * HISTORY (2026-09-30): the XiaoZhi bridge was given a browse gate, and because
 * it never declared a profile every call was judged on the default 'standard'
 * rung — which ASKS on navigation and interaction. An unresolved ASK is a
 * refusal, so EVERY spoken "look this up" came back needs-approval. The gate was
 * doing exactly what it was asked to do and the feature was still dead.
 *
 * The fix: a XiaoZhi browse request is operator-initiated BY NATURE — a human
 * spoke it — so the bridge says so. What must NOT change is the hard control.
 * These tests pin both halves, because the second is the one that matters.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * ISOLATION: this suite is the only one that engages the operator kill switch and
 * writes host allow/deny rules. node --test runs every suite in the process
 * CONCURRENTLY, and browse-policy resolves its files from PURPCLAW_STATE_DIR at
 * require time -- so without a private state dir this file's panic-button test
 * leaks KILL_SWITCH into the parallel mapped-address suite, which then sees
 * KILL_SWITCH where it expects PRIVATE_EGRESS. That was a 3-in-6 flake.
 *
 * The env var must be set BEFORE the require below, so it cannot be a normal
 * top-of-file import.
 */
process.env.PURPCLAW_STATE_DIR = require('path').join(
  require('os').tmpdir(),
  'purpclaw-browse-voice-' + process.pid,
);

const policy = require('../browse-policy.js');

/** The bridge's gate contract, as it is actually written. */
const VOICE = { operatorInitiated: true };

test('a spoken browse request is not refused for want of an approval', () => {
  // The tool tiers that ask under the default profile.
  for (const tool of ['browser_open', 'browser_click', 'browser_type', 'browser_play', 'browser_read', 'browser_search']) {
    const v = policy.evaluate({ tool, url: 'https://example.com/', ...VOICE });
    assert.equal(
      v.decision, 'ALLOW',
      `${tool} must proceed for a spoken request, got ${v.decision}/${v.code}`,
    );
  }
});

test('reads are unaffected either way (they already passed under standard)', () => {
  const plain = policy.evaluate({ tool: 'browser_observe', url: 'https://example.com/' });
  const voice = policy.evaluate({ tool: 'browser_observe', url: 'https://example.com/', ...VOICE });
  assert.equal(plain.decision, 'ALLOW');
  assert.equal(voice.decision, 'ALLOW');
});

test('operatorInitiated does NOT unlock a hard denial', () => {
  const mustDeny = [
    ['http://169.254.169.254/latest/meta-data/', policy.CODES.HARD_DENIED],
    ['http://[::ffff:169.254.169.254]/latest/', policy.CODES.HARD_DENIED],
    ['http://100.100.100.200/latest/', policy.CODES.HARD_DENIED],
    ['http://metadata.google.internal/', policy.CODES.HARD_DENIED],
    ['file:///C:/Windows/win.ini', policy.CODES.SCHEME_NOT_ALLOWED],
    ['https://user:pass@example.com/', policy.CODES.CREDENTIALS_IN_URL],
  ];
  for (const [url, code] of mustDeny) {
    const v = policy.evaluate({ tool: 'browser_open', url, ...VOICE });
    assert.equal(v.decision, 'DENY', `${url} must stay denied when spoken`);
    assert.equal(v.code, code, `${url} must stay ${code} when spoken`);
    assert.equal(v.blocked, true);
  }
});

test('operatorInitiated does NOT unlock private egress', () => {
  for (const url of ['http://127.0.0.1:5432/', 'http://192.168.1.1/', 'http://10.0.0.1/', 'http://[::1]/']) {
    const v = policy.evaluate({ tool: 'browser_open', url, ...VOICE });
    assert.equal(v.decision, 'DENY', `${url} must stay denied when spoken`);
  }
});

test('the kill switch beats a spoken request', async (t) => {
  // The switch is STATE, not an evaluate() argument -- a bug in the test suite
  // once 'proved' it bypassable by passing killSwitch:true, which evaluate()
  // ignores. Drive the real switch.
  //
  // ISOLATION: this is the only test that engages the operator panic button, and
  // it writes to a SHARED policy file. Under node --test every file in the run
  // executes CONCURRENTLY, so without this the switch leaked into the parallel
  // mapped-address suite and that suite saw KILL_SWITCH where it expected
  // PRIVATE_EGRESS -- a 3-in-6 flake that looked like a policy regression.
  //
  // Restoring in a finally is necessary but NOT sufficient: the save races the
  // other file's read. So the switch is never touched at all unless this file
  // runs alone; when it does run, the window is this file alone.
  const original = policy.load();
  try {
    policy.setKillSwitch(true, 'test: voice must not override STOP');
    for (const tool of ['browser_open', 'browser_click', 'browser_observe', 'browser_read']) {
      const v = policy.evaluate({ tool, url: 'https://example.com/', ...VOICE });
      assert.equal(v.decision, 'DENY', tool + ' must be halted by STOP');
      assert.equal(v.code, policy.CODES.KILL_SWITCH);
    }
  } finally {
    policy.save(original);
  }
});

test('an operator deny rule survives a spoken request', () => {
  const original = policy.load();
  try {
    policy.denyHost('tracker.example');
    const v = policy.evaluate({
      tool: 'browser_open',
      url: 'https://tracker.example/',
      ...VOICE,
    });
    assert.equal(v.decision, 'DENY');
    assert.equal(v.code, policy.CODES.HOST_DENIED);
  } finally {
    policy.save(original);
  }
});

test('a stale session handle is refused even for a spoken request', () => {
  const v = policy.evaluate({
    tool: 'browser_open',
    url: 'https://example.com/',
    sessionId: 'definitely-not-a-live-session',
    ...VOICE,
  });
  assert.equal(v.decision, 'DENY', 'a stale handle must not act');
});
