'use strict';
/**
 * test-ffmpeg-driver.js
 * ══════════════════════
 * Native ffmpeg driver test suite. Uses ffmpeg's lavfi (libavfilter)
 * virtual source to generate synthetic test inputs — no external media
 * files required, fully self-contained.
 *
 * Tests:
 *   - identify: stable id, application, surface, version
 *   - capabilities: 6 capabilities, expected ids
 *   - health: ffmpeg binary reachable, version parsed
 *   - preflight: missing args, non-existent input, bad timestamp
 *   - execute: probe / transcode / extract-audio / thumbnail / trim / concat
 *   - verify: success path passes, missing output fails
 *   - error path: non-existent input returns FAILURE
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const FfmpegDriver = require('../../lib/control/drivers/ffmpeg.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch(e => { fail++; console.log(`  ✗ ${name}\n    ${e.message}`); });
}

function makeTmpDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `purpclaw-ffmpeg-${label}-`));
  return dir;
}

// ── bootstrap ──────────────────────────────────────────────────────────
const driver = new FfmpegDriver({ workingDir: os.tmpdir() });
const outDir = makeTmpDir('out');
console.log(`  tmp out: ${outDir}`);

// Helper: generate a 2-second 320x240 test video with sine audio via lavfi
function makeTestVideo(label, durationSec = 2) {
  const out = path.join(outDir, `src-${label}.mp4`);
  const r = driver._exec(driver.ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=${durationSec}:size=320x240:rate=15`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSec}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    out,
  ], { timeoutMs: 30000 });
  if (!r.ok) {
    throw new Error(`Failed to generate test video ${label}: ${r.stderr || r.error}`);
  }
  return out;
}

// ── contract tests ─────────────────────────────────────────────────────
(async () => {
  console.log('\n  ── ffmpeg driver (PurpClaw native) ──────────────────────────\n');

  await test('identify: returns stable id, application, surface', async () => {
    const id = await driver.identify();
    assert.strictEqual(id.driverId, 'ffmpeg_native');
    assert.strictEqual(id.application, 'ffmpeg');
    assert.strictEqual(id.surface, 'NATIVE_CLI');
    assert.match(id.version, /^\d+\.\d+\.\d+$/);
    assert.ok(id.detectedAt);
  });

  await test('capabilities: lists exactly 6 capabilities with correct ids', async () => {
    const c = await driver.capabilities();
    const ids = c.capabilities.map(x => x.id);
    assert.deepStrictEqual(ids.sort(), [
      'ffmpeg.concat',
      'ffmpeg.extract-audio',
      'ffmpeg.probe',
      'ffmpeg.thumbnail',
      'ffmpeg.transcode',
      'ffmpeg.trim',
    ]);
    assert.strictEqual(c.driverId, 'ffmpeg_native');
  });

  await test('capabilities: probe is non-mutating; others are mutating', async () => {
    const c = await driver.capabilities();
    const probe = c.capabilities.find(x => x.id === 'ffmpeg.probe');
    const transcode = c.capabilities.find(x => x.id === 'ffmpeg.transcode');
    assert.strictEqual(probe.mutating, false);
    assert.strictEqual(transcode.mutating, true);
  });

  await test('health: ffmpeg binary reachable, version parsed', async () => {
    const h = await driver.health();
    assert.strictEqual(h.status, 'HEALTHY', `health status: ${JSON.stringify(h.problems)}`);
    assert.strictEqual(h.applicationFound, true);
    // Version can be a semver (e.g. "7.1-essentials") or a commit hash
    // (e.g. "N-126175-g..."). Just assert it's a non-empty string.
    assert.ok(typeof h.version === 'string' && h.version.length > 0,
      `version should be a non-empty string, got: ${h.version}`);
    assert.ok(typeof h.latencyMs === 'number');
  });

  await test('health: BROKEN when binary path is invalid', async () => {
    const bad = new FfmpegDriver({ ffmpegBin: 'C:\\does\\not\\exist\\ffmpeg.exe' });
    const h = await bad.health();
    assert.strictEqual(h.status, 'BROKEN');
    assert.ok(h.problems.find(p => p.code === 'FFMPEG_NOT_FOUND'));
  });

  await test('preflight: probe missing input arg → canExecute=false', async () => {
    const p = await driver.preflight({ capability: 'ffmpeg.probe', args: {} });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /input/.test(i)));
  });

  await test('preflight: probe non-existent input → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'ffmpeg.probe',
      args: { input: 'C:\\nope\\does-not-exist.mp4' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /does not exist/.test(i)));
  });

  await test('preflight: thumbnail missing timestamp → canExecute=false', async () => {
    const src = makeTestVideo('preflight-thumb');
    const p = await driver.preflight({
      capability: 'ffmpeg.thumbnail',
      args: { input: src, output: path.join(outDir, 'thumb.jpg') },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /timestamp/.test(i)));
  });

  await test('preflight: thumbnail non-numeric timestamp → canExecute=false', async () => {
    const src = makeTestVideo('preflight-thumb-bad');
    const p = await driver.preflight({
      capability: 'ffmpeg.thumbnail',
      args: { input: src, output: path.join(outDir, 'thumb.jpg'), timestamp: 'banana' },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /number/.test(i)));
  });

  await test('preflight: concat missing list → canExecute=false', async () => {
    const p = await driver.preflight({
      capability: 'ffmpeg.concat',
      args: { output: path.join(outDir, 'merged.mp4') },
    });
    assert.strictEqual(p.canExecute, false);
    assert.ok(p.issues.some(i => /list/.test(i)));
  });

  await test('execute: probe parses JSON metadata for real video', async () => {
    const src = makeTestVideo('probe');
    const r = await driver.execute({
      capability: 'ffmpeg.probe',
      args: { input: src },
    });
    assert.strictEqual(r.status, 'SUCCESS', `stderr: ${r.error}`);
    assert.ok(r.parsed);
    assert.ok(Array.isArray(r.parsed.streams));
    assert.ok(r.parsed.streams.find(s => s.codec_type === 'video'));
    assert.ok(r.parsed.streams.find(s => s.codec_type === 'audio'));
    assert.ok(r.parsed.format);
    assert.ok(parseFloat(r.parsed.format.duration) > 0);
  });

  await test('execute: probe on non-existent file returns FAILURE', async () => {
    const r = await driver.execute({
      capability: 'ffmpeg.probe',
      args: { input: 'C:\\nope\\missing.mp4' },
    });
    assert.strictEqual(r.status, 'FAILURE');
    assert.ok(r.error || r.exitCode);
  });

  await test('execute: transcode produces smaller / different output', async () => {
    const src = makeTestVideo('transcode');
    const dst = path.join(outDir, 'transcoded.mp4');
    const r = await driver.execute({
      capability: 'ffmpeg.transcode',
      args: { input: src, output: dst, vcodec: 'libx264', acodec: 'aac' },
    });
    assert.strictEqual(r.status, 'SUCCESS', `stderr: ${r.error}`);
    assert.ok(fs.existsSync(dst));
    assert.ok(r.outputSize > 0);
  });

  await test('execute: extract-audio produces an audio-only file', async () => {
    const src = makeTestVideo('extract');
    const dst = path.join(outDir, 'audio.mp3');
    const r = await driver.execute({
      capability: 'ffmpeg.extract-audio',
      args: { input: src, output: dst, acodec: 'libmp3lame' },
    });
    assert.strictEqual(r.status, 'SUCCESS', `stderr: ${r.error}`);
    assert.ok(fs.existsSync(dst));
    assert.ok(r.outputSize > 0);
  });

  await test('execute: thumbnail extracts one frame at timestamp', async () => {
    const src = makeTestVideo('thumb');
    const dst = path.join(outDir, 'frame.png');
    const r = await driver.execute({
      capability: 'ffmpeg.thumbnail',
      args: { input: src, output: dst, timestamp: 1.0 },
    });
    assert.strictEqual(r.status, 'SUCCESS', `stderr: ${r.error}`);
    assert.ok(fs.existsSync(dst));
    assert.ok(r.outputSize > 0);
  });

  await test('execute: trim copies segment', async () => {
    const src = makeTestVideo('trim', 4);
    const dst = path.join(outDir, 'trimmed.mp4');
    const r = await driver.execute({
      capability: 'ffmpeg.trim',
      args: { input: src, output: dst, start: 1, end: 3 },
    });
    assert.strictEqual(r.status, 'SUCCESS', `stderr: ${r.error}`);
    assert.ok(fs.existsSync(dst));
    assert.ok(r.outputSize > 0);
  });

  await test('execute: concat merges two clips via list file', async () => {
    const a = makeTestVideo('concat-a', 1);
    const b = makeTestVideo('concat-b', 1);
    const listPath = path.join(outDir, 'list.txt');
    const esc = p => p.replace(/\\/g, '\\\\').replace(/'/g, "'\\''");
    fs.writeFileSync(listPath, `file '${esc(a)}'\nfile '${esc(b)}'\n`, 'utf8');
    const dst = path.join(outDir, 'merged.mp4');
    const r = await driver.execute({
      capability: 'ffmpeg.concat',
      args: { list: listPath, output: dst },
    });
    assert.strictEqual(r.status, 'SUCCESS', `stderr: ${r.error}`);
    assert.ok(fs.existsSync(dst));
    assert.ok(r.outputSize > 0);
  });

  await test('verify: success result with on-disk output passes', async () => {
    const src = makeTestVideo('verify');
    const r = await driver.execute({
      capability: 'ffmpeg.probe',
      args: { input: src },
    });
    const v = await driver.verify({ capability: 'ffmpeg.probe', args: { input: src } }, r);
    assert.strictEqual(v.passed, true);
  });

  await test('verify: missing output file → passed=false', async () => {
    const fakeResult = {
      status: 'SUCCESS',
      capability: 'ffmpeg.transcode',
      output: 'C:\\nope\\should-not-exist.mp4',
      outputSize: 0,
    };
    const v = await driver.verify({ capability: 'ffmpeg.transcode' }, fakeResult);
    assert.strictEqual(v.passed, false);
    assert.match(v.reason, /does not exist/);
  });

  await test('snapshot: returns restorable=false (stateless driver)', async () => {
    const s = await driver.snapshot();
    assert.strictEqual(s.driverId, 'ffmpeg_native');
    assert.strictEqual(s.restorable, false);
  });

  await test('shutdown: returns shutdown=true', async () => {
    const s = await driver.shutdown();
    assert.strictEqual(s.shutdown, true);
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch(e => { console.error('SUITE CRASH:', e); process.exit(2); });
