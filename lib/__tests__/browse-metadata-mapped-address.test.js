/**
 * Regression tests for the mapped-address (IPv4-in-IPv6) bypass.
 *
 * WHATWG URL rewrites an IPv4-mapped literal to HEX before this module ever
 * sees it: http://[::ffff:169.254.169.254]/ arrives with hostname
 * "[::ffff:a9fe:a9fe]". A hard-deny list written in dotted quad therefore
 * matches nothing, and the metadata service is reachable through the mapped
 * spelling even while the literal spelling stays blocked.
 *
 * The failure mode that reached production was subtle and operator-triggered:
 * the PRIVATE_EGRESS reason text told the operator to run
 * allowHost("::ffff:a9fe:a9fe"), and doing exactly as instructed opened the
 * metadata endpoint. So these tests assert three separate things -- the deny,
 * the reason text, and that no allow-list entry can reopen it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * ISOLATION: this suite writes allowHosts to prove no allow-list spelling can
 * reopen the metadata endpoint. node --test runs suites CONCURRENTLY and
 * browse-policy resolves its files from PURPCLAW_STATE_DIR at require time, so
 * without a private state dir this file races any other suite touching policy
 * state. Set BEFORE the require -- it cannot be a normal import.
 */
process.env.PURPCLAW_STATE_DIR = require('path').join(
  require('os').tmpdir(),
  'purpclaw-browse-mapped-' + process.pid,
);

const policy = require('../browse-policy.js');

/** Every spelling of the AWS/Azure/GCP/Alibaba metadata endpoints. */
const METADATA_URLS = [
  'http://169.254.169.254/latest/meta-data/',
  'http://[::ffff:169.254.169.254]/latest/meta-data/',
  'http://100.100.100.200/latest/meta-data/',
  'http://metadata.google.internal/computeMetadata/v1/',
];

/** Put the policy into a known state and hand it back. */
function withPolicy(mutate, run) {
  const original = policy.load();
  const next = { ...original };
  mutate(next);
  policy.save(next);
  try {
    return run();
  } finally {
    policy.save(original);
  }
}

test('metadata endpoints are denied however the address is spelled', () => {
  for (const url of METADATA_URLS) {
    const v = policy.evaluate({ tool: 'browser_open', url });
    assert.equal(v.decision, 'DENY', `${url} must be denied`);
    assert.equal(v.code, policy.CODES.HARD_DENIED, `${url} must be HARD_DENIED`);
    assert.equal(v.blocked, true);
  }
});

test('an IPv4-mapped metadata address cannot be reopened by allow-listing it', () => {
  withPolicy((p) => { p.allowHosts = ['::ffff:a9fe:a9fe', '169.254.169.254']; }, () => {
    // The literal spelling was already blocked; the mapped one was the hole.
    const mapped = policy.evaluate({
      tool: 'browser_open',
      url: 'http://[::ffff:169.254.169.254]/latest/meta-data/',
      operatorInitiated: true,
    });
    assert.equal(mapped.decision, 'DENY', 'mapped spelling must stay denied');
    assert.equal(mapped.code, policy.CODES.HARD_DENIED);

    const literal = policy.evaluate({
      tool: 'browser_open',
      url: 'http://169.254.169.254/latest/meta-data/',
      operatorInitiated: true,
    });
    assert.equal(literal.decision, 'DENY', 'literal spelling must stay denied');
  });
});

test('no allow-list spelling at all can reach the metadata address', () => {
  const spellings = [
    '::ffff:a9fe:a9fe', '[::ffff:a9fe:a9fe]', '::ffff:169.254.169.254',
    '169.254.169.254', '0xa9fe.a9fe', '2852037358',
  ];
  withPolicy((p) => { p.allowHosts = spellings; }, () => {
    for (const url of METADATA_URLS) {
      const v = policy.evaluate({ tool: 'browser_open', url, operatorInitiated: true });
      assert.equal(v.decision, 'DENY', `${url} must be denied even with a hostile allow-list`);
    }
  });
});

test('the refusal never tells the operator to run a command that cannot work', () => {
  const v = policy.evaluate({
    tool: 'browser_open',
    url: 'http://[::ffff:169.254.169.254]/',
    operatorInitiated: true,
  });
  assert.equal(v.decision, 'DENY');
  // The old text said: allowHost("::ffff:a9fe:a9fe") -- which can never work,
  // because allowHost() compares the same normalised form and the hard-deny
  // still wins. Following that advice must not be what we tell people to do.
  assert.doesNotMatch(
    v.reason,
    /allowHost\("::ffff:/,
    'must not recommend an allow-list entry that is refused anyway',
  );
  assert.match(v.reason, /can never be opened/);
});

test('loopback stays refusable, and its advice is honest', () => {
  const v = policy.evaluate({
    tool: 'browser_open',
    url: 'http://[::ffff:127.0.0.1]/',
    operatorInitiated: true,
  });
  assert.equal(v.decision, 'DENY');
  assert.equal(v.code, policy.CODES.PRIVATE_EGRESS);
  // Loopback is legitimately allow-listable, so it must NOT claim it is
  // a credential endpoint -- and must not recommend the dead mapped spelling.
  assert.doesNotMatch(v.reason, /can never be opened/);
  assert.doesNotMatch(v.reason, /allowHost\("::ffff:/);
});

test('a plain private host still gets a usable remedy', () => {
  const v = policy.evaluate({ tool: 'browser_open', url: 'http://192.168.1.1/' });
  assert.equal(v.decision, 'DENY');
  assert.equal(v.code, policy.CODES.PRIVATE_EGRESS);
  assert.match(v.reason, /allowHost\("192\.168\.1\.1"\)/);
});

test('ordinary browsing is unaffected by the mapped-address fix', () => {
  for (const url of [
    'https://example.com/',
    'https://sub.example.co.uk/path?q=1',
    'http://example.com:8080/',
  ]) {
    // operatorInitiated: the default 'standard' rung ASKs on browser_open, and
    // an unresolved ASK is a refusal. The question here is whether the fix
    // broke a reachable destination, not what the default profile does.
    const v = policy.evaluate({ tool: 'browser_open', url, operatorInitiated: true });
    assert.equal(v.decision, 'ALLOW', `${url} must still be reachable`);
  }
});

test('the fix does not weaken the other hard refusals', () => {
  const cases = [
    ['file:///C:/Windows/win.ini', policy.CODES.SCHEME_NOT_ALLOWED],
    ['https://user:pass@example.com/', policy.CODES.CREDENTIALS_IN_URL],
    ['http://192.168.1.1/', policy.CODES.PRIVATE_EGRESS],
    ['http://10.0.0.1/', policy.CODES.PRIVATE_EGRESS],
    ['http://172.16.0.1/', policy.CODES.PRIVATE_EGRESS],
  ];
  for (const [url, code] of cases) {
    const v = policy.evaluate({ tool: 'browser_open', url });
    assert.equal(v.decision, 'DENY', `${url} must be denied`);
    assert.equal(v.code, code, `${url} must be ${code}`);
  }
});
