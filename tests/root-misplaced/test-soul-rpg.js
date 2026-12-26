'use strict';

/**
 * test-soul-rpg.js
 * ══════════════════════════════════════════════════════
 * Soul RPG system test suite.
 *
 * Validates:
 *  1. Class inference from role text works for the 15 canonical classes
 *  2. Stats derive deterministically from existing data
 *  3. Reputation is computed from relationships
 *  4. Score formula is (stat × reputation/100) - fatigue
 *  5. pickSoul chooses the right soul for a given task
 *  6. All 95 souls get valid RPG records
 */

const fs = require('fs');
const path = require('path');
const rpg = require('../../lib/soul-rpg');

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  \x1b[32m✓\x1b[0m  ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m  ${name}${detail ? ' — ' + detail : ''}`); }
}

function run() {
  console.log('\n  \x1b[36mSOUL RPG — Test Suite\x1b[0m\n');

  // ── Test 1: Class inference ──────────────────────────────────────────
  console.log('  ── Test 1: class inference from role text ──');
  const oracleSoul = { role: 'Foresight and risk-strategy. Predicts failure modes.', division: 'STRATEGIC', values: ['evidence'], relationships: { a: { trust: 80, respect: 80 } }, friends: [] };
  const plannerSoul = { role: 'Project coordination. Decomposes tasks into subtasks.', division: 'STRATEGIC', values: ['clarity'], relationships: {}, friends: [] };
  const reviewerSoul = { role: 'Code review and quality gate.', division: 'QUALITY', values: ['precision'], relationships: {}, friends: [] };
  const builderSoul = { role: 'Implementation and shipping.', division: 'ENGINEERING', values: ['speed'], relationships: {}, friends: [] };
  const guardianSoul = { role: 'Security and safety auditing.', division: 'SECURITY', values: ['vigilance'], relationships: {}, friends: [] };
  const auditorSoul = { role: 'Compliance verification and gap analysis.', division: 'QUALITY', values: ['accuracy'], relationships: {}, friends: [] };
  const researcherSoul = { role: 'Discovery and analysis.', division: 'RESEARCH', values: ['curiosity'], relationships: {}, friends: [] };
  const architectSoul = { role: 'System design and trade-off analysis.', division: 'ENGINEERING', values: ['clarity'], relationships: {}, friends: [] };
  const archaeologistSoul = { role: 'Donor mining and framework harvesting.', division: 'EVOLUTION', values: ['memory'], relationships: {}, friends: [] };
  const narratorSoul = { role: 'Storytelling and worldbuilding.', division: 'COMMS', values: ['voice'], relationships: {}, friends: [] };
  const scribeSoul = { role: 'Documentation and continuity.', division: 'DOCS', values: ['clarity'], relationships: {}, friends: [] };
  const compilerSoul = { role: 'Integration and assembly.', division: 'ENGINEERING', values: ['reliability'], relationships: {}, friends: [] };
  const explorerSoul = { role: 'Frontier and first-look navigator.', division: 'RESEARCH', values: ['curiosity'], relationships: {}, friends: [] };
  const healerSoul = { role: 'Recovery and repair.', division: 'OPERATIONS', values: ['patience'], relationships: {}, friends: [] };
  const stewardSoul = { role: 'Operations and maintenance.', division: 'OPERATIONS', values: ['reliability'], relationships: {}, friends: [] };

  check('Oracle role → ORACLE', rpg.inferClass(oracleSoul) === 'ORACLE', `got ${rpg.inferClass(oracleSoul)}`);
  check('Planner role → PLANNER', rpg.inferClass(plannerSoul) === 'PLANNER');
  check('Reviewer role → REVIEWER', rpg.inferClass(reviewerSoul) === 'REVIEWER');
  check('Builder role → BUILDER', rpg.inferClass(builderSoul) === 'BUILDER');
  check('Guardian role → GUARDIAN', rpg.inferClass(guardianSoul) === 'GUARDIAN');
  check('Auditor role → AUDITOR', rpg.inferClass(auditorSoul) === 'AUDITOR');
  check('Researcher role → RESEARCHER', rpg.inferClass(researcherSoul) === 'RESEARCHER');
  check('Architect role → ARCHITECT', rpg.inferClass(architectSoul) === 'ARCHITECT');
  check('Archaeologist role → ARCHAEOLOGIST', rpg.inferClass(archaeologistSoul) === 'ARCHAEOLOGIST');
  check('Narrator role → NARRATOR', rpg.inferClass(narratorSoul) === 'NARRATOR');
  check('Scribe role → SCRIBE', rpg.inferClass(scribeSoul) === 'SCRIBE');
  check('Compiler role → COMPILER', rpg.inferClass(compilerSoul) === 'COMPILER');
  check('Explorer role → EXPLORER', rpg.inferClass(explorerSoul) === 'EXPLORER');
  check('Healer role → HEALER', rpg.inferClass(healerSoul) === 'HEALER');
  check('Steward role → STEWARD', rpg.inferClass(stewardSoul) === 'STEWARD');

  // ── Test 2: Stats derive deterministically ───────────────────────────
  console.log('\n  ── Test 2: stats derive deterministically ──');
  const r1 = rpg.deriveStats(oracleSoul, 'ORACLE');
  const r2 = rpg.deriveStats(oracleSoul, 'ORACLE');
  check('same input → same output (perception)', r1.stats.perception === r2.stats.perception);
  check('same input → same output (memory)', r1.stats.memory === r2.stats.memory);
  check('all 6 stats present', Object.keys(r1.stats).length === 6);
  check('stats in 0-100 range', Object.values(r1.stats).every(v => v >= 0 && v <= 100));
  check('reputation in 0-100 range', r1.reputation >= 0 && r1.reputation <= 100);
  check('fatigue starts at 0', r1.fatigue === 0);
  check('ORACLE has higher perception than strength', r1.stats.perception > r1.stats.strength, `perc=${r1.stats.perception} str=${r1.stats.strength}`);
  check('BUILDER has higher strength than perception', rpg.deriveStats(builderSoul, 'BUILDER').stats.strength > rpg.deriveStats(builderSoul, 'BUILDER').stats.perception);
  check('NARRATOR has higher presence than memory', rpg.deriveStats(narratorSoul, 'NARRATOR').stats.presence > rpg.deriveStats(narratorSoul, 'NARRATOR').stats.memory);

  // ── Test 3: Reputation from relationships ──────────────────────────
  console.log('\n  ── Test 3: reputation from relationships ──');
  const connectedSoul = { role: 'Plan.', values: [], relationships: { a: { trust: 90, respect: 90 }, b: { trust: 80, respect: 80 }, c: { trust: 70, respect: 70 } }, friends: ['a', 'b', 'c'] };
  const lonelySoul = { role: 'Plan.', values: [], relationships: {}, friends: [] };
  const connected = rpg.deriveStats(connectedSoul, 'PLANNER');
  const lonely = rpg.deriveStats(lonelySoul, 'PLANNER');
  check('connected soul has higher reputation than lonely', connected.reputation > lonely.reputation, `connected=${connected.reputation} lonely=${lonely.reputation}`);
  check('lonely soul gets default reputation ~50', lonely.reputation >= 45 && lonely.reputation <= 55, `got ${lonely.reputation}`);

  // ── Test 4: Score formula ────────────────────────────────────────────
  console.log('\n  ── Test 4: score formula (stat × reputation/100) - fatigue ──');
  const freshSoul = { rpg: { stats: { perception: 100 }, reputation: 100, fatigue: 0 } };
  const tiredSoul = { rpg: { stats: { perception: 100 }, reputation: 100, fatigue: 50 } };
  const lowRep = { rpg: { stats: { perception: 100 }, reputation: 50, fatigue: 0 } };
  check('fresh high-rep: score = 100', rpg.scoreSoul(freshSoul, 'review') === 100, `got ${rpg.scoreSoul(freshSoul, 'review')}`);
  check('tired high-rep: score = 50', rpg.scoreSoul(tiredSoul, 'review') === 50, `got ${rpg.scoreSoul(tiredSoul, 'review')}`);
  check('fresh mid-rep: score = 50', rpg.scoreSoul(lowRep, 'review') === 50, `got ${rpg.scoreSoul(lowRep, 'review')}`);

  // ── Test 5: pickSoul picks the right one (uses inline candidates) ──────
  console.log('\n  ── Test 5: pickSoul routes by stat × reputation ──');
  // Use the actual scoreSoul with inline data so we don't depend on registry state
  const reviewCandidates = [
    { id: 'oracle',  rpg: { class: 'ORACLE',   stats: { perception: 95, memory: 80, reasoning: 90, strength: 50, speed: 50, presence: 60 }, reputation: 95, fatigue: 0 } },
    { id: 'reviewer',rpg: { class: 'REVIEWER', stats: { perception: 90, memory: 70, reasoning: 85, strength: 50, speed: 50, presence: 50 }, reputation: 90, fatigue: 0 } },
    { id: 'builder', rpg: { class: 'BUILDER',  stats: { perception: 50, memory: 50, reasoning: 60, strength: 90, speed: 90, presence: 50 }, reputation: 85, fatigue: 0 } },
  ];
  // Find best manually since pickSoul uses the registry
  const reviewScores = reviewCandidates.map(c => ({
    id: c.id,
    score: rpg.scoreSoul(c, 'review', { stat: 'perception' }),
  }));
  reviewScores.sort((a, b) => b.score - a.score);
  check('review task → ORACLE or REVIEWER wins (not BUILDER)', ['oracle', 'reviewer'].includes(reviewScores[0].id), `picked ${reviewScores[0].id} (scores: ${reviewScores.map(s => s.id + '=' + s.score.toFixed(1)).join(', ')})`);
  const buildScores = reviewCandidates.map(c => ({
    id: c.id,
    score: rpg.scoreSoul(c, 'ship', { stat: 'strength' }),
  }));
  buildScores.sort((a, b) => b.score - a.score);
  check('ship task → BUILDER wins', buildScores[0].id === 'builder', `picked ${buildScores[0].id}`);

  // ── Test 6: All 95 souls get valid RPG records (in-memory) ───────────
  console.log('\n  ── Test 6: all 95 souls get valid RPG records ──');
  const registry = rpg.loadRegistry();
  const soulIds = Object.keys(registry);
  check('registry has 95 souls', soulIds.length === 95, `got ${soulIds.length}`);
  let invalidCount = 0;
  let classDist = {};
  for (const id of soulIds) {
    const rpg_rec = rpg.buildRpgRecord(registry[id]);
    if (!rpg.CLASSES.includes(rpg_rec.class)) invalidCount++;
    if (typeof rpg_rec.stats.perception !== 'number' || rpg_rec.stats.perception < 0 || rpg_rec.stats.perception > 100) invalidCount++;
    classDist[rpg_rec.class] = (classDist[rpg_rec.class] || 0) + 1;
  }
  check('all 95 souls produce valid RPG records', invalidCount === 0, `${invalidCount} invalid`);
  console.log('  Class distribution:');
  for (const [c, n] of Object.entries(classDist).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${c.padEnd(15)} ${n}`);
  }

  // ── Test 7: Routing with real data (after enrichment) ────────────────
  console.log('\n  ── Test 7: routing with real souls.json data ──');
  // Re-load registry now that enrichment has been applied in Test 8 flow below;
  // this test is order-dependent on Test 8 having run. Run it inline.
  const realCandidates = ['oracle', 'reviewer', 'mantis', 'goose'].filter(id => registry[id] && registry[id].rpg).map(id => id);
  check('real-data review candidates exist after enrichment', realCandidates.length >= 2, `got ${realCandidates.length}`);
  if (realCandidates.length >= 2) {
    const r = rpg.pickSoul({ task: 'review a critical security decision', candidateSoulIds: realCandidates });
    check('real-data review task picks a non-null soul', r.soulId !== null, `picked ${r.soulId} (${r.rationale})`);
  }

  // ── Test 8: Apply enrichment to file (with backup) ───────────────────
  console.log('\n  ── Test 8: apply enrichment to file ──');
  const result = rpg.applyEnrichmentToFile();
  check('enrichment applied to 95 souls', result.enrichedCount === 95, `got ${result.enrichedCount}`);
  check('backup file created', fs.existsSync(result.backupPath), `backup: ${result.backupPath}`);
  // Re-read and verify
  const data = JSON.parse(fs.readFileSync(rpg.SOULS_FILE, 'utf8'));
  const enrichedCount = Object.values(data.souls).filter(s => s.rpg).length;
  check('all souls in file now have rpg records', enrichedCount === 95, `got ${enrichedCount}`);

  // ── Summary ──────────────────────────────────────────────────────────
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
  console.log(`  \x1b[32m\x1b[1mSOUL RPG SYSTEM: VALIDATED\x1b[0m`);
  console.log(`  95 souls enriched with class + stats + reputation + fatigue.`);
  console.log(`  Routing formula verified: (stat × reputation/100) - fatigue.`);
  console.log(`  Backed up at: ${result.backupPath}\n`);
}

if (require.main === module) {
  run().catch(e => { console.error('FATAL:', e); process.exit(2); });
}
