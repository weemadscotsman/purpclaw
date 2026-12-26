'use strict';

/**
 * test-cryosleep-session-log-bridge.js
 * ═══════════════════════════════════
 * Roundtrip + edge-case tests for lib/cryosleep/session-log-bridge.js.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const assert = require('assert');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}

const bridge = require('../../lib/cryosleep/session-log-bridge');

async function run() {
  console.log('\n── cryosleep↔session-log bridge tests ──');

  // 1. roundtrip with synthetic files
  await t('roundtrip copies N synthetic .jsonl files byte-for-byte', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const r = await bridge.roundtrip({ tmpDir: tmp, fileCount: 3, fileSizeBytes: 256 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.capture.count, 3);
    assert.strictEqual(r.restore.count, 3);
    assert.strictEqual(r.compare.length, 3);
    for (const c of r.compare) {
      assert.strictEqual(c.exists, true, `restored file exists: ${c.id}`);
      assert.strictEqual(c.byteMatch, true, `byte match: ${c.id}`);
    }
  });

  // 2. capture writes index manifest
  await t('capture writes session-logs-index.json with schema + files', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const logRoot = path.join(tmp, 'logs');
    await fsp.mkdir(logRoot, { recursive: true });
    await fsp.writeFile(path.join(logRoot, 'aaa.jsonl'), '{"type":"session","version":1,"id":"aaa","createdAt":1}\n{"seq":1,"type":"e","data":{}}\n');
    await fsp.writeFile(path.join(logRoot, 'bbb.jsonl'), '{"type":"session","version":1,"id":"bbb","createdAt":2}\n');
    const bundleDir = path.join(tmp, 'bundle');
    const r = await bridge.captureForBundle({ logRoot, destDir: bundleDir });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.captured.count, 2);
    const idxPath = path.join(bundleDir, 'session-logs-index.json');
    assert.ok(fs.existsSync(idxPath), 'index written');
    const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    assert.strictEqual(idx.schema, 'purpclaw.cryosleep.session-logs-index/v1');
    assert.strictEqual(idx.count, 2);
    assert.strictEqual(idx.files.length, 2);
    const aaa = idx.files.find(f => f.id === 'aaa');
    assert.ok(aaa, 'aaa listed in index');
    assert.strictEqual(aaa.sha256.length, 64);
  });

  // 3. restore skips existing files unless overwrite
  await t('restore skips existing files by default', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const src = path.join(tmp, 'src');
    const dest = path.join(tmp, 'dest');
    await fsp.mkdir(path.join(src, 'session-logs'), { recursive: true });
    await fsp.writeFile(path.join(src, 'session-logs', 'x.jsonl'), '{"type":"session","id":"x"}\n');
    // pre-populate dest with different content
    await fsp.mkdir(dest, { recursive: true });
    await fsp.writeFile(path.join(dest, 'x.jsonl'), 'PRESERVE-ME\n');
    const r = await bridge.restoreFromBundle({ srcDir: src, logRoot: dest, overwrite: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.restored.count, 0);
    assert.strictEqual(r.restored.skipped.length, 1);
    const existing = fs.readFileSync(path.join(dest, 'x.jsonl'), 'utf8');
    assert.strictEqual(existing, 'PRESERVE-ME\n', 'existing file not touched');
  });

  // 4. restore with overwrite=true clobbers
  await t('restore with overwrite=true replaces existing', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const src = path.join(tmp, 'src');
    const dest = path.join(tmp, 'dest');
    await fsp.mkdir(path.join(src, 'session-logs'), { recursive: true });
    await fsp.writeFile(path.join(src, 'session-logs', 'y.jsonl'), '{"type":"session","id":"y","new":true}\n');
    await fsp.mkdir(dest, { recursive: true });
    await fsp.writeFile(path.join(dest, 'y.jsonl'), 'OLD\n');
    const r = await bridge.restoreFromBundle({ srcDir: src, logRoot: dest, overwrite: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.restored.count, 1);
    const after = fs.readFileSync(path.join(dest, 'y.jsonl'), 'utf8');
    assert.ok(after.includes('"new":true'), 'overwrite replaced the file');
  });

  // 5. empty source dir — graceful
  await t('empty source dir returns count=0 with no errors', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const dest = path.join(tmp, 'dest');
    await fsp.mkdir(dest, { recursive: true });
    const r = await bridge.restoreFromBundle({ srcDir: tmp, logRoot: dest });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.restored.count, 0);
  });

  // 6. capture on missing logRoot — graceful
  await t('capture on missing logRoot returns count=0', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const dest = path.join(tmp, 'bundle');
    const r = await bridge.captureForBundle({ logRoot: path.join(tmp, 'does-not-exist'), destDir: dest });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.captured.count, 0);
    assert.ok(fs.existsSync(path.join(dest, 'session-logs-index.json')));
  });

  // 7. maxBytes truncation — only the tail is kept
  await t('maxBytes truncation keeps tail and marks truncated', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const logRoot = path.join(tmp, 'logs');
    await fsp.mkdir(logRoot, { recursive: true });
    const big = Buffer.alloc(8192, 'A');
    await fsp.writeFile(path.join(logRoot, 'big.jsonl'), big);
    const r = await bridge.captureForBundle({ logRoot, destDir: path.join(tmp, 'bundle'), maxBytes: 1024 });
    assert.strictEqual(r.ok, true);
    const f = r.captured.files[0];
    assert.strictEqual(f.truncated, true);
    assert.ok(f.size <= 1024);
    assert.ok(f.originalSize === 8192);
  });

  // 8. roundtrip preserves session-log header + events
  await t('roundtrip preserves session-log header + event ordering', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const logRoot = path.join(tmp, 'logs');
    await fsp.mkdir(logRoot, { recursive: true });
    const id = 'order-test';
    const lines = [
      JSON.stringify({ type: 'session', version: 1, id, createdAt: 12345 }),
      JSON.stringify({ seq: 1, type: 'first', data: { a: 1 } }),
      JSON.stringify({ seq: 2, type: 'second', data: { b: 2 } }),
      JSON.stringify({ seq: 3, type: 'third', data: { c: 3 } }),
    ].join('\n') + '\n';
    await fsp.writeFile(path.join(logRoot, `${id}.jsonl`), lines);
    const bundleDir = path.join(tmp, 'bundle');
    const cap = await bridge.captureForBundle({ logRoot, destDir: bundleDir });
    assert.strictEqual(cap.ok, true);
    const res = await bridge.restoreFromBundle({ srcDir: bundleDir, logRoot: path.join(tmp, 'restored') });
    assert.strictEqual(res.ok, true);
    const restored = fs.readFileSync(path.join(tmp, 'restored', `${id}.jsonl`), 'utf8');
    assert.strictEqual(restored, lines, 'roundtrip preserves content exactly');
    // Verify ordering by parsing
    const events = restored.trim().split('\n').map(JSON.parse);
    assert.strictEqual(events[0].type, 'session');
    assert.strictEqual(events[1].type, 'first');
    assert.strictEqual(events[2].type, 'second');
    assert.strictEqual(events[3].type, 'third');
  });

  // 9. resolveLogRoot falls back to first candidate when none exist
  await t('resolveLogRoot returns the first candidate when none exist', () => {
    const r = bridge.resolveLogRoot({ logRoot: undefined });
    assert.ok(typeof r === 'string' && r.length > 0);
  });

  // 10. roundtrip with zero files is a no-op
  await t('roundtrip with fileCount=0 returns ok=true count=0', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const r = await bridge.roundtrip({ tmpDir: tmp, fileCount: 0 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.capture.count, 0);
    assert.strictEqual(r.restore.count, 0);
  });

  // 11. capture refuses if destDir missing
  await t('captureForBundle refuses if destDir missing', async () => {
    const r = await bridge.captureForBundle({ logRoot: __dirname });
    assert.strictEqual(r.ok, false);
    assert.ok(r.error && r.error.includes('destDir'));
  });

  // 12. roundtrip with one big file exceeding the cap is truncated
  await t('roundtrip with one big file applies maxBytes truncation', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'purpclaw-bridge-'));
    const logRoot = path.join(tmp, 'logs');
    await fsp.mkdir(logRoot, { recursive: true });
    const id = 'bigone';
    const content = Buffer.alloc(4096, 'X');
    await fsp.writeFile(path.join(logRoot, `${id}.jsonl`), content);
    const bundleDir = path.join(tmp, 'bundle');
    const destRoot = path.join(tmp, 'restored');
    const cap = await bridge.captureForBundle({ logRoot, destDir: bundleDir, maxBytes: 1024 });
    assert.strictEqual(cap.ok, true);
    const res = await bridge.restoreFromBundle({ srcDir: bundleDir, logRoot: destRoot });
    assert.strictEqual(res.ok, true);
    // Truncated file should still be restored
    assert.strictEqual(res.restored.count, 1);
    const restoredSize = fs.statSync(path.join(destRoot, `${id}.jsonl`)).size;
    assert.ok(restoredSize <= 1024);
  });

  console.log(`\n${pass} pass, ${fail} fail`);
}

run()
  .then(() => process.exit(fail === 0 ? 0 : 1))
  .catch(e => { console.error('run failed:', e); process.exit(2); });
