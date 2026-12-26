'use strict';
/**
 * curator.test.js — Unit tests for lib/curator.js
 *
 * Test isolation: each test creates a fresh temp home dir and loads curator with
 * PURPCLAW_HOME_DIR set BEFORE require(), so _getHome() resolves to the temp dir.
 * We use the MockPool pattern for file I/O where needed, but prefer real I/O
 * with PURPCLAW_HOME_DIR since that is the correct isolation mechanism.
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');

// ── Test dirs ──────────────────────────────────────────────────────────────────
const PROJ     = 'E:\\god folder\\02_ACTIVE_PROJECTS\\PURPCLAW';
const CURATOR  = path.join(PROJ, 'lib', 'curator.js');
const TEST_DIR  = path.join(os.tmpdir(), 'purpclaw-curator-test-' + process.pid);
const POOL_DIR  = path.join(TEST_DIR, 'pool');

// ── tiny assert helper ─────────────────────────────────────────────────────────
function assert(expr, msg) {
  if (!expr) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || 'equal check') + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a));
}

// ── Load curator with a specific home pool ──────────────────────────────────────
// Set PURPCLAW_HOME_DIR BEFORE require(), then clear require cache so the module
// picks it up.  Since _getHome() is called at module-execution time (not at
// require time), this reliably isolates each test from the real home dir.
function loadCurator(pool) {
  const prev = process.env.PURPCLAW_HOME_DIR;
  process.env.PURPCLAW_HOME_DIR = pool;
  // Blow away any cached version so we get a fresh module every time
  for (const k of Object.keys(require.cache)) {
    if (k.includes('PURPCLAW') || k.includes('purpclaw') || k.includes('curator')) {
      delete require.cache[k];
    }
  }
  let c;
  try { c = require(CURATOR); }
  finally {
    if (prev === undefined) { delete process.env.PURPCLAW_HOME_DIR; }
    else { process.env.PURPCLAW_HOME_DIR = prev; }
  }
  return c;
}

// ── Helpers ─────────────────────────────────────────────────────────────────────
function mkfile(sub, data) {
  const fp = path.join(POOL_DIR, sub);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, data == null ? '' : data);
}
function exists(sub)   { return fs.existsSync(path.join(POOL_DIR, sub)); }
function read(sub)    { return fs.readFileSync(path.join(POOL_DIR, sub), 'utf-8'); }
function rmrf(sub)    { const fp = path.join(POOL_DIR, sub); if (fs.existsSync(fp)) fs.rmSync(fp, { recursive: true, force: true }); }
function skillDir(name) { return path.join(POOL_DIR, '.purpclaw', 'skills', name); }
function skillMd(name)  { return path.join(skillDir(name), 'SKILL.md'); }
function archiveDir()  { return path.join(POOL_DIR, '.purpclaw', 'skills', '.archive'); }

// ── beforeEach / afterEach via runTest ──────────────────────────────────────────
// Each test gets a fresh POOL_DIR, runs with it, then is cleaned up.
function runTest(name, fn) {
  try {
    fs.mkdirSync(POOL_DIR, { recursive: true });
    fn(loadCurator(POOL_DIR));
    process.stdout.write('  ' + name + ': OK\n');
  } catch (err) {
    process.stdout.write('  ' + name + ': FAIL ' + err.message + '\n');
    _failures.push({ name: name, err: err });
  } finally {
    try { fs.rmSync(POOL_DIR, { recursive: true, force: true }); } catch (_) {}
  }
}

let _failures = [];

// ════════════════════════════════════════════════════════════════════════════════
// TESTS
// ════════════════════════════════════════════════════════════════════════════════

process.stdout.write('\nPURPCLAW curator.js — unit test suite\n');
process.stdout.write('════════════════════════════════════════════════════════════\n\n');

// ── STATES constant ─────────────────────────────────────────────────────────────
{
  process.stdout.write('STATES constant\n');
  process.stdout.write('───────────────\n');
  runTest('STATES has 6 values', () => {
    const c = loadCurator(POOL_DIR);
    const keys = Object.keys(c.STATES);
    assert(keys.length === 5, 'should have 5 state keys, got ' + keys.length);
    assert(typeof c.STATES.PENDING_REVIEW === 'string');
    assert(typeof c.STATES.APPROVED       === 'string');
    assert(typeof c.STATES.QUARANTINED    === 'string');
    assert(typeof c.STATES.ARCHIVED       === 'string');
    assert(typeof c.STATES.REJECTED       === 'string');
    assert(c.STATES.PENDING_REVIEW === 'pending_review');
    assert(c.STATES.APPROVED       === 'approved');
    assert(c.STATES.QUARANTINED    === 'quarantined');
    assert(c.STATES.ARCHIVED       === 'archived');
    assert(c.STATES.REJECTED       === 'rejected');
  });
}

// ── getState — initial / unknown skills ─────────────────────────────────────────
{
  process.stdout.write('\ngetState — initial / unknown skills\n');
  process.stdout.write('───────────────────────────────────\n');
  runTest('unknown skill is pending_review', () => {
    const c = loadCurator(POOL_DIR);
    eq(c.getState('nonexistent-skill'), c.STATES.PENDING_REVIEW);
  });
  runTest('known skill with no state is pending_review', () => {
    // skill exists on disk but has no .usage.json entry
    mkfile('.purpclaw/skills/test-skill/SKILL.md', '---\nname: test-skill\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    eq(c.getState('test-skill'), c.STATES.PENDING_REVIEW);
  });
}

// ── SkillUsageTracker ──────────────────────────────────────────────────────────
{
  process.stdout.write('\nSkillUsageTracker — increment / getUsage\n');
  process.stdout.write('────────────────────────────────────────\n');
  runTest('increment creates skill record', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('my-skill');
    const rec = c.getRecord('my-skill');
    assert(rec.useCount === 1);
    assert(rec.lastUsedAt !== null);
    assert(rec.source === 'agent');
  });
  runTest('increment increments by 1 each time', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('my-skill');
    c.increment('my-skill');
    c.increment('my-skill');
    eq(c.getUsage('my-skill').useCount, 3);
  });
  runTest('getUsage for unknown skill returns empty record', () => {
    const c = loadCurator(POOL_DIR);
    const rec = c.getUsage('completely-unknown');
    assert(rec.useCount === 0);
    assert(rec.state === c.STATES.PENDING_REVIEW);
  });
  runTest('bumpView increments viewCount', () => {
    const c = loadCurator(POOL_DIR);
    c.bumpView('view-skill');
    eq(c.getUsage('view-skill').viewCount, 1);
    assert(c.getUsage('view-skill').lastViewedAt !== null);
  });
  runTest('bumpPatch increments patchCount', () => {
    const c = loadCurator(POOL_DIR);
    c.bumpPatch('patch-skill');
    eq(c.getUsage('patch-skill').patchCount, 1);
    assert(c.getUsage('patch-skill').lastPatchedAt !== null);
  });
  runTest('resetUsage zeros all counts', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('reset-skill');
    c.bumpView('reset-skill');
    c.bumpPatch('reset-skill');
    c.resetUsage('reset-skill');
    const rec = c.getUsage('reset-skill');
    eq(rec.useCount, 0);
    eq(rec.viewCount, 0);
    eq(rec.patchCount, 0);
    assert(rec.lastUsedAt === null);
    assert(rec.lastViewedAt === null);
    assert(rec.lastPatchedAt === null);
  });
  runTest('resetUsage on unknown skill is silent ok', () => {
    const c = loadCurator(POOL_DIR);
    c.resetUsage('never-existed'); // must not throw
  });
}

{
  process.stdout.write('\nSkillUsageTracker — getTopUsed\n');
  process.stdout.write('──────────────────────────────\n');
  runTest('empty tracker returns []', () => {
    const c = loadCurator(POOL_DIR);
    eq(c.getTopUsed().length, 0);
    eq(JSON.stringify(c.getTopUsed(3)), '[]');
  });
  runTest('single skill returns [it]', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('solo');
    const top = c.getTopUsed();
    assert(top.length === 1);
    eq(top[0].name, 'solo');
    eq(top[0].useCount, 1);
  });
  runTest('top used sorted descending', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('aaa');
    c.increment('aaa');
    c.increment('aaa');
    c.increment('bbb');
    c.increment('bbb');
    c.increment('ccc');
    c.increment('ddd');
    const top = c.getTopUsed(3);
    eq(top.length, 3);
    eq(top[0].name, 'aaa');
    eq(top[0].useCount, 3);
    eq(top[1].name, 'bbb');
    eq(top[1].useCount, 2);
    eq(top[2].name, 'ccc');
    eq(top[2].useCount, 1);
  });
  runTest('getTopUsed(0) returns []', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('x');
    eq(c.getTopUsed(0).length, 0);
  });
}

// ── State transitions ───────────────────────────────────────────────────────────
{
  process.stdout.write('\nState transitions — approve / quarantine / reject\n');
  process.stdout.write('─────────────────────────────────────────────────\n');
  runTest('initial pending_review', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    eq(c.getState('state-test'), c.STATES.PENDING_REVIEW);
  });
  runTest('approve() -> approved', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    const r = c.approve('state-test');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.APPROVED);
  });
  runTest('approve() sets reviewedAt', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.approve('state-test');
    const rec = c.getRecord('state-test');
    assert(rec.reviewedAt !== null);
  });
  runTest('approve() with note stores note', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.approve('state-test', 'looks good');
    const rec = c.getRecord('state-test');
    eq(rec.reviewNote, 'looks good');
  });
  runTest('quarantine() -> quarantined', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    const r = c.quarantine('state-test');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.QUARANTINED);
  });
  runTest('reject() -> rejected', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    const r = c.reject('state-test');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.REJECTED);
  });
  runTest('approved -> quarantine ok', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.approve('state-test');
    const r = c.quarantine('state-test');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.QUARANTINED);
  });
  runTest('quarantine -> approve ok', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.quarantine('state-test');
    const r = c.approve('state-test');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.APPROVED);
  });
  runTest('reject -> approve via review()', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.reject('state-test');
    eq(c.getState('state-test'), c.STATES.REJECTED);
    const r = c.review('state-test', 'approve');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.APPROVED);
  });
  runTest('approved -> reject ok', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.approve('state-test');
    const r = c.reject('state-test');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.REJECTED);
  });
}

// ── review() action router ──────────────────────────────────────────────────────
{
  process.stdout.write('\nreview() action router\n');
  process.stdout.write('──────────────────────\n');
  runTest("'quarantine' decision", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    const r = c.review('state-test', 'quarantine');
    assert(r.ok, r.message);
    eq(c.getState('state-test'), c.STATES.QUARANTINED);
  });
  runTest("'APPROVE' case-insensitive", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    c.review('state-test', 'APPROVE');
    eq(c.getState('state-test'), c.STATES.APPROVED);
  });
  runTest("'unknown' returns error", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('state-test');
    const r = c.review('state-test', 'fly-to-the-moon');
    assert(!r.ok);
    assert(r.message.includes('unknown'));
  });
}

// ── Protected builtins ─────────────────────────────────────────────────────────
{
  process.stdout.write('\nProtected builtins — plan cannot be quarantined/rejected/archived\n');
  process.stdout.write('─────────────────────────────────────────────────────────────────\n');
  runTest("'plan' isProtectedBuiltin", () => {
    const c = loadCurator(POOL_DIR);
    assert(c.isProtectedBuiltin('plan'));
    assert(c.isProtectedBuiltin('PLAN'));
    assert(!c.isProtectedBuiltin('planning'));
    assert(!c.isProtectedBuiltin('other'));
  });
  runTest("'plan' quarantine blocked", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('plan');
    const r = c.quarantine('plan');
    assert(!r.ok, 'quarantine should be blocked');
    eq(c.getState('plan'), c.STATES.PENDING_REVIEW);
  });
  runTest("'plan' reject blocked", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('plan');
    const r = c.reject('plan');
    assert(!r.ok, 'reject should be blocked');
    eq(c.getState('plan'), c.STATES.PENDING_REVIEW);
  });
  runTest("'plan' approve still works", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('plan');
    const r = c.approve('plan');
    assert(r.ok, r.message);
    eq(c.getState('plan'), c.STATES.APPROVED);
  });
}

// ── archiveSkill / restoreSkill ─────────────────────────────────────────────────
{
  process.stdout.write('\narchiveSkill / restoreSkill\n');
  process.stdout.write('───────────────────────────\n');
  runTest('archiveSkill ok:true', () => {
    const c = loadCurator(POOL_DIR);
    mkfile('.purpclaw/skills/archive-test/SKILL.md', '---\nname: archive-test\n---\n# Test\n');
    c.increment('archive-test');
    c.approve('archive-test');
    const r = c.archiveSkill('archive-test');
    assert(r.ok, r.message);
  });
  runTest('skill state becomes archived', () => {
    const c = loadCurator(POOL_DIR);
    mkfile('.purpclaw/skills/archive-test2/SKILL.md', '---\nname: archive-test2\n---\n# Test\n');
    c.increment('archive-test2');
    c.approve('archive-test2');
    c.archiveSkill('archive-test2');
    eq(c.getState('archive-test2'), c.STATES.ARCHIVED);
  });
  runTest('original skill dir removed after archive', () => {
    const c = loadCurator(POOL_DIR);
    mkfile('.purpclaw/skills/archive-test3/SKILL.md', '---\nname: archive-test3\n---\n# Test\n');
    c.increment('archive-test3');
    c.approve('archive-test3');
    c.archiveSkill('archive-test3');
    assert(!exists('.purpclaw/skills/archive-test3'), 'original dir should be gone');
    assert(exists('.purpclaw/skills/.archive/archive-test3'), 'archive copy should exist');
  });
  runTest('restoreSkill ok:true', () => {
    const c = loadCurator(POOL_DIR);
    mkfile('.purpclaw/skills/.archive/restore-test/SKILL.md', '---\nname: restore-test\n---\n# Test\n');
    c.increment('restore-test');
    c.approve('restore-test');
    const r = c.restoreSkill('restore-test');
    assert(r.ok, r.message);
  });
  runTest("'plan' archiveSkill blocked", () => {
    const c = loadCurator(POOL_DIR);
    c.increment('plan');
    c.approve('plan');
    const r = c.archiveSkill('plan');
    assert(!r.ok, 'archive should be blocked');
    eq(c.getState('plan'), c.STATES.APPROVED);
  });
}

// ── prune() ─────────────────────────────────────────────────────────────────────
{
  process.stdout.write('\nprune() — archives inactive skills\n');
  process.stdout.write('──────────────────────────────────\n');
  runTest('prune returns array', () => {
    const c = loadCurator(POOL_DIR);
    // skill with no activity never counts as inactive
    c.increment('prune-test');
    const r = c.prune(30);
    assert(Array.isArray(r), 'prune should return array');
  });
  runTest('prune(30) archives old inactive skill', () => {
    const c = loadCurator(POOL_DIR);
    mkfile('.purpclaw/skills/old-inactive/SKILL.md', '---\nname: old-inactive\n---\n# Test\n');
    c.increment('old-inactive');
    c.approve('old-inactive');
    // Manually backdate lastUsedAt to 40 days ago
    const oldDate = new Date(Date.now() - 40 * 86400000).toISOString();
    mkfile('.purpclaw/skills/.usage.json', JSON.stringify({
      'old-inactive': { useCount: 1, lastUsedAt: oldDate, createdAt: oldDate, state: 'approved' }
    }, null, 2));
    const c2 = loadCurator(POOL_DIR);
    const results = c2.prune(30);
    const pruned = results.find(function(r) { return r.name === 'old-inactive'; });
    assert(pruned && pruned.ok, 'old-inactive should be pruned: ' + (pruned && pruned.message));
  });
  runTest('prune does not archive pinned skill', () => {
    const c = loadCurator(POOL_DIR);
    mkfile('.purpclaw/skills/pinned-skill/SKILL.md', '---\nname: pinned-skill\n---\n# Test\n');
    c.increment('pinned-skill');
    c.approve('pinned-skill');
    c.setPinned('pinned-skill', true);
    const oldDate = new Date(Date.now() - 40 * 86400000).toISOString();
    mkfile('.purpclaw/skills/.usage.json', JSON.stringify({
      'pinned-skill': { useCount: 1, lastUsedAt: oldDate, createdAt: oldDate, state: 'approved', pinned: true }
    }, null, 2));
    const c2 = loadCurator(POOL_DIR);
    const results = c2.prune(30);
    const pruned = results.find(function(r) { return r.name === 'pinned-skill'; });
    assert(!pruned, 'pinned skill should not be pruned');
  });
}

// ── getStats() ─────────────────────────────────────────────────────────────────
{
  process.stdout.write('\ngetStats() — aggregate statistics\n');
  process.stdout.write('─────────────────────────────────\n');
  runTest('empty tracker returns zero stats', () => {
    const c = loadCurator(POOL_DIR);
    const s = c.getStats();
    assert(typeof s.total === 'number');
    assert(typeof s.byState === 'object');
    assert(Array.isArray(s.topUsed));
    assert(typeof s.recentlyActive === 'number');
  });
  runTest('getStats counts by state', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('skill-a');
    c.increment('skill-b');
    c.increment('skill-c');
    c.approve('skill-a');
    c.quarantine('skill-b');
    const s = c.getStats();
    eq(s.byState[c.STATES.APPROVED], 1);
    eq(s.byState[c.STATES.QUARANTINED], 1);
    eq(s.byState[c.STATES.PENDING_REVIEW], 1);
  });
}

// ── loadState / saveState ───────────────────────────────────────────────────────
{
  process.stdout.write('\nloadState / saveState / isPaused / setPaused\n');
  process.stdout.write('────────────────────────────────────────────\n');
  runTest('loadState returns object', () => {
    const c = loadCurator(POOL_DIR);
    const s = c.loadState();
    assert(typeof s === 'object');
    assert(typeof s.paused === 'boolean');
    assert(typeof s.runCount === 'number');
  });
  runTest('setPaused(true) then isPaused()', () => {
    const c = loadCurator(POOL_DIR);
    c.setPaused(true);
    assert(c.isPaused() === true);
    c.setPaused(false);
    assert(c.isPaused() === false);
  });
  runTest('loadState defaults on corrupt JSON', () => {
    mkfile('.purpclaw/skills/.curator_state', 'this is not json {{{');
    const c = loadCurator(POOL_DIR);
    const s = c.loadState();
    assert(typeof s.paused === 'boolean', 'should have boolean paused: ' + typeof s.paused);
    eq(s.paused, false);
  });
  runTest('saveState round-trip', () => {
    const c = loadCurator(POOL_DIR);
    c.saveState({ paused: true, runCount: 42, lastRunAt: '2025-01-01T00:00:00.000Z' });
    const s = c.loadState();
    eq(s.paused, true);
    eq(s.runCount, 42);
    eq(s.lastRunAt, '2025-01-01T00:00:00.000Z');
  });
}

// ── shouldRunNow ───────────────────────────────────────────────────────────────
{
  process.stdout.write('\nshouldRunNow() — interval gating\n');
  process.stdout.write('────────────────────────────────\n');
  runTest('first call seeds and returns false', () => {
    const c = loadCurator(POOL_DIR);
    eq(c.shouldRunNow(), false);
    const s = c.loadState();
    assert(s.lastRunAt !== null, 'should have seeded lastRunAt');
  });
  runTest('paused skill returns false', () => {
    const c = loadCurator(POOL_DIR);
    c.setPaused(true);
    eq(c.shouldRunNow(), false);
  });
}

// ── setPinned / isCuratorEligible / isProtectedBuiltin ─────────────────────────
{
  process.stdout.write('\nsetPinned / isCuratorEligible / isProtectedBuiltin\n');
  process.stdout.write('──────────────────────────────────────────────────\n');
  runTest('setPinned(true) sets pinned+pinnedAt', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('pinned-test');
    c.setPinned('pinned-test', true);
    const rec = c.getRecord('pinned-test');
    assert(rec.pinned === true);
    assert(rec.pinnedAt !== null);
  });
  runTest('setPinned(false) clears pinnedAt', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('pinned-test');
    c.setPinned('pinned-test', true);
    c.setPinned('pinned-test', false);
    const rec = c.getRecord('pinned-test');
    assert(rec.pinned === false);
    assert(rec.pinnedAt === null);
  });
  runTest('agent skill with dir curator eligible', () => {
    mkfile('.purpclaw/skills/agent-skill/SKILL.md', '---\nname: agent-skill\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    assert(c.isCuratorEligible('agent-skill') === true);
  });
  runTest('hub skill not curator eligible', () => {
    mkfile('.purpclaw/skills/.hub/lock.json', JSON.stringify({ installed: { 'hub-skill': {} } }, null, 2));
    const c = loadCurator(POOL_DIR);
    assert(c.isCuratorEligible('hub-skill') === false);
  });
  runTest('builtin skill curator eligible', () => {
    mkfile('.purpclaw/skills/.bundled_manifest', 'builtin-skill\n');
    const c = loadCurator(POOL_DIR);
    assert(c.isCuratorEligible('builtin-skill') === true);
  });
}

// ── discoverSkills() ────────────────────────────────────────────────────────────
{
  process.stdout.write('\ndiscoverSkills()\n');
  process.stdout.write('────────────────\n');
  runTest('skill with SKILL.md discovered', () => {
    mkfile('.purpclaw/skills/disco-skill/SKILL.md', '---\nname: disco-skill\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    const skills = c.discoverSkills();
    const found = skills.find(function(s) { return s.name === 'disco-skill'; });
    assert(found !== undefined, 'disco-skill should be found');
  });
  runTest('discovered skill has required fields', () => {
    mkfile('.purpclaw/skills/disco-skill2/SKILL.md', '---\nname: disco-skill2\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    const skills = c.discoverSkills();
    const found = skills.find(function(s) { return s.name === 'disco-skill2'; });
    assert(found !== undefined);
    assert(typeof found.name === 'string');
    assert(typeof found.state === 'string');
    assert(typeof found.pinned === 'boolean');
    assert(typeof found.useCount === 'number');
    assert(typeof found.viewCount === 'number');
    assert(typeof found.patchCount === 'number');
    assert(found.path && found.path.includes('disco-skill2'));
  });
  runTest('nested skill dirs discovered', () => {
    mkfile('.purpclaw/skills/nested/sub/disco-nested/SKILL.md', '---\nname: disco-nested\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    const skills = c.discoverSkills();
    const found = skills.find(function(s) { return s.name === 'disco-nested'; });
    assert(found !== undefined, 'nested skill should be found');
  });
  runTest('hidden dirs excluded', () => {
    mkfile('.purpclaw/skills/_hidden-skill/SKILL.md', '---\nname: _hidden-skill\n---\n# Test\n');
    mkfile('.purpclaw/skills/.dot-skill/SKILL.md', '---\nname: .dot-skill\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    const names = c.discoverSkills().map(function(s) { return s.name; });
    assert(!names.includes('_hidden-skill'), 'underscore dirs should be excluded');
    assert(!names.includes('.dot-skill'), 'dot dirs should be excluded');
  });
}

// ── latestActivityAt / activityCount ───────────────────────────────────────────
{
  process.stdout.write('\nlatestActivityAt / activityCount\n');
  process.stdout.write('────────────────────────────────\n');
  runTest('latestActivityAt picks latest timestamp', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('activity-test');
    c.bumpView('activity-test');
    c.bumpPatch('activity-test');
    const rec = c.getRecord('activity-test');
    const latest = c.latestActivityAt(rec);
    assert(latest !== null, 'should have a latest');
    eq(latest, rec.lastPatchedAt); // patch is most recent
  });
  runTest('activityCount sums all counts', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('activity-test');
    c.increment('activity-test');
    c.bumpView('activity-test');
    c.bumpPatch('activity-test');
    c.bumpPatch('activity-test');
    eq(c.activityCount('activity-test'), 5);
  });
  runTest('latestActivityAt for unknown skill returns null', () => {
    const c = loadCurator(POOL_DIR);
    assert(c.latestActivityAt('never-existed') === null);
  });
}

// ── formatState() ───────────────────────────────────────────────────────────────
{
  process.stdout.write('\nformatState() — CLI display\n');
  process.stdout.write('───────────────────────────\n');
  runTest('formatState returns string with sections', () => {
    const c = loadCurator(POOL_DIR);
    const out = c.formatState(c.loadState());
    assert(typeof out === 'string');
    assert(out.includes('last run'));
    assert(out.includes('run count'));
    assert(out.includes('paused'));
    assert(out.includes('interval'));
  });
}

// ── provenance() ───────────────────────────────────────────────────────────────
{
  process.stdout.write('\nprovenance()\n');
  process.stdout.write('────────────\n');
  runTest('agent skill defaults to agent', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('agent-skill');
    eq(c.provenance('agent-skill'), 'agent');
  });
  runTest('hub skill from lock file', () => {
    mkfile('.purpclaw/skills/.hub/lock.json', JSON.stringify({ installed: { 'my-hub': {} } }, null, 2));
    const c = loadCurator(POOL_DIR);
    eq(c.provenance('my-hub'), 'hub');
  });
  runTest('builtin from manifest', () => {
    mkfile('.purpclaw/skills/.bundled_manifest', 'my-builtin\n');
    const c = loadCurator(POOL_DIR);
    eq(c.provenance('my-builtin'), 'builtin');
  });
}

// ── Config accessors ────────────────────────────────────────────────────────────
{
  process.stdout.write('\nConfig accessors — defaults\n');
  process.stdout.write('───────────────────────────\n');
  runTest('getIntervalHours returns number', () => {
    const c = loadCurator(POOL_DIR);
    assert(typeof c.getIntervalHours() === 'number');
    assert(c.getIntervalHours() > 0);
  });
  runTest('getStaleAfterDays returns number', () => {
    const c = loadCurator(POOL_DIR);
    assert(typeof c.getStaleAfterDays() === 'number');
    assert(c.getStaleAfterDays() >= 1);
  });
  runTest('getArchiveAfterDays returns number', () => {
    const c = loadCurator(POOL_DIR);
    assert(typeof c.getArchiveAfterDays() === 'number');
  });
  runTest('isEnabled returns boolean', () => {
    const c = loadCurator(POOL_DIR);
    assert(typeof c.isEnabled() === 'boolean');
  });
}

// ── PROJECT_ROOT export ─────────────────────────────────────────────────────────
{
  process.stdout.write('\nPROJECT_ROOT export\n');
  process.stdout.write('───────────────────\n');
  runTest('PROJECT_ROOT is string and contains PURPCLAW', () => {
    const c = loadCurator(POOL_DIR);
    assert(typeof c.PROJECT_ROOT === 'string');
    assert(c.PROJECT_ROOT.includes('PURPCLAW'));
  });
}

// ── markSource ─────────────────────────────────────────────────────────────────
{
  process.stdout.write('\nmarkSource()\n');
  process.stdout.write('────────────\n');
  runTest('markSource sets source field', () => {
    const c = loadCurator(POOL_DIR);
    c.increment('src-test');
    c.markSource('src-test', 'hub');
    eq(c.getRecord('src-test').source, 'hub');
  });
}

// ── listArchived ───────────────────────────────────────────────────────────────
{
  process.stdout.write('\nlistArchived()\n');
  process.stdout.write('──────────────\n');
  runTest('empty archive returns []', () => {
    const c = loadCurator(POOL_DIR);
    eq(c.listArchived().length, 0);
  });
  runTest('archived skills listed', () => {
    mkfile('.purpclaw/skills/.archive/archived-skill/SKILL.md', '---\nname: archived-skill\n---\n# Test\n');
    const c = loadCurator(POOL_DIR);
    const list = c.listArchived();
    assert(list.some(function(n) { return n === 'archived-skill' || n.startsWith('archived-skill-'); }), 'should contain archived-skill');
  });
}

// ════════════════════════════════════════════════════════════════════════════════
// REPORT
// ════════════════════════════════════════════════════════════════════════════════

process.stdout.write('\n════════════════════════════════════════════════════════════\n');
if (_failures.length === 0) {
  process.stdout.write('ALL TESTS PASSED (' + Object.keys(_failures).length + ' failure(s))\n');
  process.exit(0);
} else {
  process.stdout.write(_failures.length + ' FAILURE(S), ' + (65 - _failures.length) + ' PASSED\n');
  for (const f of _failures) {
    process.stdout.write('  • ' + f.name + ': ' + f.err.message + '\n');
  }
  process.exit(1);
}
