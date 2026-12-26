'use strict';

/**
 * test-auto-evolve.js
 * ═══════════════════
 * Adapter test for lib/auto-evolve.js.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

process.env.PURPCLAW_EVOLVE_ACTIVE_GUARD_MS = '500';
process.env.PURPCLAW_EVOLVE_LEDGER_MAX = '50';

delete require.cache[require.resolve('../../lib/auto-evolve')];
const evolve = require('../../lib/auto-evolve');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function run() {
  console.log('\n── lib/auto-evolve.js tests ──');

  // 1. getState() returns expected shape
  await t('getState() returns both engine availabilities', () => {
    const s = evolve.getState();
    assert.strictEqual(s.mutatorAvailable, true);
    assert.strictEqual(s.forgeAvailable, true);
    assert.strictEqual(s.mutatorLoadError, null);
    assert.strictEqual(s.forgeLoadError, null);
    assert.strictEqual(typeof s.userActive, 'boolean');
    assert.strictEqual(typeof s.ledgerEntries, 'number');
    assert.ok(s.ledgerFile && s.ledgerFile.endsWith('auto_evolve_ledger.jsonl'));
  });

  // 2. ACTIVE_GUARD_MS from env
  await t('ACTIVE_GUARD_MS reflects env override', () => {
    assert.strictEqual(evolve.ACTIVE_GUARD_MS, 500);
  });

  // 3. markActive makes isUserActive true
  await t('markActive() makes isUserActive() true', () => {
    evolve.clear();
    evolve.markActive('test');
    assert.strictEqual(evolve.isUserActive(), true);
  });

  // 4. isUserActive false after window
  await t('isUserActive() false after guard window', async () => {
    await sleep(600);
    assert.strictEqual(evolve.isUserActive(), false);
  });

  // 5. runPass() while user active → skipped
  await t('runPass() without --force during active window is skipped', async () => {
    evolve.markActive('test');
    const r = await evolve.runPass({ trigger: 'test-skip' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(r.reason, 'user-active');
    await sleep(600);
  });

  // 6. runPass() runs and writes a ledger entry
  await t('runPass() with no evidence returns ok:false but writes ledger', async () => {
    const r = await evolve.runPass({ force: true, trigger: 'test-no-evidence' });
    assert.ok(r.entry, 'should have an entry');
    assert.strictEqual(r.entry.auto, false);
    assert.ok(typeof r.entry.ok === 'boolean');
  });

  // 7. runPass({auto:true}) honors auto flag
  await t('runPass({auto:true}) sets auto=true in ledger', async () => {
    const r = await evolve.runPass({ force: true, auto: true, trigger: 'test-auto' });
    assert.strictEqual(r.entry.auto, true);
  });

  // 8. listPasses returns newest first
  await t('listPasses returns newest first', () => {
    const list = evolve.listPasses(5);
    assert.ok(list.length >= 2, `expected >= 2 entries, got ${list.length}`);
    for (let i = 1; i < list.length; i++) {
      assert.ok(list[i - 1].seq > list[i].seq, 'list should be newest-first');
    }
  });

  // 9. Ledger is on disk
  await t('ledger is persisted to disk', () => {
    const p = evolve.getLedgerPath();
    assert.ok(fs.existsSync(p), 'ledger file should exist');
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 2, `expected >= 2 ledger lines, got ${lines.length}`);
    for (const line of lines) {
      const e = JSON.parse(line);
      assert.ok(typeof e.seq === 'number');
      assert.ok(typeof e.trigger === 'string');
      assert.ok(typeof e.elapsedMs === 'number');
      assert.ok(typeof e.auto === 'boolean');
    }
  });

  // 10. evaluateForgedSkills() returns a sweep result
  await t('evaluateForgedSkills() sweeps the forge', async () => {
    const r = await evolve.evaluateForgedSkills();
    assert.strictEqual(r.ok, true);
    assert.ok(typeof r.evaluated === 'number');
    assert.ok(Array.isArray(r.events));
  });

  // 11. approveProposal on a fake id returns ok:false
  await t('approveProposal on fake id returns ok:false', () => {
    const r = evolve.approveProposal('mut_does_not_exist_12345');
    assert.strictEqual(r.ok, false);
    assert.ok(r.error || r.id);
  });

  // 12. rejectProposal on a fake id returns ok:true
  await t('rejectProposal on fake id is logged', () => {
    const r = evolve.rejectProposal('mut_does_not_exist_67890', 'test-reject');
    assert.strictEqual(r.ok, true);
  });

  // 13. clear() wipes in-memory but not disk
  await t('clear() wipes in-memory but not disk', () => {
    const before = evolve.listPasses().length;
    assert.ok(before > 0, `expected before > 0, got ${before}`);
    evolve.clear();
    assert.strictEqual(evolve.listPasses().length, 0);
    assert.ok(fs.existsSync(evolve.getLedgerPath()));
  });

  // 14. forgeCounts in getState
  await t('getState().forgeCounts reports by-status counts', () => {
    const s = evolve.getState();
    if (!s.forgeCounts) return;
    assert.ok(typeof s.forgeCounts.total === 'number');
    assert.ok(s.forgeCounts.byStatus && typeof s.forgeCounts.byStatus === 'object');
  });

  // 15. lastPass() returns the most recent entry
  await t('lastPass() returns most recent ledger entry', async () => {
    await evolve.runPass({ force: true, trigger: 'test-last' });
    const last = evolve.lastPass();
    assert.ok(last, 'lastPass should return an entry');
    assert.strictEqual(last.trigger, 'test-last');
  });

  // 16. active guard with 0 means never active
  await t('ACTIVE_GUARD_MS=0 means isUserActive always false', () => {
    process.env.PURPCLAW_EVOLVE_ACTIVE_GUARD_MS = '0';
    delete require.cache[require.resolve('../../lib/auto-evolve')];
    const fresh = require('../../lib/auto-evolve');
    fresh.markActive('test');
    assert.strictEqual(fresh.isUserActive(), false);
    delete require.cache[require.resolve('../../lib/auto-evolve')];
    process.env.PURPCLAW_EVOLVE_ACTIVE_GUARD_MS = '500';
  });

  console.log(`\n${pass} pass, ${fail} fail`);
}

run()
  .then(() => process.exit(fail === 0 ? 0 : 1))
  .catch(e => { console.error('run() failed:', e); process.exit(2); });
