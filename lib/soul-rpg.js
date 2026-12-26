'use strict';

/**
 * lib/soul-rpg.js
 * ══════════════════════════════════════════════════════
 * PurpClaw Soul RPG — class + stats + reputation + fatigue
 * system for routing Souls to tasks.
 *
 * Per PURPCLAW_INTEGRATION_MANIFEST.md and v0.5 spec:
 *   "Soul RPG System — 95 souls with classes, stats, reputation, fatigue.
 *    Barnaby the Reviewer has Perception 92. Ethel the Planner has Memory 88.
 *    Tasks route by (stat × reputation - fatigue)."
 *
 * Classes (15 canonical):
 *   ORACLE       — foresight, risk, strategy
 *   PLANNER      — coordination, decomposition, resource allocation
 *   REVIEWER     — pattern detection, quality, code review
 *   BUILDER      — implementation, prototyping, shipping
 *   GUARDIAN     — security, safety, risk mitigation
 *   AUDITOR      — compliance, verification, gap analysis
 *   RESEARCHER   — discovery, analysis, knowledge mining
 *   ARCHITECT    — system design, interfaces, trade-offs
 *   ARCHAEOLOGIST — donor mining, pattern extraction, framework reuse
 *   NARRATOR     — storytelling, worldbuilding, voice
 *   SCRIBE       — documentation, clarity, continuity
 *   COMPILER     — integration, assembly, deployment
 *   EXPLORER     — first-look, frontier, discovery
 *   HEALER       — recovery, repair, stabilization
 *   STEWARD      — operations, maintenance, long-term care
 *
 * Stats (6, 0-100 each):
 *   perception — pattern detection, observation
 *   memory     — continuity, history, recall
 *   reasoning  — logic, planning, deduction
 *   strength   — decisive action, will, courage
 *   speed      — execution velocity, agility
 *   presence   — influence, voice, leadership
 *
 * Routing formula: score = (stat × (reputation / 100)) - fatigue
 *   - stat: chosen by task type (e.g., 'review' → perception)
 *   - reputation: derived from average of (trust + respect) across relationships
 *   - fatigue: current exhaustion (0 = fresh, 100 = burnt out)
 *
 * Usage:
 *   const { getSoul, pickSoul, inferClass, deriveStats, CLASSES, STATS } = require('./lib/soul-rpg');
 *   const pick = pickSoul({ task: 'review the code', candidateSoulIds: ['reviewer', 'oracle', 'builder'] });
 *   console.log(`Best soul: ${pick.soulId} (score ${pick.score.toFixed(2)})`);
 */

const fs = require('fs');
const path = require('path');

const SOULS_FILE = path.resolve(__dirname, '..', 'data', 'registries', 'registry', 'souls.json');

const CLASSES = [
  'ORACLE', 'PLANNER', 'REVIEWER', 'BUILDER', 'GUARDIAN',
  'AUDITOR', 'RESEARCHER', 'ARCHITECT', 'ARCHAEOLOGIST', 'NARRATOR',
  'SCRIBE', 'COMPILER', 'EXPLORER', 'HEALER', 'STEWARD',
];

const STATS = ['perception', 'memory', 'reasoning', 'strength', 'speed', 'presence'];

const CLASS_CAPABILITIES = {
  ORACLE:       ['foresight', 'risk-analysis', 'scenario-planning'],
  PLANNER:      ['orchestration', 'task-decomposition', 'resource-allocation'],
  REVIEWER:     ['pattern-detection', 'quality-assessment', 'code-review'],
  BUILDER:      ['implementation', 'prototyping', 'shipping'],
  GUARDIAN:     ['security-audit', 'risk-mitigation', 'safety-checks'],
  AUDITOR:      ['compliance', 'verification', 'gap-analysis'],
  RESEARCHER:   ['discovery', 'analysis', 'knowledge-mining'],
  ARCHITECT:    ['system-design', 'interface-definition', 'trade-off-analysis'],
  ARCHAEOLOGIST:['donor-mining', 'pattern-extraction', 'framework-reuse'],
  NARRATOR:     ['storytelling', 'worldbuilding', 'voice'],
  SCRIBE:       ['documentation', 'clarity', 'continuity'],
  COMPILER:     ['integration', 'assembly', 'deployment'],
  EXPLORER:     ['first-look', 'frontier', 'discovery'],
  HEALER:       ['recovery', 'repair', 'stabilization'],
  STEWARD:      ['operations', 'maintenance', 'long-term-care'],
};

const CLASS_STAT_BONUS = {
  ORACLE:       { perception: 25, memory: 10, reasoning: 20 },
  PLANNER:      { memory: 15, reasoning: 20, presence: 15 },
  REVIEWER:     { perception: 25, reasoning: 20 },
  BUILDER:      { strength: 20, speed: 20 },
  GUARDIAN:     { strength: 15, perception: 15, presence: 20 },
  AUDITOR:      { perception: 20, memory: 15, reasoning: 20 },
  RESEARCHER:   { memory: 20, perception: 20, reasoning: 15 },
  ARCHITECT:    { reasoning: 25, presence: 15, memory: 15 },
  ARCHAEOLOGIST:{ memory: 25, perception: 15 },
  NARRATOR:     { presence: 25, reasoning: 10 },
  SCRIBE:       { memory: 20, perception: 15 },
  COMPILER:     { speed: 20, strength: 15, presence: 10 },
  EXPLORER:     { speed: 20, perception: 15, presence: 10 },
  HEALER:       { memory: 15, perception: 15, presence: 15 },
  STEWARD:      { memory: 15, strength: 15, presence: 15 },
};

// Map task keyword → primary stat
const TASK_TO_STAT = {
  review:       'perception',
  audit:        'perception',
  detect:       'perception',
  observ:       'perception',
  plan:         'memory',
  remember:     'memory',
  history:      'memory',
  reason:       'reasoning',
  design:       'reasoning',
  think:        'reasoning',
  ship:         'strength',
  build:        'strength',
  implement:    'strength',
  rapid:        'speed',
  fast:         'speed',
  agile:        'speed',
  lead:         'presence',
  narrate:      'presence',
  voice:        'presence',
  story:        'presence',
  world:        'presence',
};

/**
 * Infer the class of a soul from its existing role text and division.
 * Pure deterministic — same input always produces same class.
 */
function inferClass(soul) {
  const role = (soul.role || '').toLowerCase();
  const div = (soul.division || '').toUpperCase();
  const title = (soul.title || '').toLowerCase();
  const blob = `${role} ${title}`;

  // Note: order matters here. More specific patterns must come before
  // more general ones to avoid false matches (e.g., 'worldbuild' contains 'build').
  if (blob.includes('foresight') || blob.includes('predict') || blob.includes('risk') || blob.includes('strategist') || blob.includes('strateg')) return 'ORACLE';
  if (blob.includes('plan') || blob.includes('coordinat') || blob.includes('organiz') || blob.includes('scheduler')) return 'PLANNER';
  if (blob.includes('review') || blob.includes('quality') || blob.includes('pattern') || blob.includes('critique') || blob.includes('evaluat')) return 'REVIEWER';
  if (blob.includes('architect') || blob.includes('system design') || blob.includes('trade-off')) return 'ARCHITECT';
  if (blob.includes('security') || blob.includes('protect') || blob.includes('guardian') || blob.includes('safety')) return 'GUARDIAN';
  if (blob.includes('audit') || blob.includes('verif') || blob.includes('compliance') || blob.includes('governance')) return 'AUDITOR';
  if (blob.includes('research') || blob.includes('analys') || blob.includes('discover') || blob.includes('knowledge')) return 'RESEARCHER';
  if (blob.includes('archaeolog') || blob.includes('donor') || blob.includes('harvest')) return 'ARCHAEOLOGIST';
  if (blob.includes('narrat') || blob.includes('storytell') || blob.includes('worldbuild') || blob.includes('lore') || blob.includes('mood')) return 'NARRATOR';
  if (blob.includes('scribe') || blob.includes('writer') || blob.includes('publisher')) return 'SCRIBE';
  if (blob.includes('compil') || blob.includes('assembl') || blob.includes('integrat') || blob.includes('packag')) return 'COMPILER';
  if (blob.includes('build') || blob.includes('implement') || blob.includes('forger') || blob.includes('ship') || blob.includes('engineer')) return 'BUILDER';
  if (blob.includes('explor') || blob.includes('frontier') || blob.includes('first-look') || blob.includes('navigator')) return 'EXPLORER';
  if (blob.includes('heal') || blob.includes('recover') || blob.includes('repair') || blob.includes('regenerat')) return 'HEALER';
  if (blob.includes('steward') || blob.includes('operations') || blob.includes('maintain') || blob.includes('caretaker')) return 'STEWARD';

  // Fall back to division
  if (div === 'STRATEGIC') return 'ORACLE';
  if (div === 'ENGINEERING' || div === 'TECHNICAL' || div === 'DEVELOPMENT') return 'BUILDER';
  if (div === 'QUALITY' || div === 'ASSURANCE') return 'REVIEWER';
  if (div === 'SECURITY') return 'GUARDIAN';
  if (div === 'OPERATIONS' || div === 'INFRA') return 'STEWARD';
  if (div === 'RESEARCH' || div === 'DISCOVERY') return 'RESEARCHER';
  if (div === 'COMMS' || div === 'COMMUNICATIONS') return 'NARRATOR';
  if (div === 'DOCS' || div === 'DOCUMENTATION') return 'SCRIBE';

  return 'STEWARD'; // sensible default
}

/**
 * Derive stats, reputation, and fatigue from existing soul data.
 * Deterministic — same soul always produces same stats.
 */
function deriveStats(soul, klass) {
  const stat = { perception: 50, memory: 50, reasoning: 50, strength: 50, speed: 50, presence: 50 };
  const values = soul.values || [];
  const relationships = soul.relationships || {};
  const friends = soul.friends || [];

  // Value → stat mapping
  for (const v of values) {
    const vl = v.toLowerCase();
    if (vl.includes('evidence') || vl.includes('perception') || vl.includes('observ') || vl.includes('vision') || vl.includes('foresight')) stat.perception += 12;
    if (vl.includes('clarity') || vl.includes('precision') || vl.includes('reasoning') || vl.includes('logic') || vl.includes('analyt')) stat.reasoning += 12;
    if (vl.includes('memory') || vl.includes('history') || vl.includes('continuity') || vl.includes('legacy') || vl.includes('tradition')) stat.memory += 12;
    if (vl.includes('courage') || vl.includes('strength') || vl.includes('decisive') || vl.includes('will') || vl.includes('conviction')) stat.strength += 10;
    if (vl.includes('speed') || vl.includes('rapid') || vl.includes('agile') || vl.includes('swift') || vl.includes('momentum')) stat.speed += 10;
    if (vl.includes('presence') || vl.includes('charisma') || vl.includes('influence') || vl.includes('voice') || vl.includes('authority')) stat.presence += 10;
  }

  // Friend count bonus (well-connected souls get small presence bonus)
  if (friends.length >= 5) stat.presence += 8;
  else if (friends.length >= 3) stat.presence += 4;

  // Class-specific bonus
  const bonus = CLASS_STAT_BONUS[klass] || {};
  for (const [k, v] of Object.entries(bonus)) {
    stat[k] = (stat[k] || 50) + v;
  }

  // Clamp to 0-100
  for (const k of Object.keys(stat)) {
    stat[k] = Math.max(0, Math.min(100, stat[k]));
  }

  // Reputation: derived from average of (trust + respect) across relationships
  // + small bonus for relationships count (well-connected = trusted)
  const relScores = Object.values(relationships).map(r => {
    const trust = typeof r.trust === 'number' ? r.trust : 50;
    const respect = typeof r.respect === 'number' ? r.respect : 50;
    return (trust + respect) / 2;
  });
  const baseRep = relScores.length ? relScores.reduce((a, b) => a + b, 0) / relScores.length : 50;
  const connBonus = Math.min(10, friends.length * 1.5);
  const reputation = Math.round(Math.max(0, Math.min(100, baseRep + connBonus)));

  return {
    stats: stat,
    reputation,
    fatigue: 0, // starts at 0; runtime-tracked elsewhere
  };
}

/**
 * Pick the primary stat for a given task description.
 */
function pickStat(task) {
  if (!task) return 'reasoning';
  const t = task.toLowerCase();
  for (const [keyword, stat] of Object.entries(TASK_TO_STAT)) {
    if (t.includes(keyword)) return stat;
  }
  return 'reasoning'; // default stat
}

/**
 * Score a soul for a given task using the canonical formula:
 *   score = (stat × (reputation / 100)) - fatigue
 * Higher is better.
 */
function scoreSoul(soul, task, opts = {}) {
  if (!soul || !soul.rpg) return -Infinity;
  const stat = opts.stat || pickStat(task);
  const statValue = soul.rpg.stats[stat] || 0;
  const reputation = soul.rpg.reputation || 0;
  const fatigue = soul.rpg.fatigue || 0;
  return (statValue * (reputation / 100)) - fatigue;
}

/**
 * Pick the best soul from a list of candidates for a given task.
 * Returns { soulId, soul, score, stat, rationale }
 */
function pickSoul({ task, candidateSoulIds, stat }) {
  const registry = loadRegistry();
  const candidates = candidateSoulIds
    .map(id => ({ id, soul: registry[id] }))
    .filter(c => c.soul && c.soul.rpg);

  if (candidates.length === 0) {
    return { soulId: null, soul: null, score: -Infinity, stat: stat || pickStat(task), rationale: 'no candidates with rpg data' };
  }

  const pickedStat = stat || pickStat(task);
  const scored = candidates.map(c => ({
    id: c.id,
    soul: c.soul,
    score: scoreSoul(c.soul, task, { stat: pickedStat }),
    stat: pickedStat,
  }));
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  return {
    soulId: top.id,
    soul: top.soul,
    score: top.score,
    stat: pickedStat,
    rationale: `class=${top.soul.rpg.class} stat=${pickedStat}=${top.soul.rpg.stats[pickedStat]} rep=${top.soul.rpg.reputation} fatigue=${top.soul.rpg.fatigue}`,
    ranked: scored,
  };
}

/**
 * Build the full RPG record for a soul: { class, stats, reputation, fatigue, capabilities, level }.
 */
function buildRpgRecord(soul) {
  const klass = inferClass(soul);
  const derived = deriveStats(soul, klass);
  const capabilities = CLASS_CAPABILITIES[klass] || [];
  // Level: derived from average of stats + reputation, in 1-10 range
  const statAvg = Object.values(derived.stats).reduce((a, b) => a + b, 0) / STATS.length;
  const level = Math.max(1, Math.min(10, Math.round((statAvg + derived.reputation) / 20)));
  return {
    class: klass,
    stats: derived.stats,
    reputation: derived.reputation,
    fatigue: derived.fatigue,
    capabilities,
    level,
    derivedAt: new Date().toISOString(),
    derivedFrom: { values: (soul.values || []).length, relationships: Object.keys(soul.relationships || {}).length, friends: (soul.friends || []).length },
  };
}

/**
 * Load the soul registry.
 */
function loadRegistry() {
  try {
    const raw = fs.readFileSync(SOULS_FILE, 'utf8');
    const data = JSON.parse(raw);
    return data.souls || {};
  } catch (e) {
    throw new Error(`Failed to load soul registry: ${e.message}`);
  }
}

/**
 * Apply RPG enrichment to all 95 souls in the registry.
 * Pure: returns a new object, doesn't mutate input.
 */
function enrichRegistry(registry) {
  const enriched = {};
  for (const [id, soul] of Object.entries(registry)) {
    enriched[id] = { ...soul, rpg: buildRpgRecord(soul) };
  }
  return enriched;
}

/**
 * Apply RPG enrichment to the live registry on disk (idempotent).
 * Backs up the original to souls.json.pre-rpg.bak the first time.
 */
function applyEnrichmentToFile() {
  const data = JSON.parse(fs.readFileSync(SOULS_FILE, 'utf8'));
  const enriched = enrichRegistry(data.souls);

  // First-time backup
  const backupPath = SOULS_FILE + '.pre-rpg.bak';
  if (!fs.existsSync(backupPath)) {
    fs.writeFileSync(backupPath, JSON.stringify(data, null, 2), 'utf8');
  }

  const out = { ...data, souls: enriched, rpgAppliedAt: new Date().toISOString(), rpgVersion: '0.1.0' };
  fs.writeFileSync(SOULS_FILE, JSON.stringify(out, null, 2), 'utf8');
  return { enrichedCount: Object.keys(enriched).length, backupPath };
}

module.exports = {
  CLASSES,
  STATS,
  CLASS_CAPABILITIES,
  CLASS_STAT_BONUS,
  TASK_TO_STAT,
  inferClass,
  deriveStats,
  pickStat,
  scoreSoul,
  pickSoul,
  buildRpgRecord,
  loadRegistry,
  enrichRegistry,
  applyEnrichmentToFile,
  SOULS_FILE,
};
