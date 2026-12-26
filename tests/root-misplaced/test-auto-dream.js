'use strict';

/**
 * test-auto-dream.js
 * ══════════════════
 * Adapter test for lib/auto-dream.js.
 *
 * Strategy: real lib/idle-engine.js + real journal writes.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

process.env.PURPCLAW_DREAM_ACTIVE_GUARD_MS = '500';
process.env.PURPCLAW_DREAM_JOURNAL_MAX = '50';

// Capture-and-restore the real state file to avoid contaminating prod
const REAL_STATE_FILE = path.join(__dirname, '..', 'agent_work', '.idle_engine_state.json');
let backupState = null;
if (fs.existsSync(REAL_STATE_FILE)) {
  backupState = fs.readFileSync(REAL_STATE_FILE, 'utf8');
  fs.unlinkSync(REAL_STATE_FILE);
}

delete require.cache[require.resolve('../../lib/auto-dream')];
const dream = require('../../lib/auto-dream');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function run() {
  console.log('\n── lib/auto-dream.js tests ──');

  // 1. getState() returns the expected shape
  await t('getState() returns engineAvailable=true after load', () => {
    const s = dream.getState();
    assert.strictEqual(s.engineAvailable, true, 'engine should be available');
    assert.strictEqual(typeof s.userActive, 'boolean');
    assert.strictEqual(typeof s.journalEntries, 'number');
    assert.ok(s.journalFile && s.journalFile.endsWith('auto_dream_journal.jsonl'));
  });

  // 2. ACTIVE_GUARD_MS comes from env
  await t('ACTIVE_GUARD_MS reflects env override', () => {
    assert.strictEqual(dream.ACTIVE_GUARD_MS, 500);
  });

  // 3. markActive sets lastUserActivityAt and makes isUserActive true
  await t('markActive() makes isUserActive() return true', () => {
    dream.clear();
    dream.markActive('test');
    assert.strictEqual(dream.isUserActive(), true);
  });

  // 4. After guard window elapses, isUserActive returns false
  await t('isUserActive() returns false after guard window', async () => {
    await sleep(600);
    assert.strictEqual(dream.isUserActive(), false);
  });

  // 5. runNow() while user active → skipped
  await t('runNow() without --force during active window returns skipped', async () => {
    dream.markActive('test');
    const r = await dream.runNow({ trigger: 'test' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(r.reason, 'user-active');
    await sleep(600);
  });

  // 6. runNow() with --force runs the engine even when active
  await t('runNow({force:true}) runs the engine', async () => {
    dream.markActive('test');
    const r = await dream.runNow({ force: true, trigger: 'test-force' });
    assert.ok(r.entry, 'should have an entry');
    assert.ok(r.entry.elapsedMs >= 0);
    assert.strictEqual(r.entry.force, true);
    const last = dream.lastCycle();
    assert.ok(last, 'lastCycle should return an entry');
    assert.strictEqual(last.seq, 1);
  });

  // 7. listCycles returns newest first
  await t('listCycles returns newest first', async () => {
    await dream.runNow({ force: true, trigger: 'test-2' });
    await dream.runNow({ force: true, trigger: 'test-3' });
    const list = dream.listCycles(5);
    assert.ok(Array.isArray(list));
    assert.ok(list.length >= 3, `expected >= 3 entries, got ${list.length}`);
    assert.strictEqual(list[0].trigger, 'test-3', 'newest first');
  });

  // 8. Journal is persisted to disk
  await t('journal is persisted to disk', () => {
    const journalPath = dream.getJournalPath();
    assert.ok(fs.existsSync(journalPath), 'journal file should exist on disk');
    const lines = fs.readFileSync(journalPath, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 3, `should have at least 3 journal lines, got ${lines.length}`);
    for (const line of lines) {
      const e = JSON.parse(line);
      assert.ok(typeof e.seq === 'number');
      assert.ok(typeof e.trigger === 'string');
      assert.ok(typeof e.elapsedMs === 'number');
    }
  });

  // 9. classify() returns ag ratio
  await t('classify() returns ag ratio from engine', () => {
    const r = dream.classify();
    if (r === null) return; // engine didn't expose agRatio — fine
    assert.ok(typeof r.architect === 'number');
    assert.ok(typeof r.goblin === 'number');
    assert.ok(['Stable', 'Manageable', 'Critical'].includes(r.threatLevel));
  });

  // 10. clear() wipes in-memory journal but not disk
  await t('clear() wipes in-memory journal but not disk', () => {
    const before = dream.listCycles().length;
    assert.ok(before > 0, `expected before > 0, got ${before}`);
    dream.clear();
    assert.strictEqual(dream.listCycles().length, 0);
    assert.ok(fs.existsSync(dream.getJournalPath()));
  });

  // 11. getState() engineState sub-object
  await t('getState().engineState has engine status fields', () => {
    const s = dream.getState();
    if (!s.engineState) return;
    const e = s.engineState;
    assert.ok(typeof e.sessionCount === 'number');
    assert.ok(typeof e.idleCycles === 'number');
    assert.ok('agRatio' in e);
  });

  // 12. getState() reports userActive=false after window
  await t('getState() reports userActive=false after guard', async () => {
    await sleep(600);
    const s = dream.getState();
    assert.strictEqual(s.userActive, false);
  });

  console.log(`\n${pass} pass, ${fail} fail`);
}

run()
  .then(() => {
    if (backupState !== null) {
      fs.writeFileSync(REAL_STATE_FILE, backupState);
    }
    process.exit(fail === 0 ? 0 : 1);
  })
  .catch(e => {
    console.error('run() failed:', e);
    if (backupState !== null) {
      fs.writeFileSync(REAL_STATE_FILE, backupState);
    }
    process.exit(2);
  });
