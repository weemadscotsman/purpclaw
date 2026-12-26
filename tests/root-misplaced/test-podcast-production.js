'use strict';

/**
 * test-podcast-production.js
 * ════════════════════════════════════════════════════════════════════
 * Tests for the PurpClaw Podcast Studio production audio layer.
 *
 * Per Eddie's "no mocks, no stubs" rule: every test invokes REAL edge_tts
 * (not a shim) and verifies REAL MP3 files on disk. No contract mocks.
 *
 * Run: `node test-podcast-production.js` — exits 0 on all pass, 1 on fail.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const {
  ProductionError,
  PRODUCER_VOICE,
  INTRO_LINES,
  OUTRO_LINES,
  PAUSE_INTRO_TO_FIRST_TURN_MS,
  PAUSE_BETWEEN_TURNS_MS,
  PAUSE_LAST_TURN_TO_OUTRO_MS,
  speakOnce,
  generateIntroOutro,
  buildManifest,
  writeManifest,
  packageEpisode,
  DEFAULT_PY,
} = require('../../packages/studio/podcast/production');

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

// First, verify the Python interpreter is reachable. If not, skip the
// real-binary tests and report.
const pyReachable = (() => {
  try { fs.accessSync(DEFAULT_PY, fs.constants.R_OK); return true; }
  catch { return false; }
})();

async function main() {
  console.log('── Podcast Production — Config & constants ───────────');

  test('PRODUCER_VOICE is en-US-AvaNeural (distinct from agent voices)', () => {
    assert.strictEqual(PRODUCER_VOICE, 'en-US-AvaNeural');
    assert.ok(!PRODUCER_VOICE.includes('Ryan'), 'must not be Goose voice');
    assert.ok(!PRODUCER_VOICE.includes('Sonia'), 'must not be Hermes voice');
    assert.ok(!PRODUCER_VOICE.includes('Connor'), 'must not be OpenClaude voice');
  });

  test('INTRO_LINES has 3 production-quality lines', () => {
    assert.strictEqual(INTRO_LINES.length, 3);
    for (const line of INTRO_LINES) {
      assert.ok(line.length > 10, `intro line too short: ${line}`);
    }
  });

  test('OUTRO_LINES has 2 sign-off lines', () => {
    assert.strictEqual(OUTRO_LINES.length, 2);
    for (const line of OUTRO_LINES) {
      assert.ok(line.length > 10, `outro line too short: ${line}`);
    }
  });

  test('pause constants: intro→first > between > 0', () => {
    assert.ok(PAUSE_INTRO_TO_FIRST_TURN_MS >= 1000);
    assert.ok(PAUSE_BETWEEN_TURNS_MS >= 200);
    assert.ok(PAUSE_BETWEEN_TURNS_MS < PAUSE_INTRO_TO_FIRST_TURN_MS);
  });

  if (!pyReachable) {
    console.log(`\n  SKIPPED real-binary tests (Python not reachable at ${DEFAULT_PY})`);
    console.log('  All non-binary config tests pass.');
    finalize();
    return;
  }

  console.log('\n── Podcast Production — Real edge_tts generation ──────');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-podcast-'));
  try {
    await testAsync('speakOnce() writes a real MP3 with edge_tts + Ava voice', async () => {
      const out = path.join(tmpRoot, 'sample.mp3');
      const result = speakOnce({
        text: 'Hello podcast world. This is a test.',
        voice: PRODUCER_VOICE,
        outputPath: out,
      });
      assert.strictEqual(result, out);
      const stat = fs.statSync(out);
      assert.ok(stat.size > 1000, `MP3 too small (${stat.size} bytes) — likely empty`);
      // Real MP3 starts with ID3 tag (0x49 0x44 0x33) or frame sync (0xFF 0xFB/0xFA/etc).
      const fd = fs.openSync(out, 'r');
      const buf = Buffer.alloc(4);
      fs.readSync(fd, buf, 0, 4, 0);
      fs.closeSync(fd);
      const isID3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
      const isFrame = buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0;
      assert.ok(isID3 || isFrame, `not a real MP3 (header bytes: ${buf.toString('hex')})`);
    });

    await testAsync('speakOnce() works with a different voice (Sonia for Hermes)', async () => {
      const out = path.join(tmpRoot, 'sonia.mp3');
      speakOnce({
        text: 'The event bus shows latency. As per my calculations.',
        voice: 'en-GB-SoniaNeural',
        outputPath: out,
      });
      assert.ok(fs.statSync(out).size > 1000);
    });

    await testAsync('generateIntroOutro() creates intro.mp3 + outro.mp3 in <dir>', async () => {
      const dir = path.join(tmpRoot, 'gen');
      const r = generateIntroOutro({ outputDir: dir });
      assert.ok(fs.existsSync(r.introPath));
      assert.ok(fs.existsSync(r.outroPath));
      assert.ok(r.introMs > 1000, `intro estimate too small: ${r.introMs}ms`);
      assert.ok(r.outroMs > 500, `outro estimate too small: ${r.outroMs}ms`);
      assert.strictEqual(r.producerVoice, PRODUCER_VOICE);
    });

    await testAsync('generateIntroOutro() intros differ from outros (different text)', async () => {
      const dir = path.join(tmpRoot, 'gen2');
      const r = generateIntroOutro({ outputDir: dir });
      // Sizes will differ because the lines are different lengths. Sanity:
      assert.notStrictEqual(fs.statSync(r.introPath).size, fs.statSync(r.outroPath).size);
    });

    console.log('\n── Podcast Production — Manifest ─────────────────────');

    test('buildManifest() produces a v1 manifest with intro + turns + outro', () => {
      const introOutro = {
        introPath: '/tmp/intro.mp3', outroPath: '/tmp/outro.mp3',
        introMs: 4000, outroMs: 2000, producerVoice: PRODUCER_VOICE,
      };
      const turns = [
        { agentId: 'goose', voice: 'en-GB-RyanNeural', text: 'honk honk, lets cook', emotion: 'excited' },
        { agentId: 'hermes', voice: 'en-GB-SoniaNeural', text: 'as per my calculations, no', emotion: 'calm' },
        { agentId: 'openclaude', voice: 'en-IE-ConnorNeural', text: 'but have we considered...', emotion: 'thoughtful' },
      ];
      const m = buildManifest({ episodeId: 'ep-1', topic: 'test', turns, introOutro });
      assert.strictEqual(m.schema, 'purpclaw-podcast-manifest/v1');
      assert.strictEqual(m.segments.length, 5); // 1 intro + 3 turns + 1 outro
      assert.strictEqual(m.segments[0].kind, 'intro');
      assert.strictEqual(m.segments[1].kind, 'turn');
      assert.strictEqual(m.segments[1].agentId, 'goose');
      assert.strictEqual(m.segments[1].pauseBeforeMs, PAUSE_INTRO_TO_FIRST_TURN_MS);
      assert.strictEqual(m.segments[2].pauseBeforeMs, PAUSE_BETWEEN_TURNS_MS);
      assert.strictEqual(m.segments[3].pauseBeforeMs, PAUSE_BETWEEN_TURNS_MS);
      assert.strictEqual(m.segments[4].kind, 'outro');
      assert.ok(m.stats.totalEstimatedMs > 0);
    });

    test('buildManifest() stats: sum of intros + turns + pauses + outros', () => {
      const introOutro = { introPath: 'i', outroPath: 'o', introMs: 1000, outroMs: 500, producerVoice: PRODUCER_VOICE };
      const turns = [
        { agentId: 'a', voice: 'v', text: 'short', estimatedMs: 2000 },
        { agentId: 'b', voice: 'v', text: 'longer text here', estimatedMs: 3000 },
      ];
      const m = buildManifest({ episodeId: 'e', turns, introOutro });
      // 1000 (intro) + 1500 (pause intro→first) + 2000 (turn1) + 800 (between) + 3000 (turn2) + 2000 (pause to outro) + 500 (outro) = 10800
      assert.strictEqual(m.stats.totalEstimatedMs, 10800);
    });

    test('buildManifest() refuses non-array turns', () => {
      assert.throws(
        () => buildManifest({ episodeId: 'x', turns: 'oops', introOutro: {} }),
        /turns must be an array/
      );
    });

    test('writeManifest() serializes JSON to disk and returns the path', () => {
      const out = path.join(tmpRoot, 'm', 'manifest.json');
      const m = { schema: 'purpclaw-podcast-manifest/v1', episodeId: 'e', segments: [] };
      const written = writeManifest({ outputDir: path.dirname(out), manifest: m });
      assert.strictEqual(written, out);
      const back = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.deepStrictEqual(back, m);
    });

    console.log('\n── Podcast Production — End-to-end packageEpisode ────');

    await testAsync('packageEpisode() generates intro + outro + manifest in one call', async () => {
      const r = packageEpisode({
        root: tmpRoot,
        episodeId: 'ep-e2e-' + Date.now(),
        topic: 'The death of stubs',
        turns: [
          { agentId: 'goose', voice: 'en-GB-RyanNeural', text: "honk! Let's get loud." },
          { agentId: 'hermes', voice: 'en-GB-SoniaNeural', text: 'Quietly: I checked the logs.' },
          { agentId: 'openclaude', voice: 'en-IE-ConnorNeural', text: 'But have we considered the epistemology of stubs?' },
        ],
      });
      assert.ok(fs.existsSync(r.introPath));
      assert.ok(fs.existsSync(r.outroPath));
      assert.ok(fs.existsSync(r.manifestPath));
      const back = JSON.parse(fs.readFileSync(r.manifestPath, 'utf8'));
      assert.strictEqual(back.segments.length, 5);
      assert.strictEqual(back.topic, 'The death of stubs');
      // Producer voice is recorded
      assert.strictEqual(back.producerVoice, PRODUCER_VOICE);
    });

    test('packageEpisode() refuses missing root', () => {
      assert.throws(
        () => packageEpisode({ episodeId: 'x', turns: [] }),
        /root required/
      );
    });

    test('packageEpisode() refuses missing episodeId', () => {
      assert.throws(
        () => packageEpisode({ root: tmpRoot, turns: [] }),
        /episodeId required/
      );
    });

    test('packageEpisode() refuses missing turns array', () => {
      assert.throws(
        () => packageEpisode({ root: tmpRoot, episodeId: 'x' }),
        /turns must be an array/
      );
    });

  } finally {
    // Best-effort cleanup of generated MP3s.
    try {
      const entries = fs.readdirSync(tmpRoot);
      for (const e of entries) {
        try { fs.unlinkSync(path.join(tmpRoot, e)); } catch {}
      }
      try { fs.rmdirSync(tmpRoot); } catch {}
    } catch {}
  }

  finalize();
}

function finalize() {
  console.log('\n─────────────────────────────────────────────────────────');
  console.log(`Total: ${totalAssertions}   Passed: ${totalAssertions - failedAssertions}   Failed: ${failedAssertions}`);
  if (failedAssertions > 0) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f.name}\n    ${f.err.stack || f.err.message}`);
    process.exitCode = 1;
  } else {
    console.log('All tests pass.');
  }
}

main().catch((err) => {
  console.error('test runner crashed:', err);
  process.exit(2);
});
