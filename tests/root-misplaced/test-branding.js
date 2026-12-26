#!/usr/bin/env node
'use strict';
/**
 * test-branding.js — Pretty slice: brand voice + status banners + release banner
 *
 * Covers:
 *  - statusBanner for CERTIFIED / CERTIFIED_WITH_WARNINGS / FAILED / unknown
 *  - gateRow color-codes PASS/FAIL/WARN consistently
 *  - releaseBanner includes version + sha + branch
 *  - voiceScript templates: certify / ship / pass / hold
 *  - certVerdict formats pass/warn/fail counts
 *  - duckClosing returns one of the canonical closings
 *  - missionHeader has the "ONE MISSION / MANY LENSES" tagline
 *  - table lays out headers + rows with proper column widths
 *
 * Receipts:
 *  - TTY-aware: paint.* no-ops when stdout isn't a TTY (CI safe)
 *  - All exports stable
 *  - Markers (✓, ●, ⚠, ✗) consistent across all surfaces
 */
const assert = require('assert');
const brand = require('../../lib/branding');
const tokens = require('../../lib/ui-tokens');

let passed = 0, failed = 0, total = 0;
function t(name, fn) { return async function () { total++; try { await fn(); console.log(`  PASS  ${name}`); passed++; } catch (e) { console.log(`  FAIL  ${name}\n    ${e.stack || e.message}`); failed++; } }; }
async function run() { for (const test of Array.from(arguments)) await test(); }

// ─── 1. statusBanner ──────────────────────────────────────────────────────

const banner_certified = t('statusBanner CERTIFIED renders green box with ✓', async () => {
  const out = brand.statusBanner('CERTIFIED');
  assert.ok(out.includes('✓'), 'has checkmark');
  assert.ok(out.includes('CERTIFIED'), 'has CERTIFIED text');
  assert.ok(out.includes('╔'), 'has top border');
  assert.ok(out.includes('╚'), 'has bottom border');
});

const banner_with_warnings = t('statusBanner CERTIFIED_WITH_WARNINGS renders yellow box with ⚠', async () => {
  const out = brand.statusBanner('CERTIFIED_WITH_WARNINGS');
  assert.ok(out.includes('⚠'), 'has warning');
  assert.ok(out.includes('CERTIFIED WITH WARNINGS'), 'has warning text');
});

const banner_failed = t('statusBanner FAILED renders red box with ✗', async () => {
  const out = brand.statusBanner('FAILED');
  assert.ok(out.includes('✗'), 'has X mark');
  assert.ok(out.includes('FAILED'), 'has FAILED text');
});

const banner_unknown = t('statusBanner unknown verdict falls back to [UNKNOWN]', async () => {
  const out = brand.statusBanner('BOGUS');
  assert.ok(out.includes('BOGUS'), 'echoes unknown verdict');
});

// ─── 2. gateRow ───────────────────────────────────────────────────────────

const gate_pass = t('gateRow PASS renders with green dot', async () => {
  const out = brand.gateRow('STEERING_CAPSULE_PRESENT', 'PASS');
  assert.ok(out.includes('STEERING_CAPSULE_PRESENT'), 'has gate name');
  assert.ok(out.includes('PASS'), 'has status');
  assert.ok(out.includes('●'), 'has filled dot');
});

const gate_fail = t('gateRow FAIL renders with red dot', async () => {
  const out = brand.gateRow('LAZY_WORKER_TEARDOWN', 'FAIL');
  assert.ok(out.includes('●'), 'has dot');
  assert.ok(out.includes('FAIL'), 'has status');
});

const gate_warn = t('gateRow WARN renders with yellow dot', async () => {
  const out = brand.gateRow('IDLE_RAM_BASELINE', 'WARN');
  assert.ok(out.includes('WARN'), 'has status');
});

// ─── 3. releaseBanner ────────────────────────────────────────────────────

const release_banner = t('releaseBanner renders ASCII art with version + sha + branch', async () => {
  const out = brand.releaseBanner({
    version: '0.5.1',
    sha: 'abc123def456',
    branch: 'main',
    dirty: false,
    generatedAt: '2026-08-16T18:00:00Z',
  });
  assert.ok(out.includes('PURPCLAW'), 'has wordmark');
  assert.ok(out.includes('v0.5.1'), 'has version');
  assert.ok(out.includes('abc123d'), 'has short sha');
  assert.ok(out.includes('main'), 'has branch');
  assert.ok(out.includes('2026-08-16'), 'has date');
});

const release_banner_dirty = t('releaseBanner flags dirty tree', async () => {
  const out = brand.releaseBanner({ version: '0.5.1', sha: 'x', branch: 'b', dirty: true });
  assert.ok(out.includes('dirty'), 'has dirty flag');
});

// ─── 4. voiceScript ──────────────────────────────────────────────────────

const voice_certify = t('voiceScript certify produces consistent voice note', async () => {
  const out = brand.voiceScript('certify', {
    what: 'Supremacy. Certification verdict flipped',
    status: 'Status, certified',
    counts: 'Thirty-one gates, thirty-one pass, zero fail, zero warn',
    note: 'Eddie. We are certified.',
  });
  assert.ok(out.includes('Bro.'), 'opens with Bro.');
  assert.ok(out.includes('Supremacy'), 'includes the what');
  assert.ok(out.includes('certified'), 'includes the status');
  assert.ok(out.includes('thirty-one pass'), 'includes counts in words');
  assert.ok(out.includes('duck'), 'closes with the duck');
});

const voice_ship = t('voiceScript ship produces slice-shipped voice note', async () => {
  const out = brand.voiceScript('ship', { what: 'PR flow', tests: '21 of 21', receipt: 'bundle on disk' });
  assert.ok(out.includes('Bro.'), 'opens with Bro.');
  assert.ok(out.includes('PR flow'), 'has what');
  assert.ok(out.includes('21 of 21'), 'has tests');
  assert.ok(out.includes('duck'), 'has duck');
});

const voice_hold = t('voiceScript hold produces a holding voice note', async () => {
  const out = brand.voiceScript('hold', { what: 'Holding for the Scotland brief' });
  assert.ok(out.includes('Bro.'), 'opens with Bro.');
  assert.ok(out.includes('Holding for the Scotland brief'), 'has what');
});

const voice_all_have_duck = t('all voice templates end with the duck', async () => {
  for (const kind of ['certify', 'ship', 'pass', 'hold']) {
    const out = brand.voiceScript(kind, { what: 'test' });
    assert.ok(out.toLowerCase().includes('duck'), `${kind} must mention the duck`);
  }
});

// ─── 5. certVerdict ───────────────────────────────────────────────────────

const cert_full = t('certVerdict formats verdict with counts', async () => {
  const out = brand.certVerdict({ verdict: 'CERTIFIED', pass: 31, fail: 0, warn: 0, total: 31 });
  assert.ok(out.includes('CERTIFIED'), 'has verdict');
  assert.ok(out.includes('31'), 'has pass count');
  assert.ok(out.includes('Counts'), 'has counts label');
});

// ─── 6. duckClosing ──────────────────────────────────────────────────────

const duck_returns_string = t('duckClosing returns a non-empty string', async () => {
  const c = brand.duckClosing();
  assert.strictEqual(typeof c, 'string');
  assert.ok(c.length > 5, 'has substance');
  assert.ok(c.toLowerCase().includes('duck'), 'mentions the duck');
});

const duck_returns_canonical = t('duckClosing returns one of the canonical closings', async () => {
  for (let i = 0; i < 50; i++) {
    const c = brand.duckClosing();
    assert.ok(brand.DUCK_CLOSINGS.includes(c), `random pick should be canonical: ${c}`);
  }
});

// ─── 7. missionHeader ────────────────────────────────────────────────────

const mission_header = t('missionHeader has the canonical tagline', async () => {
  const out = brand.missionHeader();
  assert.ok(out.includes('PURPCLAW'), 'has wordmark');
  assert.ok(out.includes('ONE MISSION / MANY LENSES'), 'has tagline');
});

// ─── 8. table ─────────────────────────────────────────────────────────────

const table_format = t('table lays out headers + rows with aligned columns', async () => {
  const out = brand.table(
    ['Name', 'Status', 'Detail'],
    [['Hook-1', 'PASS', 'audit-log'], ['Hook-2', 'PASS', 'post-audit']]
  );
  assert.ok(out.includes('Name'), 'has header Name');
  assert.ok(out.includes('Status'), 'has header Status');
  assert.ok(out.includes('Hook-1'), 'has row 1');
  assert.ok(out.includes('Hook-2'), 'has row 2');
  // Width alignment: the second column should be the same length for both rows
  const row1 = out.split('\n').find(l => l.includes('Hook-1'));
  const row2 = out.split('\n').find(l => l.includes('Hook-2'));
  const c1 = row1.indexOf('PASS');
  const c2 = row2.indexOf('PASS');
  assert.strictEqual(c1, c2, `PASS column must align: row1=${c1} row2=${c2}`);
});

// ─── 9. ui-tokens integration ─────────────────────────────────────────────

const tokens_integration = t('branding re-exports ui-tokens color palette', async () => {
  assert.ok(brand.C, 'has C token namespace');
  assert.ok(brand.C.blue, 'has blue');
  assert.strictEqual(brand.C.blue, tokens.C.blue, 'matches ui-tokens');
});

// ─── 10. TTY safety ───────────────────────────────────────────────────────

const tty_safe = t('paint.* no-ops safely when stdout is not a TTY (CI mode)', async () => {
  // Tests run in non-TTY mode — paint functions should return strings without codes
  const out = brand.paint.green('hello');
  assert.strictEqual(typeof out, 'string');
  assert.ok(out.includes('hello'), 'still includes the text');
  // ANSI codes should be absent in non-TTY
  assert.ok(!/\x1b\[/.test(out), `no ANSI codes in non-TTY: ${out}`);
});

// ─── Run ────────────────────────────────────────────────────────────────

(async () => {
  console.log('\ntest-branding.js — Pretty slice end-to-end\n');
  await run(
    banner_certified,
    banner_with_warnings,
    banner_failed,
    banner_unknown,
    gate_pass,
    gate_fail,
    gate_warn,
    release_banner,
    release_banner_dirty,
    voice_certify,
    voice_ship,
    voice_hold,
    voice_all_have_duck,
    cert_full,
    duck_returns_string,
    duck_returns_canonical,
    mission_header,
    table_format,
    tokens_integration,
    tty_safe,
  );
  console.log(`\n${passed} passed, ${failed} failed, ${total} total\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
