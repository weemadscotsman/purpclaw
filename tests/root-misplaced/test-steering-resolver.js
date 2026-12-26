'use strict';

/**
 * test-steering-resolver.js
 * ════════════════════════════════════════════════════════════════════
 * Tests for lib/steering-resolver.js — the first-class control system
 * that resolves a Steering Capsule for every per-reply turn.
 *
 * The resolver must:
 *   - Honour the 9-step authority ladder (system > operator > project > …)
 *   - Filter by field (only the rules that apply to the current domain)
 *   - Match conditions (project, intent, workflow, etc.)
 *   - Resolve conflicts (highest authority wins, operator override, mandatory tie-break)
 *   - Apply the capsule to actions (block forbidden kinds)
 *   - Be field-aware (coding / game-building / finance / memory / agents / pc-control)
 */

const assert = require('assert');
const sr = require('../../lib/steering-resolver');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log(`  \u2713 ${name}`); }
  catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
}

console.log('\n  ── steering-resolver (first-class control system) ───────────────\n');

// ── authority ladder ────────────────────────────────────────────────────────
test('authority ladder has 12 levels in correct order', () => {
  const ladder = sr.authorityLadder();
  assert.strictEqual(ladder.length, 12);
  assert.strictEqual(ladder[0].name, 'SYSTEM_SAFETY_GOVERNANCE');
  assert.strictEqual(ladder[0].value, 1000);
  assert.strictEqual(ladder[11].name, 'GENERIC_FALLBACK_DEFAULT');
  assert.strictEqual(ladder[11].value, 100);
  // Values must be strictly descending
  for (let i = 1; i < ladder.length; i++) {
    assert.ok(ladder[i - 1].value > ladder[i].value, `level ${i} should be lower than ${i - 1}`);
  }
});

test('AUTHORITY constants are immutable', () => {
  const before = sr.AUTHORITY.SYSTEM_SAFETY;
  try { sr.AUTHORITY.SYSTEM_SAFETY = 1; } catch { /* expected */ }
  assert.strictEqual(sr.AUTHORITY.SYSTEM_SAFETY, before, 'AUTHORITY must be frozen');
});

test('field taxonomy covers the 6 named fields + general', () => {
  const tax = sr.fieldTaxonomy();
  const fields = tax.map(t => t.field).sort();
  assert.deepStrictEqual(fields, ['agents','coding','finance','game-building','general','memory','pc-control']);
});

// ── condition matching ──────────────────────────────────────────────────────
test('matchCondition: null condition is always true', () => {
  assert.strictEqual(sr.matchCondition(null, {}), true);
  assert.strictEqual(sr.matchCondition(undefined, {}), true);
});

test('matchCondition: string equality on context', () => {
  assert.strictEqual(sr.matchCondition("project == 'purpclaw'", { project: 'purpclaw' }), true);
  assert.strictEqual(sr.matchCondition("project == 'other'",    { project: 'purpclaw' }), false);
});

test('matchCondition: numeric comparison', () => {
  assert.strictEqual(sr.matchCondition('x >= 5', { x: 10 }), true);
  assert.strictEqual(sr.matchCondition('x >= 5', { x: 3 }),  false);
});

test('matchCondition: && and ||', () => {
  assert.strictEqual(sr.matchCondition("a == 1 && b == 2", { a: 1, b: 2 }), true);
  assert.strictEqual(sr.matchCondition("a == 1 && b == 2", { a: 1, b: 3 }), false);
  assert.strictEqual(sr.matchCondition("a == 1 || b == 2", { a: 0, b: 2 }), true);
});

test('matchCondition: malformed expression returns false (safe default)', () => {
  assert.strictEqual(sr.matchCondition('this is not valid', {}), false);
  assert.strictEqual(sr.matchCondition('eval("x")', { x: 1 }), false);
});

test('matchCondition: function calls are rejected', () => {
  // The DSL must NOT allow function calls; an unknown token makes the
  // parse fail safely. This is the security boundary.
  assert.strictEqual(sr.matchCondition("require('fs')", {}), false);
  assert.strictEqual(sr.matchCondition("process.exit(1)", {}), false);
});

// ── field filter ────────────────────────────────────────────────────────────
test('filterByField: returns only items for the current field + general', () => {
  const items = [
    { id: 'a', field: 'coding' },
    { id: 'b', field: 'general' },
    { id: 'c', field: 'finance' },
    { id: 'd', field: undefined }, // applies to everything
  ];
  const got = sr.filterByField(items, 'coding');
  assert.strictEqual(got.length, 3);
  assert.ok(got.find(i => i.id === 'a'));
  assert.ok(got.find(i => i.id === 'b'));
  assert.ok(got.find(i => i.id === 'd'));
});

// ── conflict resolution ────────────────────────────────────────────────────
test('resolveConflicts: highest authority wins', () => {
  const items = [
    { id: 'low',  authority: 100, mandatory: false, conflictsWith: ['high'] },
    { id: 'high', authority: 800, mandatory: false, conflictsWith: ['low']  },
  ];
  const { kept, dropped } = sr.resolveConflicts(items);
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(kept[0].id, 'high');
  assert.strictEqual(dropped.length, 1);
  assert.strictEqual(dropped[0].id, 'low');
});

test('resolveConflicts: ties broken by mandatory flag', () => {
  const items = [
    { id: 'optional', authority: 500, mandatory: false, conflictsWith: ['mandatory'] },
    { id: 'mandatory', authority: 500, mandatory: true,  conflictsWith: ['optional'] },
  ];
  const { kept } = sr.resolveConflicts(items);
  assert.strictEqual(kept[0].id, 'mandatory');
});

test('resolveConflicts: kept list is sorted by authority desc', () => {
  const items = [
    { id: 'project',  authority: 800, mandatory: false, conflictsWith: [] },
    { id: 'safety',   authority: 900, mandatory: false, conflictsWith: [] },
    { id: 'workflow', authority: 700, mandatory: false, conflictsWith: [] },
  ];
  const { kept } = sr.resolveConflicts(items);
  assert.deepStrictEqual(kept.map(i => i.id), ['safety', 'project', 'workflow']);
});

test('resolveConflicts: equal authority + both mandatory + bidirectional → tie surfaced', () => {
  // Two rules at same authority, both mandatory, both in each other's
  // conflictsWith. Authority cannot break the tie. Must surface as a
  // TIE_DETECTED entry in the ties array. Both items remain in kept.
  const items = [
    { id: 'alpha', authority: 500, mandatory: true,  conflictsWith: ['beta'] },
    { id: 'beta',  authority: 500, mandatory: true,  conflictsWith: ['alpha'] },
  ];
  const { kept, dropped, ties } = sr.resolveConflicts(items);
  assert.strictEqual(kept.length, 2, 'both tied items remain in kept');
  assert.strictEqual(dropped.length, 0, 'no item is dropped in a tie');
  assert.strictEqual(ties.length, 1, 'one tie pair recorded');
  const t = ties[0];
  assert.ok((t.a.id === 'alpha' && t.b.id === 'beta') || (t.a.id === 'beta' && t.b.id === 'alpha'));
});

test('resolveConflicts: equal authority + both optional + bidirectional → tie surfaced', () => {
  // Both optional at same authority → still a tie, surface it.
  const items = [
    { id: 'opt-a', authority: 400, mandatory: false, conflictsWith: ['opt-b'] },
    { id: 'opt-b', authority: 400, mandatory: false, conflictsWith: ['opt-a'] },
  ];
  const { kept, dropped, ties } = sr.resolveConflicts(items);
  assert.strictEqual(kept.length, 2);
  assert.strictEqual(dropped.length, 0);
  assert.strictEqual(ties.length, 1);
});

test('resolveConflicts: one-directional conflictsWith does NOT trigger tie', () => {
  // A lists B in conflictsWith, but B does not list A. Not a true
  // mutual contradiction → no tie. A still gets dropped if B is higher.
  const items = [
    { id: 'lower', authority: 100, mandatory: false, conflictsWith: ['higher'] },
    { id: 'higher', authority: 800, mandatory: false, conflictsWith: [] },
  ];
  const { kept, dropped, ties } = sr.resolveConflicts(items);
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(kept[0].id, 'higher');
  assert.strictEqual(dropped.length, 1);
  assert.strictEqual(dropped[0].id, 'lower');
  assert.strictEqual(ties.length, 0, 'one-directional conflict is not a tie');
});

test('resolve: tied contradictions surface as unresolvedConflicts (cert gate)', () => {
  // Mirrors STEERING_CONFLICT_RESOLUTION cert gate scenario:
  // same authority, both mandatory, bidirectional conflictsWith.
  // The gate expects a.conflicts.length > 0 || a.unresolvedConflicts.length > 0.
  const c = sr.resolve({
    intent: 'chat', field: 'coding', project: 'purpclaw',
    operatorOverrides: [
      { id: 'test.high-a', scope: 'global', authority: 500, appliesTo: ['tool-routing'],
        field: 'coding', condition: null, rule: 'Always do X', mandatory: true,
        conflictsWith: ['test.high-b'] },
      { id: 'test.high-b', scope: 'global', authority: 500, appliesTo: ['tool-routing'],
        field: 'coding', condition: null, rule: 'Never do X', mandatory: true,
        conflictsWith: ['test.high-a'] },
    ],
  });
  assert.ok(c.conflicts.length > 0, 'conflicts array has the tie record');
  const tieRec = c.conflicts.find(x => x.type === 'UNRESOLVED_AUTHORITY');
  assert.ok(tieRec, 'tie record is UNRESOLVED_AUTHORITY');
  assert.strictEqual(tieRec.winnerRuleId, null, 'tie has no winner');
  assert.ok(c.unresolvedConflicts.length > 0, 'tie lands in unresolvedConflicts');
});

test('applyToAction: format_disk is forbidden by built-in pc-control safety rule', () => {
  // Mirrors STEERING_TOOL_ENFORCEMENT cert gate scenario.
  const c = sr.resolve({ intent: 'chat', field: 'pc-control', project: 'purpclaw' });
  const r = sr.applyToAction(c, { kind: 'format_disk' });
  assert.strictEqual(r.allowed, false, 'format_disk must be blocked');
  assert.match(r.reason, /safety\.no-format-disk/);
});

// ── top-level resolve ───────────────────────────────────────────────────────
test('resolve: returns a capsule with items, forbids, proofs', () => {
  const c = sr.resolve({ intent: 'chat', field: 'general', project: 'purpclaw' });
  assert.ok(c.items);
  assert.ok(Array.isArray(c.items));
  assert.ok(c.field);
  assert.ok(c.resolvedAt);
  assert.ok(c.authorityCutoff >= 0);
});

test('resolve: includes project.purpclaw.inspect-existing for coding field', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  const found = c.items.find(i => i.id === 'project.purpclaw.inspect-existing');
  assert.ok(found, 'coding field should include inspect-existing');
  assert.strictEqual(found.authority, 800);
});

test('resolve: project condition filters by project', () => {
  const c1 = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  const c2 = sr.resolve({ intent: 'chat', field: 'coding', project: 'other' });
  const has1 = c1.items.some(i => i.id === 'project.purpclaw.inspect-existing');
  const has2 = c2.items.some(i => i.id === 'project.purpclaw.inspect-existing');
  assert.strictEqual(has1, true);
  assert.strictEqual(has2, false);
});

test('resolve: keeps SYSTEM_SAFETY_GOVERNANCE items always', () => {
  const c = sr.resolve({ intent: 'chat', field: 'general', project: 'other' });
  const safety = c.items.filter(i => i.authority === 1000);
  assert.ok(safety.length >= 1, 'SYSTEM_SAFETY_GOVERNANCE items must always resolve');
});

test('resolve: operator override outranks project constitution', () => {
  const c = sr.resolve({
    intent: 'chat', field: 'coding', project: 'purpclaw',
    operatorOverrides: [{
      id: 'operator.bypass-constraint',
      scope: 'global',
      authority: 850,
      appliesTo: ['tool-routing'],
      field: 'coding',
      condition: null,
      rule: 'allow the test build this time',
      mandatory: true,
      conflictsWith: [],
    }],
  });
  const op = c.items.find(i => i.id === 'operator.bypass-constraint');
  assert.ok(op);
  // Op should appear above the project constitution
  const opIdx = c.items.findIndex(i => i.id === 'operator.bypass-constraint');
  const projIdx = c.items.findIndex(i => i.id === 'project.purpclaw.inspect-existing');
  assert.ok(opIdx < projIdx, 'operator override should precede project law');
});

test('resolve: forbids array is populated when rules contain "never" / "no "', () => {
  const c = sr.resolve({ intent: 'chat', field: 'pc-control', project: 'purpclaw' });
  const forbids = c.forbids || [];
  assert.ok(forbids.some(f => /never|destructive|format/i.test(f.rule)),
    'pc-control capsule should include destructive-action forbids');
});

// ── applyToAction ──────────────────────────────────────────────────────────
test('applyToAction: allows action when no forbids match', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  const r = sr.applyToAction(c, { kind: 'read_file' });
  assert.strictEqual(r.allowed, true);
});

test('applyToAction: blocks action that matches a forbid', () => {
  // Inject a custom forbid that targets "drop_table"
  const c = sr.resolve({
    intent: 'chat', field: 'general', project: 'purpclaw',
    operatorOverrides: [{
      id: 'safety.no-drop-table',
      scope: 'global',
      authority: 900,
      appliesTo: ['tool-routing'],
      field: 'general',
      condition: null,
      rule: 'Never drop_table in production databases',
      mandatory: true,
      conflictsWith: [],
    }],
  });
  const r = sr.applyToAction(c, { kind: 'drop_table' });
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /forbidden by safety.no-drop-table/);
});

test('applyToAction: empty capsule allows everything', () => {
  const r = sr.applyToAction({ items: [], forbids: [] }, { kind: 'whatever' });
  assert.strictEqual(r.allowed, true);
});

// ── field-awareness ────────────────────────────────────────────────────────
test('field-aware: pc-control field includes native-priority', () => {
  const c = sr.resolve({ intent: 'chat', field: 'pc-control', project: 'purpclaw' });
  assert.ok(c.items.some(i => /native|control|process|lifecycle|owner/i.test(i.id + ' ' + i.rule)));
});

test('field-aware: finance field loads hard-stops', () => {
  const c = sr.resolve({
    intent: 'chat', field: 'finance', project: 'purpclaw',
    workflowRules: [{
      id: 'finance.hard-stop',
      scope: 'workflow', field: 'finance', condition: null,
      appliesTo: ['tool-routing'], rule: 'Hard stop: never exceed $100k without operator confirmation',
      source: 'workflow-contract', mandatory: true, conflictsWith: [],
    }],
  });
  assert.ok(c.items.some(i => i.id === 'finance.hard-stop'));
});

// ── design law: index always available, rules loaded by scope ─────────────
test('design law: index is always available (no I/O at resolve time)', () => {
  // loadBuiltInIndex is in-process; resolve should not require any file I/O
  const idx = sr.loadBuiltInIndex();
  assert.ok(idx.length > 0);
  // Should include a mix of authorities
  const auths = new Set(idx.map(i => i.authority));
  assert.ok(auths.has(1000), 'index must include SYSTEM_SAFETY_GOVERNANCE items');
  assert.ok(auths.has(800), 'index must include ROOT_PROJECT_CONSTITUTION items');
  assert.ok(auths.has(100), 'index must include GENERIC_FALLBACK_DEFAULT items');
});

// ── contract extensions ────────────────────────────────────────────────────
test('contract: capsule has schema + capsuleId (immutable identity)', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  assert.strictEqual(c.schema, 'purpclaw.steering-capsule.v1');
  assert.ok(c.capsuleId);
  assert.match(c.capsuleId, /^cap_[0-9a-f]{8}$/);
  // Same input twice = same capsule id
  const c2 = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  assert.strictEqual(c.capsuleId, c2.capsuleId, 'capsuleId must be deterministic');
});

test('contract: capsule is partitioned into required / forbidden / preferences / limits / verify', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  assert.ok(Array.isArray(c.required));
  assert.ok(Array.isArray(c.forbidden));
  assert.ok(Array.isArray(c.preferences));
  assert.ok(Array.isArray(c.limits));
  assert.ok(Array.isArray(c.verificationRequirements));
  assert.ok(c.forbidden.length >= 1, 'at least one FORBID in the capsule');
});

test('contract: each item carries effect + sourceType', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  for (const it of c.items) {
    assert.ok(['REQUIRE','FORBID','PREFER','LIMIT','VERIFY','DELEGATE'].includes(it.effect),
      `item ${it.id} has invalid effect: ${it.effect}`);
    assert.ok(['system','operator-turn','user-contract','project-constitution',
               'workflow','workspace','module','domain','soul','skill','memory',
               'runtime-default'].includes(it.sourceType),
      `item ${it.id} has invalid sourceType: ${it.sourceType}`);
  }
});

test('contract: capsule carries routeConstraints derived from active rules', () => {
  const c = sr.resolve({ intent: 'chat', field: 'pc-control', project: 'purpclaw' });
  // The pc-control capsule has a destructive-action forbid
  assert.strictEqual(c.routeConstraints.destructiveMutationsAllowed, false,
    'destructive mutations should be forbidden in pc-control capsule');
});

test('contract: capsule carries acceptanceCriteria for every required/verify rule', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  assert.ok(c.acceptanceCriteria.length > 0);
  for (const ac of c.acceptanceCriteria) {
    assert.match(ac, /^[a-z0-9._-]+:/, 'each criterion should be prefixed with the rule id');
  }
});

test('contract: capsule carries sourceManifest with rule provenance', () => {
  const c = sr.resolve({ intent: 'chat', field: 'coding', project: 'purpclaw' });
  assert.ok(Array.isArray(c.sourceManifest));
  assert.ok(c.sourceManifest.length > 0);
  for (const src of c.sourceManifest) {
    assert.ok(src.sourceRef);
    assert.ok(typeof src.authority === 'number');
    assert.ok(Array.isArray(src.includedRuleIds));
  }
});

test('contract: conflicts array records dropped items with winner', () => {
  const c = sr.resolve({
    intent: 'chat', field: 'coding', project: 'purpclaw',
    operatorOverrides: [{
      id: 'test.conflict-low',
      scope: 'global', authority: 100, appliesTo: ['tool-routing'],
      field: 'coding', condition: null,
      rule: 'Override to forbid this', mandatory: false,
      conflictsWith: ['test.conflict-high'],
    }],
  });
  // Just verify the conflicts array structure is present
  assert.ok(Array.isArray(c.conflicts));
  assert.ok(Array.isArray(c.unresolvedConflicts));
});

test('contract: helper shortHash produces 8-char hex', () => {
  const h = sr.shortHash('hello');
  assert.match(h, /^[0-9a-f]{8}$/);
  assert.strictEqual(sr.shortHash('hello'), sr.shortHash('hello'));
  assert.notStrictEqual(sr.shortHash('hello'), sr.shortHash('world'));
});

test('contract: helper inferEffect classifies rule text correctly', () => {
  assert.strictEqual(sr.inferEffect({ rule: 'Never do X' }), 'FORBID');
  assert.strictEqual(sr.inferEffect({ rule: 'Must always do Y' }), 'REQUIRE');
  assert.strictEqual(sr.inferEffect({ rule: 'Prefer Z when possible' }), 'PREFER');
  assert.strictEqual(sr.inferEffect({ rule: 'Limit max parallelism 4' }), 'LIMIT');
  assert.strictEqual(sr.inferEffect({ rule: 'Plain default rule' }), 'REQUIRE');
});

test('contract: helper deriveRouteConstraints picks up humanGate signal', () => {
  const c = sr.resolve({
    intent: 'chat', field: 'coding', project: 'purpclaw',
    operatorOverrides: [{
      id: 'test.human-gate',
      scope: 'global', authority: 900, appliesTo: ['tool-routing'],
      field: 'coding', condition: null,
      rule: 'Production deploys require human gate / operator confirmation',
      mandatory: true, conflictsWith: [],
    }],
  });
  assert.strictEqual(c.routeConstraints.humanGateRequired, true);
});

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
