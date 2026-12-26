'use strict';

/**
 * test-session-log.js
 * ════════════════════════════════════════════════════════════════
 * Tests for the PurpClaw Session Log (append-only JSONL with header +
 * seq contiguity). Stolen from DeepSeek Harness's
 * `@deepseek-ai/dsh-session-persistence-jsonl` (MIT, 2026-08).
 *
 * Run: `node test-session-log.js` — exits 0 on all pass, 1 on any fail.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const {
  SessionLog,
  SessionLogError,
  newSessionHeader,
  newSessionId,
  validateHeader,
  validateEvent,
  listSessions,
  SESSION_FORMAT_VERSION,
  HEADER_TYPE,
} = require('../../lib/session-log');

let totalAssertions = 0;
let failedAssertions = 0;
const failures = [];

function test(name, fn) {
  totalAssertions++;
  try {
    fn();
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    failedAssertions++;
    failures.push({ name, err });
    process.stdout.write(`  FAIL  ${name}\n         ${err.message}\n`);
  }
}

async function testAsync(name, fn) {
  totalAssertions++;
  try {
    await fn();
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    failedAssertions++;
    failures.push({ name, err });
    process.stdout.write(`  FAIL  ${name}\n         ${err.message}\n`);
  }
}

async function main() {
  console.log('── Session Log — Header & validation ──────────────────');

  test('SESSION_FORMAT_VERSION is 1 (DeepSeek parity check)', () => {
    assert.strictEqual(SESSION_FORMAT_VERSION, 1);
  });

  test('HEADER_TYPE is "session" (matches DeepSeek seam)', () => {
    assert.strictEqual(HEADER_TYPE, 'session');
  });

  test('newSessionHeader: requires id, includes type/version/createdAt', () => {
    const h = newSessionHeader({ id: 'abc-123' });
    assert.strictEqual(h.type, 'session');
    assert.strictEqual(h.version, 1);
    assert.strictEqual(h.id, 'abc-123');
    assert.strictEqual(typeof h.createdAt, 'number');
  });

  test('newSessionHeader: refuses missing id', () => {
    assert.throws(() => newSessionHeader({}), /id required/);
    assert.throws(() => newSessionHeader({ id: '' }), /id required/);
  });

  test('validateHeader: accepts a valid header', () => {
    const h = newSessionHeader({ id: 'abc' });
    assert.doesNotThrow(() => validateHeader(h, 'abc'));
  });

  test('validateHeader: rejects wrong type', () => {
    const h = { ...newSessionHeader({ id: 'abc' }), type: 'wrong' };
    assert.throws(() => validateHeader(h), /header.type must be/);
  });

  test('validateHeader: rejects mismatched id when expectedId supplied', () => {
    const h = newSessionHeader({ id: 'abc' });
    assert.throws(() => validateHeader(h, 'different'), /id mismatch/);
  });

  test('validateHeader: rejects missing createdAt', () => {
    const h = { ...newSessionHeader({ id: 'abc' }), createdAt: 'nope' };
    assert.throws(() => validateHeader(h), /createdAt/);
  });

  test('validateEvent: accepts seq=1 event', () => {
    assert.doesNotThrow(() => validateEvent({ type: 'x', seq: 1, ts: 0, data: {} }, 1));
  });

  test('validateEvent: rejects seq mismatch', () => {
    assert.throws(() => validateEvent({ type: 'x', seq: 2, ts: 0, data: {} }, 1), /seq mismatch/);
  });

  test('validateEvent: rejects non-positive seq', () => {
    assert.throws(() => validateEvent({ type: 'x', seq: 0, ts: 0, data: {} }, 0), /positive integer/);
    assert.throws(() => validateEvent({ type: 'x', seq: -1, ts: 0, data: {} }, -1), /positive integer/);
  });

  console.log('\n── Session Log — Create / Append / Read ─────────────');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-slog-'));
  try {
    const id = newSessionId();
    const log = new SessionLog({ root, id, cwd: process.cwd() });

    await testAsync('create() writes header + fsync, file exists', async () => {
      await log.create();
      assert.ok(log.exists(), 'file should exist after create');
      const text = fs.readFileSync(log.filePath(), 'utf8');
      assert.ok(text.endsWith('\n'), 'header line must end with newline');
      const header = JSON.parse(text.split('\n')[0]);
      assert.strictEqual(header.type, 'session');
      assert.strictEqual(header.id, id);
    });

    await testAsync('create() refuses if file exists', async () => {
      await assert.rejects(() => log.create(), /already exists/);
    });

    await testAsync('append() assigns seq 1, 2, 3 contiguously', async () => {
      const s1 = await log.append({ type: 'forge.iteration', data: { i: 1, action: 'observe' } });
      const s2 = await log.append({ type: 'forge.iteration', data: { i: 1, action: 'plan' } });
      const s3 = await log.append({ type: 'forge.iteration', data: { i: 1, action: 'act' } });
      assert.strictEqual(s1, 1);
      assert.strictEqual(s2, 2);
      assert.strictEqual(s3, 3);
    });

    await testAsync('read() returns header + all 3 events in order', async () => {
      const view = await log.read();
      assert.strictEqual(view.count, 3);
      assert.deepStrictEqual(view.events.map((e) => e.seq), [1, 2, 3]);
      assert.deepStrictEqual(view.events.map((e) => e.data.action), ['observe', 'plan', 'act']);
      assert.strictEqual(view.header.id, id);
    });

    await testAsync('last() returns the most recent event', async () => {
      const ev = await log.last();
      assert.ok(ev);
      assert.strictEqual(ev.seq, 3);
      assert.strictEqual(ev.type, 'forge.iteration');
      assert.strictEqual(ev.data.action, 'act');
    });

    await testAsync('last() returns null on a header-only log', async () => {
      const empty = new SessionLog({ root, id: newSessionId() });
      await empty.create();
      const ev = await empty.last();
      assert.strictEqual(ev, null);
      empty._destroy();
    });

    await testAsync('read() rejects a session that does not exist', async () => {
      const ghost = new SessionLog({ root, id: 'does-not-exist' });
      await assert.rejects(() => ghost.read(), /not found/);
    });

    await testAsync('read() rejects a tampered header (wrong type)', async () => {
      const tampered = new SessionLog({ root, id: newSessionId() });
      await tampered.create();
      await tampered.append({ type: 'x', data: {} });
      // Tamper: rewrite the file with a wrong header type.
      fs.writeFileSync(tampered.filePath(), JSON.stringify({ type: 'wrong', version: 1, id: tampered.id, createdAt: 0 }) + '\n' + JSON.stringify({ type: 'x', seq: 1, ts: 0, data: {} }) + '\n');
      await assert.rejects(() => tampered.read(), /header.type/);
      tampered._destroy();
    });

    await testAsync('read() rejects seq discontinuity (gaps)', async () => {
      const gap = new SessionLog({ root, id: newSessionId() });
      await gap.create();
      await gap.append({ type: 'x', data: {} });
      // Append a SECOND event manually with seq=5 to introduce a gap.
      fs.appendFileSync(gap.filePath(), JSON.stringify({ type: 'x', seq: 5, ts: 0, data: {} }) + '\n');
      await assert.rejects(() => gap.read(), /seq mismatch/);
      gap._destroy();
    });

    console.log('\n── Session Log — Fork ──────────────────────────────');

    await testAsync('fork() creates a child with parentSession set + same events', async () => {
      const child = await log.fork({ newId: newSessionId() });
      assert.ok(child.exists());
      const childView = await child.read();
      assert.strictEqual(childView.count, 3, 'child has same event count');
      assert.strictEqual(childView.header.parentSession, id, 'child header points to parent');
      assert.deepStrictEqual(
        childView.events.map((e) => e.data.action),
        ['observe', 'plan', 'act'],
        'events copied verbatim'
      );
      // Parent untouched.
      const parentView = await log.read();
      assert.strictEqual(parentView.count, 3);
      child._destroy();
    });

    await testAsync('fork() refuses to fork to same id', async () => {
      await assert.rejects(() => log.fork({ newId: id }), /cannot fork a session to itself/);
    });

    await testAsync('fork() can be appended to independently', async () => {
      const child = await log.fork({ newId: newSessionId() });
      await child.append({ type: 'child.event', data: { from: 'child' } });
      // Child now has 4 events; parent still has 3.
      const cv = await child.read();
      const pv = await log.read();
      assert.strictEqual(cv.count, 4);
      assert.strictEqual(pv.count, 3);
      child._destroy();
    });

    console.log('\n── Session Log — Replay ────────────────────────────');

    await testAsync('replay() invokes onEvent for every event in seq order', async () => {
      const seen = [];
      const summary = await log.replay({
        onHeader: (h) => { seen.push(['header', h.id]); },
        onEvent: (ev, i) => { seen.push([ev.seq, ev.data.action]); },
      });
      assert.strictEqual(seen.length, 4); // 1 header + 3 events
      assert.deepStrictEqual(seen[0], ['header', id]);
      assert.deepStrictEqual(seen[1], [1, 'observe']);
      assert.deepStrictEqual(seen[2], [2, 'plan']);
      assert.deepStrictEqual(seen[3], [3, 'act']);
      assert.strictEqual(summary.replayed, 3);
    });

    await testAsync('replay() honors AbortSignal mid-iteration', async () => {
      const ac = new AbortController();
      const seen = [];
      const summary = await log.replay({
        signal: ac.signal,
        onEvent: (ev, i) => {
          seen.push(ev.seq);
          if (ev.seq === 1) ac.abort();
        },
      });
      assert.deepStrictEqual(seen, [1]);
      assert.strictEqual(summary.replayed, 1);
      // haltedAt is the line index we would have attempted NEXT (1-based
      // event index). After seq=1 was processed, we'd try line 2 next.
      assert.strictEqual(summary.haltedAt, 1);
      assert.strictEqual(summary.reason, 'aborted');
    });

    console.log('\n── Session Log — Listing & utilities ────────────────');

    await testAsync('listSessions() returns ids for all .jsonl files in root', async () => {
      const ids = listSessions(root);
      // Most test sessions are destroyed; the main `log` is the surviving
      // long-lived session. Just confirm the original is present.
      assert.ok(ids.length >= 1, `expected >=1 id, got ${ids.length}`);
      assert.ok(ids.includes(id), 'original session id should be in list');
    });

    await testAsync('newSessionId() returns unique UUIDs', () => {
      const a = newSessionId();
      const b = newSessionId();
      assert.notStrictEqual(a, b);
      assert.match(a, /^[0-9a-f-]{36}$/i);
    });

    await testAsync('SessionLogError carries a kind field', () => {
      const e = new SessionLogError('boom', 'corrupt');
      assert.strictEqual(e.kind, 'corrupt');
      assert.strictEqual(e.name, 'SessionLogError');
    });

    await testAsync('durability: appended bytes survive read-back exactly', async () => {
      const dur = new SessionLog({ root, id: newSessionId() });
      await dur.create();
      const payload = { big: 'x'.repeat(2048), nested: { a: [1, 2, 3], b: 'hi' } };
      await dur.append({ type: 'big.event', data: payload });
      const view = await dur.read();
      assert.deepStrictEqual(view.events[0].data, payload);
      dur._destroy();
    });

  } finally {
    // Cleanup: best-effort delete of all session files in the temp root.
    try {
      for (const id of listSessions(root)) {
        try { fs.unlinkSync(path.join(root, `${id}.jsonl`)); } catch {}
      }
      try { fs.rmdirSync(root); } catch {}
    } catch {}
  }

  console.log('\n─────────────────────────────────────────────────────────');
  console.log(`Total: ${totalAssertions}   Passed: ${totalAssertions - failedAssertions}   Failed: ${failedAssertions}`);
  if (failedAssertions > 0) {
    console.log('\nFailures:');
    for (const f of failures) {
      console.log(`  - ${f.name}\n    ${f.err.stack || f.err.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log('All tests pass.');
  }
}

main().catch((err) => {
  console.error('test runner crashed:', err);
  process.exit(2);
});
