'use strict';

/**
 * test-skill-graph.js
 * ════════════════════════════════════════════════════════════════════
 * Tests for the PurpClaw Hierarchical Skills graph (typed-edge composition).
 *
 * Stolen from MiniMax's "Hierarchical Skills (composable + chainable)" — 2026-08.
 *
 * Run: `node test-skill-graph.js` — exits 0 on all pass, 1 on fail.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const {
  SkillGraph,
  SkillGraphError,
  validateSkillShape,
  loadSeedCatalog,
} = require('../../lib/evolution/skill-graph');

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

async function main() {
  console.log('── Skill Graph — Construction & validation ────────');

  test('empty graph: size 0, list empty', () => {
    const g = new SkillGraph();
    assert.strictEqual(g.size, 0);
    assert.deepStrictEqual(g.list(), []);
  });

  test('addSkill: registers a valid skill', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', name: 'A', requires: [], produces: ['x'] });
    assert.strictEqual(g.size, 1);
    assert.strictEqual(g.get('a').id, 'a');
  });

  test('addSkill: rejects duplicate id', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: [], produces: [] });
    assert.throws(() => g.addSkill({ id: 'a', requires: [], produces: [] }), /duplicate/);
  });

  test('addSkill: rejects self-require', () => {
    const g = new SkillGraph();
    assert.throws(
      () => g.addSkill({ id: 'loop', requires: ['loop'], produces: [] }),
      /requires itself/
    );
  });

  test('addSkill: rejects self-produce', () => {
    const g = new SkillGraph();
    assert.throws(
      () => g.addSkill({ id: 'loop', requires: [], produces: ['loop'] }),
      /produces itself/
    );
  });

  test('addSkill: rejects non-string id', () => {
    const g = new SkillGraph();
    assert.throws(() => g.addSkill({ id: '', requires: [], produces: [] }), /non-empty/);
  });

  test('addSkill: rejects non-array requires', () => {
    const g = new SkillGraph();
    assert.throws(() => g.addSkill({ id: 'a', requires: 'nope', produces: [] }), /requires must be/);
  });

  test('addSkills: bulk add with mixed valid/invalid stops at first bad', () => {
    const g = new SkillGraph();
    assert.throws(() => g.addSkills([
      { id: 'a', requires: [], produces: [] },
      { id: 'a', requires: [], produces: [] }, // duplicate
    ]), /duplicate/);
  });

  test('findProducer: returns the skill that produces a given output', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'lint', requires: [], produces: ['lint_passed'] });
    assert.strictEqual(g.findProducer('lint_passed').id, 'lint');
    assert.strictEqual(g.findProducer('does_not_exist'), undefined);
  });

  console.log('\n── Skill Graph — Topo plan ──────────────────────────');

  test('plan: a single skill with no requires returns [self]', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'alone', requires: [], produces: [] });
    assert.deepStrictEqual(g.plan('alone'), ['alone']);
  });

  test('plan: linear chain (a -> b -> c) returns [a, b, c] for c', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: [], produces: ['pa'] });
    g.addSkill({ id: 'b', requires: ['a'], produces: ['pb'] });
    g.addSkill({ id: 'c', requires: ['b'], produces: ['pc'] });
    assert.deepStrictEqual(g.plan('c'), ['a', 'b', 'c']);
  });

  test('plan: data dependencies (output of one feeds the next)', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'setup', requires: [], produces: ['repo_ready'] });
    g.addSkill({ id: 'install', requires: ['repo_ready'], produces: ['deps_ready'] });
    g.addSkill({ id: 'lint', requires: ['repo_ready'], produces: ['lint_passed'] });
    g.addSkill({ id: 'tests', requires: ['deps_ready', 'lint_passed'], produces: ['tests_passed'] });
    const chain = g.plan('tests');
    assert.deepStrictEqual(chain, ['setup', 'install', 'lint', 'tests']);
  });

  test('plan: diamond (two paths converge) executes each skill once', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'root', requires: [], produces: ['r'] });
    g.addSkill({ id: 'left', requires: ['r'], produces: ['l'] });
    g.addSkill({ id: 'right', requires: ['r'], produces: ['rr'] });
    g.addSkill({ id: 'merge', requires: ['l', 'rr'], produces: ['m'] });
    const chain = g.plan('merge');
    // root must come first; left and right can be in any order, but each
    // exactly once; merge last.
    assert.strictEqual(chain.length, 4);
    assert.deepStrictEqual([...chain].sort(), ['left', 'merge', 'right', 'root']);
    assert.strictEqual(chain[0], 'root');
    assert.strictEqual(chain[chain.length - 1], 'merge');
  });

  test('plan: target not in graph throws', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: [], produces: [] });
    assert.throws(() => g.plan('missing'), /not in graph/);
  });

  test('plan: unresolvable requirement throws with the missing name', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: ['nonexistent_thing'], produces: [] });
    assert.throws(() => g.plan('a'), /unresolvable requirement.*nonexistent_thing/);
  });

  test('plan: data dependency resolved via findProducer', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'build', requires: [], produces: ['build_artifact'] });
    g.addSkill({ id: 'test', requires: ['build_artifact'], produces: [] });
    const chain = g.plan('test');
    assert.deepStrictEqual(chain, ['build', 'test']);
  });

  console.log('\n── Skill Graph — Cycle detection ──────────────────────');

  test('validate: detects direct cycle a -> b -> a', () => {
    const g = new SkillGraph();
    // Build a cycle by id references (a requires b, b requires a).
    g.addSkill({ id: 'a', requires: ['b'], produces: [] });
    g.addSkill({ id: 'b', requires: ['a'], produces: [] });
    // The constructor catches the first self-loop, so this is a real
    // cycle through id references. Should throw on plan or fail validate.
    const v = g.validate();
    assert.strictEqual(v.ok, false);
    assert.ok(v.cycles.length > 0, `expected at least one cycle, got ${v.cycles.length}`);
  });

  test('validate: data-dependency cycle (a produces x, b requires x, b produces y, a requires y)', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: ['y'], produces: ['x'] });
    g.addSkill({ id: 'b', requires: ['x'], produces: ['y'] });
    const v = g.validate();
    assert.strictEqual(v.ok, false);
    assert.ok(v.cycles.length > 0);
  });

  test('validate: acyclic graph returns ok', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: [], produces: ['x'] });
    g.addSkill({ id: 'b', requires: ['x'], produces: [] });
    const v = g.validate();
    assert.strictEqual(v.ok, true);
    assert.deepStrictEqual(v.cycles, []);
    assert.deepStrictEqual(v.missing, []);
  });

  test('validate: missing requirement reported', () => {
    const g = new SkillGraph();
    g.addSkill({ id: 'a', requires: ['nowhere'], produces: [] });
    const v = g.validate();
    assert.strictEqual(v.ok, false);
    assert.deepStrictEqual(v.missing, [['a', 'nowhere']]);
  });

  console.log('\n── Skill Graph — Serialization round-trip ────────────');

  test('serialize + loadJSON round-trips a small graph', () => {
    const g1 = new SkillGraph();
    g1.addSkill({ id: 'a', name: 'A', requires: [], produces: ['x'] });
    g1.addSkill({ id: 'b', name: 'B', requires: ['x'], produces: ['y'] });
    const json = g1.serialize();
    assert.strictEqual(json.schema, 'purpclaw-skill-graph/v1');
    assert.strictEqual(json.version, 1);
    assert.strictEqual(json.skills.length, 2);
    const g2 = SkillGraph.loadJSON(json);
    assert.strictEqual(g2.size, 2);
    assert.deepStrictEqual(g2.plan('b'), ['a', 'b']);
  });

  test('loadJSON: rejects wrong schema', () => {
    assert.throws(() => SkillGraph.loadJSON({ schema: 'wrong', version: 1, skills: [] }), /schema/);
  });

  test('loadJSON: rejects non-array skills', () => {
    assert.throws(() => SkillGraph.loadJSON({ schema: 'purpclaw-skill-graph/v1', version: 1, skills: 'nope' }), /skills must be an array/);
  });

  console.log('\n── Skill Graph — Real seed catalog ──────────────────');

  test('seed catalog loads with 7 skills', () => {
    const g = loadSeedCatalog();
    assert.ok(g, 'seed catalog should load');
    assert.strictEqual(g.size, 7);
  });

  test('seed catalog: plan(publish_release) returns full chain', () => {
    const g = loadSeedCatalog();
    const chain = g.plan('publish_release');
    assert.ok(chain.length >= 7);
    assert.strictEqual(chain[0], 'setup_repo');
    assert.strictEqual(chain[chain.length - 1], 'publish_release');
    // setup must come before install + lint (both depend on repo_ready).
    assert.ok(chain.indexOf('setup_repo') < chain.indexOf('install_deps'));
    assert.ok(chain.indexOf('setup_repo') < chain.indexOf('lint_code'));
    // install + lint must come before run_tests.
    assert.ok(chain.indexOf('install_deps') < chain.indexOf('run_tests'));
    assert.ok(chain.indexOf('lint_code') < chain.indexOf('run_tests'));
    // run_tests + type_check must come before build_release.
    assert.ok(chain.indexOf('run_tests') < chain.indexOf('build_release'));
    assert.ok(chain.indexOf('type_check') < chain.indexOf('build_release'));
  });

  test('seed catalog: validate() is ok', () => {
    const g = loadSeedCatalog();
    const v = g.validate();
    assert.strictEqual(v.ok, true);
    assert.deepStrictEqual(v.cycles, []);
    assert.deepStrictEqual(v.missing, []);
  });

  test('seed catalog: plan(build_release) ends with build_release, omits publish_release', () => {
    const g = loadSeedCatalog();
    const chain = g.plan('build_release');
    assert.strictEqual(chain[chain.length - 1], 'build_release');
    assert.ok(!chain.includes('publish_release'));
  });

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
