'use strict';

/**
 * test-code-runtime.js
 * ════════════════════════════════════════════════════════════════
 * Tests for the PurpClaw Code Runtime (Service Definition + VM backend +
 * tool bindings). Stolen from DeepSeek Harness's `code-runtime` package
 * (MIT, 2026-06).
 *
 * Run: `node test-code-runtime.js` — exits 0 on all pass, 1 on any fail.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const {
  CodeRuntime,
  CodeRuntimeContractError,
  PORTABLE_IDENTIFIER,
  PORTABLE_RESERVED_WORDS,
  RESERVED_BINDING_GLOBALS,
  RESERVED_ERROR_MEMBERS,
  validateNamespace,
  validateRequest,
  snapshotJsonValue,
  jsonValueBytesUpTo,
  FAILURE_KINDS,
} = require('../../lib/forge/code-runtime');

const {
  VMCodeRuntime,
  CollectingLogBuffer,
  makeConsoleShim,
  makeBindingErrorClass,
  makeBindingErrorClasses,
  makeNamespaces,
} = require('../../lib/forge/code-runtime-vm');

const {
  ToolCallError,
  buildToolsNamespace,
  escapeRegExp,
} = require('../../lib/forge/code-runtime-bindings');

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
  console.log('── Code Runtime — Validation ────────────────────────────');

  test('PORTABLE_IDENTIFIER accepts [A-Za-z_][A-Za-z0-9_]*', () => {
    assert.ok(PORTABLE_IDENTIFIER.test('tools'));
    assert.ok(PORTABLE_IDENTIFIER.test('read_file'));
    assert.ok(PORTABLE_IDENTIFIER.test('_x'));
    assert.ok(PORTABLE_IDENTIFIER.test('A1'));
  });

  test('PORTABLE_IDENTIFIER rejects $-prefixed names (Python portability)', () => {
    assert.ok(!PORTABLE_IDENTIFIER.test('$tools'));
    assert.ok(!PORTABLE_IDENTIFIER.test('foo$'));
  });

  test('PORTABLE_IDENTIFIER rejects empty + numeric-leading', () => {
    assert.ok(!PORTABLE_IDENTIFIER.test(''));
    assert.ok(!PORTABLE_IDENTIFIER.test('1abc'));
    assert.ok(!PORTABLE_IDENTIFIER.test('foo-bar'));
  });

  test('Reserved words: lambda / class / def / import refused', () => {
    assert.ok(PORTABLE_RESERVED_WORDS.has('class'));
    assert.ok(PORTABLE_RESERVED_WORDS.has('lambda'));
    assert.ok(PORTABLE_RESERVED_WORDS.has('def'));
    assert.ok(PORTABLE_RESERVED_WORDS.has('await'));
    assert.ok(PORTABLE_RESERVED_WORDS.has('finally'));
  });

  test('Reserved binding globals: console / __name__ refused', () => {
    assert.ok(RESERVED_BINDING_GLOBALS.has('console'));
    assert.ok(RESERVED_BINDING_GLOBALS.has('__name__'));
    assert.ok(RESERVED_BINDING_GLOBALS.has('__debug__'));
  });

  test('Reserved error members: name / message / stack / dunder refused', () => {
    assert.ok(RESERVED_ERROR_MEMBERS.has('name'));
    assert.ok(RESERVED_ERROR_MEMBERS.has('message'));
    assert.ok(RESERVED_ERROR_MEMBERS.has('stack'));
    assert.ok(RESERVED_ERROR_MEMBERS.has('args'));
  });

  test('validateNamespace refuses $-prefixed global', () => {
    assert.throws(
      () => validateNamespace({ global: '$tools', functions: {} }, 0),
      /must match/
    );
  });

  test('validateNamespace refuses reserved word as global', () => {
    assert.throws(
      () => validateNamespace({ global: 'class', functions: {} }, 0),
      /reserved word/
    );
  });

  test('validateNamespace refuses reserved binding slot', () => {
    assert.throws(
      () => validateNamespace({ global: 'console', functions: {} }, 0),
      /reserved binding slot/
    );
  });

  test('validateNamespace refuses reserved error member', () => {
    assert.throws(
      () => validateNamespace({
        global: 'tools',
        functions: {},
        errorClass: { name: 'T', memberNameProperty: 'name' },
      }, 0),
      /reserved/
    );
  });

  test('validateNamespace refuses dunder memberNameProperty', () => {
    assert.throws(
      () => validateNamespace({
        global: 'tools',
        functions: {},
        errorClass: { name: 'T', memberNameProperty: '__x__' },
      }, 0),
      /dunder-form/
    );
  });

  test('validateRequest refuses duplicate namespace globals', () => {
    assert.throws(
      () => validateRequest({
        program: 'return 1;',
        bindings: [
          { global: 'tools', functions: { foo: () => {} } },
          { global: 'tools', functions: { bar: () => {} } },
        ],
      }),
      /duplicate namespace/
    );
  });

  test('validateRequest refuses non-array bindings', () => {
    assert.throws(
      () => validateRequest({ program: 'return 1;', bindings: 'oops' }),
      /bindings must be an array/
    );
  });

  test('snapshotJsonValue: lossless happy path', () => {
    assert.deepStrictEqual(snapshotJsonValue(null), null);
    assert.deepStrictEqual(snapshotJsonValue(true), true);
    assert.deepStrictEqual(snapshotJsonValue(42), 42);
    assert.deepStrictEqual(snapshotJsonValue('hi'), 'hi');
    assert.deepStrictEqual(snapshotJsonValue([1, 'a', { b: 2 }]), [1, 'a', { b: 2 }]);
  });

  test('snapshotJsonValue: rejects NaN / Infinity / undefined / fn / bigint', () => {
    assert.strictEqual(snapshotJsonValue(NaN), undefined);
    assert.strictEqual(snapshotJsonValue(Infinity), undefined);
    assert.strictEqual(snapshotJsonValue(undefined), undefined);
    assert.strictEqual(snapshotJsonValue(() => {}), undefined);
    assert.strictEqual(snapshotJsonValue(1n), undefined);
  });

  test('snapshotJsonValue: detects cycles', () => {
    const a = {}; a.self = a;
    assert.strictEqual(snapshotJsonValue(a), undefined);
  });

  console.log('\n── Code Runtime — VM backend ──────────────────────────');

  const runtime = new VMCodeRuntime({ maxOutputBytes: 16_384, defaultTimeoutMs: 2000 });

  await testAsync('run() resolves with value on a trivial program', async () => {
    const r = await runtime.run({
      program: 'return 1 + 2;',
      bindings: [],
    });
    assert.ok(!r.error, `unexpected error: ${r.error && r.error.message}`);
    assert.strictEqual(r.value, 3);
  });

  await testAsync('run() captures console.log into logs array', async () => {
    const r = await runtime.run({
      program: "console.log('hello'); console.info('world'); return 'done';",
      bindings: [],
    });
    assert.ok(!r.error);
    assert.deepStrictEqual(r.logs, ['[log] hello', '[info] world']);
    assert.strictEqual(r.value, 'done');
  });

  await testAsync('run() returns exception on a thrown error', async () => {
    const r = await runtime.run({
      program: "throw new Error('boom');",
      bindings: [],
    });
    assert.ok(r.error);
    assert.strictEqual(r.error.kind, 'exception');
    assert.match(r.error.message, /boom/);
  });

  await testAsync('run() reports parse errors as exception', async () => {
    const r = await runtime.run({
      program: 'this is ( not valid javascript;',
      bindings: [],
    });
    assert.ok(r.error);
    assert.strictEqual(r.error.kind, 'exception');
    assert.match(r.error.message, /parse\/compile/);
  });

  await testAsync('run() enforces hard timeout', async () => {
    // Use a non-resolving await so the event loop keeps running and the
    // setTimeout-based watchdog can actually fire.
    const r = await runtime.run({
      program: 'await new Promise(() => {});',
      bindings: [],
    });
    assert.ok(r.error);
    assert.strictEqual(r.error.kind, 'timeout');
  });

  await testAsync('run() honors AbortSignal as abort failure', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const r = await runtime.run({
      program: 'while (!false) { await new Promise(r => setTimeout(r, 5)); }',
      bindings: [],
      signal: ac.signal,
    });
    assert.ok(r.error);
    assert.strictEqual(r.error.kind, 'abort');
  });

  await testAsync('run() refuses non-lossless-JSON completion', async () => {
    const r = await runtime.run({
      program: 'return undefined;',
      bindings: [],
    });
    assert.ok(r.error);
    assert.strictEqual(r.error.kind, 'invalid-output');
  });

  await testAsync('run() bridges a binding into the program', async () => {
    let received = null;
    const r = await runtime.run({
      program: 'const out = await tools.echo({ msg: "hi" }); return out;',
      bindings: [{
        global: 'tools',
        functions: { echo: async (args) => { received = args; return { echoed: args.msg, len: args.msg.length }; } },
      }],
    });
    assert.ok(!r.error, `unexpected error: ${r.error && r.error.message}`);
    assert.deepStrictEqual(received, { msg: 'hi' });
    assert.deepStrictEqual(r.value, { echoed: 'hi', len: 2 });
  });

  await testAsync('run() binding rejects on non-lossless args', async () => {
    const r = await runtime.run({
      program: 'try { await tools.bad({ fn: () => 1 }); return "nope"; } catch (e) { return e.name + ":" + e.member; }',
      bindings: [{
        global: 'tools',
        errorClass: { name: 'ToolCallError', memberNameProperty: 'member' },
        functions: { bad: async () => ({}) },
      }],
    });
    assert.ok(!r.error, `unexpected error: ${r.error && r.error.message}`);
    assert.strictEqual(r.value, 'ToolCallError:bad');
  });

  await testAsync('run() surfaces a host-thrown error via the binding-error class', async () => {
    const r = await runtime.run({
      program: 'try { await tools.fail({}); return "nope"; } catch (e) { return e.name + ":" + e.member + ":" + e.message; }',
      bindings: [{
        global: 'tools',
        errorClass: { name: 'ToolCallError', memberNameProperty: 'member' },
        functions: { fail: async () => { throw new Error('disk full'); } },
      }],
    });
    assert.ok(!r.error);
    assert.strictEqual(r.value, 'ToolCallError:fail:disk full');
  });

  await testAsync('makeBindingErrorClass: instanceof works for typed rejections', async () => {
    const EC = makeBindingErrorClass({ name: 'ToolCallError', memberNameProperty: 'member' });
    const e = new EC('read_file', 'file not found');
    assert.ok(e instanceof Error);
    assert.ok(e instanceof EC);
    assert.strictEqual(e.name, 'ToolCallError');
    assert.strictEqual(e.member, 'read_file');
    assert.strictEqual(e.message, 'file not found');
  });

  await testAsync('makeNamespaces: null-prototype object blocks constructor / __proto__ pollution', async () => {
    // The namespace is built with Object.create(null). Verifying:
    //   (a) Object.getPrototypeOf(tools) === null  → null-proto, no leak
    //   (b) "constructor" is an own property       → the binding wins
    //   (c) "__proto__" is NOT in the namespace     → can't be polluted
    // The test uses getOwnPropertyNames (returns a string array) so nothing
    // crosses the lossless-JSON boundary.
    const r = await runtime.run({
      program: 'return { protoIsNull: Object.getPrototypeOf(tools) === null, ownNames: Object.getOwnPropertyNames(tools), ctorIn: "constructor" in tools, protoNotIn: !("__proto__" in tools) };',
      bindings: [{
        global: 'tools',
        functions: { constructor: async () => 'OWN_CTOR' },
      }],
    });
    assert.ok(!r.error, r.error && r.error.message);
    assert.strictEqual(r.value.protoIsNull, true, 'namespace must be null-prototype');
    assert.deepStrictEqual(r.value.ownNames, ['constructor'], 'own names should match binding keys');
    assert.strictEqual(r.value.ctorIn, true, 'constructor should be present');
    assert.strictEqual(r.value.protoNotIn, true, '__proto__ must not leak as inherited slot');
  });

  await testAsync('CollectingLogBuffer enforces the byte cap', () => {
    const lb = new CollectingLogBuffer(16);
    lb.push('hello');           // 5 bytes + sep(1) = 6 → total 8
    lb.push('world!');          // 6 bytes + sep(1) = 7 → total 15
    // remaining = 16 - 15 = 1. Push 'overflow-text': only 1 byte fits.
    lb.push('overflow-text');
    assert.deepStrictEqual(lb._logEntries, ['hello', 'world!', 'o']);
    assert.ok(lb.truncated);
  });

  await testAsync('FAILURE_KINDS covers exception/timeout/abort/invalid-output/output-limit/validation', () => {
    assert.deepStrictEqual(new Set(FAILURE_KINDS), new Set([
      'exception', 'timeout', 'abort', 'invalid-output', 'output-limit', 'validation',
    ]));
  });

  console.log('\n── Code Runtime — PurpClaw tool bindings ──────────────');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-code-rt-'));
  try {
    // Seed a couple of files.
    fs.writeFileSync(path.join(tmpRoot, 'a.txt'), 'apple\nbanana\ncherry\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'b.txt'), 'APPLE pie\n', 'utf8');
    fs.mkdirSync(path.join(tmpRoot, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'sub', 'c.txt'), 'sub content\n', 'utf8');

    const toolsNs = buildToolsNamespace({ cwd: tmpRoot });
    assert.strictEqual(toolsNs.global, 'tools');

    await testAsync('tool: read_file reads content and reports line count', async () => {
      const r = await runtime.run({
        program: 'return await tools.read_file({ path: "a.txt" });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error, r.error && r.error.message);
      assert.strictEqual(r.value.content, 'apple\nbanana\ncherry\n');
      assert.strictEqual(r.value.lines, 4);
      assert.strictEqual(r.value.bytes, Buffer.byteLength('apple\nbanana\ncherry\n', 'utf8'));
    });

    await testAsync('tool: write_file creates a new file', async () => {
      const r = await runtime.run({
        program: 'return await tools.write_file({ path: "new.txt", content: "hello" });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.strictEqual(r.value.ok, true);
      assert.strictEqual(r.value.bytes_written, 5);
      assert.strictEqual(fs.readFileSync(path.join(tmpRoot, 'new.txt'), 'utf8'), 'hello');
    });

    await testAsync('tool: edit_file does a single replace by default', async () => {
      const r = await runtime.run({
        program: 'return await tools.edit_file({ path: "a.txt", find: "banana", replace: "BLUEBERRY" });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.strictEqual(r.value.matches, 1);
      const after = fs.readFileSync(path.join(tmpRoot, 'a.txt'), 'utf8');
      assert.match(after, /BLUEBERRY/);
      assert.ok(!after.includes('banana'));
    });

    await testAsync('tool: edit_file replaceAll replaces every occurrence', async () => {
      // Reset a.txt
      fs.writeFileSync(path.join(tmpRoot, 'a.txt'), 'apple apple apple\n', 'utf8');
      const r = await runtime.run({
        program: 'return await tools.edit_file({ path: "a.txt", find: "apple", replace: "X", replaceAll: true });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.strictEqual(r.value.matches, 3);
      assert.strictEqual(fs.readFileSync(path.join(tmpRoot, 'a.txt'), 'utf8'), 'X X X\n');
    });

    await testAsync('tool: glob finds files matching a pattern', async () => {
      const r = await runtime.run({
        program: 'return await tools.glob({ pattern: "*.txt" });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.ok(Array.isArray(r.value.files));
      assert.ok(r.value.files.includes('a.txt'));
      assert.ok(r.value.files.includes('b.txt'));
    });

    await testAsync('tool: glob ** matches nested files', async () => {
      const r = await runtime.run({
        program: 'return await tools.glob({ pattern: "sub/**/*.txt" });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.ok(r.value.files.some((f) => f.endsWith(path.join('sub', 'c.txt'))));
    });

    await testAsync('tool: grep returns matches with file/line/text', async () => {
      // Make the test self-contained — re-seed files so previous edits don't
      // affect this assertion.
      fs.writeFileSync(path.join(tmpRoot, 'a.txt'), 'apple\nbanana\ncherry\n', 'utf8');
      fs.writeFileSync(path.join(tmpRoot, 'b.txt'), 'APPLE pie\n', 'utf8');
      const r = await runtime.run({
        program: 'return await tools.grep({ pattern: "apple", ignoreCase: true });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.ok(Array.isArray(r.value.matches));
      assert.ok(r.value.matches.length >= 2);
      for (const m of r.value.matches) {
        assert.ok(typeof m.file === 'string');
        assert.ok(typeof m.line === 'number');
        assert.ok(typeof m.text === 'string');
      }
    });

    await testAsync('tool: run_command captures stdout, exit code, elapsedMs', async () => {
      const r = await runtime.run({
        program: 'return await tools.run_command({ command: "node -e \\"console.log(42)\\"", timeoutMs: 5000 });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error, r.error && r.error.message);
      assert.strictEqual(r.value.ok, true);
      assert.strictEqual(r.value.exitCode, 0);
      assert.match(r.value.stdout, /42/);
      assert.ok(r.value.elapsedMs >= 0);
    });

    await testAsync('tool: run_command captures stderr on non-zero exit', async () => {
      const r = await runtime.run({
        program: 'return await tools.run_command({ command: "node -e \\"process.exit(2)\\"", timeoutMs: 5000 });',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.strictEqual(r.value.ok, false);
      assert.strictEqual(r.value.exitCode, 2);
    });

    await testAsync('tool: read_file throws ToolCallError on missing file', async () => {
      const r = await runtime.run({
        program: 'try { await tools.read_file({ path: "nope.txt" }); return "shouldnt"; } catch (e) { return e.name + ":" + e.member; }',
        bindings: [toolsNs],
      });
      assert.ok(!r.error);
      assert.strictEqual(r.value, 'ToolCallError:read_file');
    });

    await testAsync('program composes multiple tools in one shot (PTC demo)', async () => {
      // The "why this exists" demo: one program = one LLM round-trip = many tools.
      const r = await runtime.run({
        program: `
          const before = await tools.read_file({ path: "a.txt" });
          await tools.write_file({ path: "a.txt", content: before.content + "\\nAPPENDED" });
          const after = await tools.read_file({ path: "a.txt" });
          return { lines_before: before.lines, lines_after: after.lines, appended: true };
        `,
        bindings: [toolsNs],
      });
      assert.ok(!r.error, r.error && r.error.message);
      assert.ok(r.value.appended);
      assert.strictEqual(r.value.lines_after, r.value.lines_before + 1);
    });

  } finally {
    // Best-effort cleanup of the temp dir.
    try {
      const entries = fs.readdirSync(tmpRoot);
      for (const e of entries) {
        try { fs.unlinkSync(path.join(tmpRoot, e)); } catch {}
      }
      try { fs.rmdirSync(path.join(tmpRoot, 'sub')); } catch {}
      try { fs.rmdirSync(tmpRoot); } catch {}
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
