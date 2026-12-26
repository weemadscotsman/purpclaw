'use strict';

/**
 * test-team-roster.js
 * ════════════════════════════════════════════════════════════════
 * Tests for the PurpClaw Team Roster — persistent role identity.
 *
 * Stolen from MiniMax's "Agent Teams with stable role identity" (2026-08).
 *
 * Run: `node test-team-roster.js` — exits 0 on all pass, 1 on any fail.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const {
  TeamRoster,
  TeamRosterError,
  ROSTER_SCHEMA,
  ROSTER_VERSION,
  HISTORY_CAP,
  VALID_ROLES,
  defaultRosterPath,
  validateRoster,
  validateRoleEntry,
  emptyRoster,
} = require('../../lib/team-roster');

const { TeamFormation, formPersistentTeam } = require('../../lib/team-formation');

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
  console.log('── Team Roster — Schema & constants ────────────────');

  test('ROSTER_SCHEMA is "purpclaw-team-roster/v1"', () => {
    assert.strictEqual(ROSTER_SCHEMA, 'purpclaw-team-roster/v1');
  });

  test('ROSTER_VERSION is 1', () => {
    assert.strictEqual(ROSTER_VERSION, 1);
  });

  test('VALID_ROLES has exactly the 4 division-mapped roles', () => {
    assert.deepStrictEqual([...VALID_ROLES].sort(), ['executor', 'lead', 'reviewer', 'supporter']);
  });

  test('HISTORY_CAP is a positive integer (50 default)', () => {
    assert.ok(Number.isInteger(HISTORY_CAP));
    assert.ok(HISTORY_CAP > 0);
  });

  test('defaultRosterPath() returns a path ending in team-roster.json', () => {
    const p = defaultRosterPath();
    assert.ok(p.endsWith('team-roster.json'), `got ${p}`);
  });

  test('defaultRosterPath(root) puts the file under the supplied root', () => {
    const p = defaultRosterPath('C:/foo/bar');
    assert.ok(p.startsWith('C:/foo/bar') || p.startsWith('C:\\foo\\bar'));
    assert.ok(p.endsWith('team-roster.json'));
  });

  test('emptyRoster() has all 4 role slots initialised to null + empty history', () => {
    const r = emptyRoster();
    assert.strictEqual(r.schema, ROSTER_SCHEMA);
    assert.strictEqual(r.version, ROSTER_VERSION);
    assert.deepStrictEqual(r.activeRoles, {
      lead: null, executor: null, reviewer: null, supporter: null,
    });
    assert.deepStrictEqual(r.history, []);
  });

  test('validateRoster: accepts emptyRoster()', () => {
    assert.doesNotThrow(() => validateRoster(emptyRoster()));
  });

  test('validateRoster: rejects wrong schema', () => {
    const r = emptyRoster();
    r.schema = 'wrong';
    assert.throws(() => validateRoster(r), /roster.schema/);
  });

  test('validateRoster: rejects missing role slot', () => {
    const r = emptyRoster();
    delete r.activeRoles.lead;
    assert.throws(() => validateRoster(r), /missing role/);
  });

  test('validateRoster: rejects entry with empty soulId', () => {
    const r = emptyRoster();
    r.activeRoles.lead = { soulId: '', name: 'X', since: 0 };
    assert.throws(() => validateRoster(r), /soulId/);
  });

  test('validateRoleEntry: rejects non-object', () => {
    assert.throws(() => validateRoleEntry('lead', null), /not an object/);
  });

  console.log('\n── Team Roster — On-disk lifecycle ─────────────────');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-roster-'));
  try {
    const rosterPath = path.join(tmpRoot, 'team-roster.json');

    test('exists() returns false before any save', () => {
      const r = new TeamRoster({ path: rosterPath });
      assert.strictEqual(r.exists(), false);
    });

    test('save() creates the parent dir and writes the file', () => {
      const nestedPath = path.join(tmpRoot, 'sub', 'sub2', 'team-roster.json');
      const r = new TeamRoster({ path: nestedPath });
      r.save();
      assert.ok(fs.existsSync(nestedPath));
    });

    test('load() returns an empty roster when the file is missing', () => {
      const r = new TeamRoster({ path: rosterPath });
      r.load();
      assert.strictEqual(r.exists(), false);
      assert.strictEqual(r.activeRoles.lead, null);
      assert.deepStrictEqual(r.history, []);
    });

    test('save() + load() round-trips an empty roster', () => {
      const r = new TeamRoster({ path: rosterPath });
      r.save();
      const r2 = new TeamRoster({ path: rosterPath });
      r2.load();
      assert.deepStrictEqual(r2.activeRoles, r.activeRoles);
    });

    test('save() + load() round-trips a populated roster', () => {
      const p = path.join(tmpRoot, 'roundtrip-populated.json');
      const r = new TeamRoster({ path: p });
      r.applyFormation({
        task: 'test 1',
        formation: {
          lead: { id: 'owl', name: 'Owl' },
          executor: { id: 'crane', name: 'Crane' },
        },
      });
      r.save();
      const r2 = new TeamRoster({ path: p });
      r2.load();
      assert.strictEqual(r2.activeRoles.lead.soulId, 'owl');
      assert.strictEqual(r2.activeRoles.executor.soulId, 'crane');
      assert.strictEqual(r2.activeRoles.reviewer, null);
      assert.strictEqual(r2.activeRoles.supporter, null);
    });

    console.log('\n── Team Roster — applyFormation + hydrate ─────────');

    test('applyFormation: writes filled slots, leaves empty slots null', () => {
      const p = path.join(tmpRoot, 'apply-empty-slots.json');
      const r = new TeamRoster({ path: p });
      r.load();
      r.applyFormation({
        task: 'audit pipeline',
        formation: {
          lead: { id: 'owl', name: 'Owl' },
          // executor, reviewer, supporter not filled
        },
      });
      assert.strictEqual(r.activeRoles.lead.soulId, 'owl');
      assert.strictEqual(r.activeRoles.executor, null);
      assert.strictEqual(r.activeRoles.reviewer, null);
      assert.strictEqual(r.activeRoles.supporter, null);
    });

    test('applyFormation: appends to history with task + members + replaced', () => {
      const p = path.join(tmpRoot, 'apply-history.json');
      const r = new TeamRoster({ path: p });
      r.load();
      r.applyFormation({
        task: 'task A',
        formation: { lead: { id: 'owl', name: 'Owl' } },
      });
      r.applyFormation({
        task: 'task B',
        formation: { lead: { id: 'crane', name: 'Crane' } },
      });
      assert.strictEqual(r.history.length, 2);
      assert.strictEqual(r.history[0].task, 'task A');
      assert.strictEqual(r.history[1].task, 'task B');
      assert.strictEqual(r.history[1].replaced.length, 1);
      assert.strictEqual(r.history[1].replaced[0].from, 'owl');
      assert.strictEqual(r.history[1].replaced[0].to, 'crane');
    });

    test('applyFormation: history is capped at HISTORY_CAP entries', () => {
      const p = path.join(tmpRoot, 'apply-cap.json');
      const r = new TeamRoster({ path: p });
      r.load();
      const overshoot = HISTORY_CAP + 5;
      for (let i = 0; i < overshoot; i++) {
        r.applyFormation({
          task: 'task ' + i,
          formation: { lead: { id: 'soul-' + i, name: 'Soul ' + i } },
        });
      }
      assert.strictEqual(r.history.length, HISTORY_CAP);
      // The oldest entries (0..4) should be gone; the newest (5..overshoot-1) remain.
      assert.strictEqual(r.history[0].task, 'task 5');
      assert.strictEqual(r.history[HISTORY_CAP - 1].task, `task ${overshoot - 1}`);
    });

    test('applyFormation: marks dirty=true', () => {
      const p = path.join(tmpRoot, 'apply-dirty.json');
      const r = new TeamRoster({ path: p });
      r.load();
      assert.strictEqual(r.dirty, false);
      r.applyFormation({ task: 'x', formation: {} });
      assert.strictEqual(r.dirty, true);
    });

    test('applyFormation: refuses non-object input', () => {
      const p = path.join(tmpRoot, 'apply-bad-input.json');
      const r = new TeamRoster({ path: p });
      assert.throws(() => r.applyFormation(null), /team must be an object/);
    });

    test('hydrate() returns { role: soulId | null } for all 4 roles', () => {
      const p = path.join(tmpRoot, 'hydrate.json');
      const r = new TeamRoster({ path: p });
      r.load();
      r.applyFormation({
        task: 't',
        formation: {
          lead: { id: 'a', name: 'A' },
          executor: { id: 'b', name: 'B' },
        },
      });
      const h = r.hydrate();
      assert.strictEqual(h.lead, 'a');
      assert.strictEqual(h.executor, 'b');
      assert.strictEqual(h.reviewer, null);
      assert.strictEqual(h.supporter, null);
    });

    test('summary() exposes path, updatedAt, filledSlots, historySize', () => {
      const p = path.join(tmpRoot, 'summary.json');
      const r = new TeamRoster({ path: p });
      r.load();
      r.applyFormation({ task: 't', formation: { lead: { id: 'a', name: 'A' } } });
      const s = r.summary();
      assert.strictEqual(s.path, p);
      assert.strictEqual(s.filledSlots, 1);
      assert.strictEqual(s.totalSlots, 4);
      assert.strictEqual(s.historySize, 1);
      assert.strictEqual(s.historyCap, HISTORY_CAP);
    });

    test('clear() wipes activeRoles + history and marks dirty', () => {
      const p = path.join(tmpRoot, 'clear.json');
      const r = new TeamRoster({ path: p });
      r.load();
      r.applyFormation({ task: 't', formation: { lead: { id: 'a', name: 'A' } } });
      r.clear();
      assert.deepStrictEqual(r.activeRoles, { lead: null, executor: null, reviewer: null, supporter: null });
      assert.deepStrictEqual(r.history, []);
      assert.strictEqual(r.dirty, true);
    });

    console.log('\n── Team Roster — formPersistentTeam integration ────');

    await testAsync('formPersistentTeam: writes formation to disk + returns summary', async () => {
      const p = path.join(tmpRoot, 'form-persist-1.json');
      const tf = new TeamFormation();
      const r = new TeamRoster({ path: p });
      r.load();
      const out = formPersistentTeam('build a security audit pipeline', { teamFormation: tf, roster: r, teamSize: 4 });
      assert.ok(out.formation);
      // The teamFormation result has the formation nested under .formation
      assert.ok(out.formation.formation.lead, 'expected formation.formation.lead to be set');
      assert.ok(out.roster);
      assert.ok(out.roster.filledSlots >= 1);
      // File should now exist on disk.
      assert.ok(r.exists());
    });

    await testAsync('formPersistentTeam: a second call preserves role identity when scorer matches', async () => {
      const freshPath = path.join(tmpRoot, 'roster-persist.json');
      const tf = new TeamFormation();
      // First call: should fill all 4 roles.
      const r1 = new TeamRoster({ path: freshPath });
      r1.load();
      const first = formPersistentTeam('build a security audit pipeline', { teamFormation: tf, roster: r1, teamSize: 4 });
      const firstLead = first.formation.formation.lead.id;
      // Second call (same task): the same soul should still be the lead (deterministic scoring).
      const r2 = new TeamRoster({ path: freshPath });
      r2.load();
      const second = formPersistentTeam('build a security audit pipeline', { teamFormation: tf, roster: r2, teamSize: 4 });
      assert.strictEqual(second.formation.formation.lead.id, firstLead, 'role identity preserved across formations');
    });

    await testAsync('formPersistentTeam: priorRoles is exposed in the formation result', async () => {
      const freshPath = path.join(tmpRoot, 'roster-prior.json');
      const tf = new TeamFormation();
      const r = new TeamRoster({ path: freshPath });
      r.load();
      const out = formPersistentTeam('design a marketing campaign', { teamFormation: tf, roster: r, teamSize: 3 });
      assert.ok(out.formation.priorRoles);
      assert.ok('lead' in out.formation.priorRoles);
    });

  } finally {
    // Best-effort cleanup of tmp roster file(s).
    try {
      for (const e of fs.readdirSync(tmpRoot)) {
        try {
          const p = path.join(tmpRoot, e);
          const stat = fs.statSync(p);
          if (stat.isFile()) fs.unlinkSync(p);
        } catch {}
      }
      // Walk and remove the sub/sub2 dir we created in the nested test.
      const nested = path.join(tmpRoot, 'sub');
      if (fs.existsSync(nested)) {
        try {
          for (const e of fs.readdirSync(nested)) {
            try { fs.unlinkSync(path.join(nested, e)); } catch {}
          }
          try { fs.rmdirSync(nested); } catch {}
        } catch {}
      }
      try { fs.rmdirSync(tmpRoot); } catch {}
    } catch {}
  }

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
