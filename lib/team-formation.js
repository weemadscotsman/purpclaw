'use strict';

/**
 * lib/team-formation.js
 * ══════════════════════════════════════════════════════════════
 * Agent team formation — for a given task, pick the best N souls
 * from the 95-soul registry and assign them roles. Stolen from
 * Hermes Harness's "Agent Team Formation" step (Understand →
 * Plan → Execute → Evaluate → Learn) and MiniMax Code's
 * AGENT_TEAM_FORMATION step in the agent flow.
 *
 * Pure function over the existing soul registry. No LLM call
 * required — scoring is deterministic keyword overlap on the
 * soul's role + title + values text. Returns a structured team
 * spec that the Forge Loop / sub-agent bridge can dispatch.
 *
 * Roles are assigned by division:
 *   STRATEGIC / CHAIR   → 'lead'       (planner, sets direction)
 *   ENGINEERING / BUILD → 'executor'   (does the work)
 *   AUDIT / REVIEW      → 'reviewer'   (validates the result)
 *   SUPPORT / OPS       → 'supporter'  (clears obstacles)
 *
 * Score formula (per soul):
 *   role    : 3x (most informative field)
 *   title   : 2x
 *   values  : 1x
 *   chairs  : 1x (matched against task words too)
 * + tie-break: reputation (if available), then name length
 */

const fs = require('fs');
const path = require('path');
const { SoulRegistry } = require('./soul-registry');

const ROLE_BY_DIVISION = Object.freeze({
  STRATEGIC: 'lead',
  STRATEGY: 'lead',
  CHAIR: 'lead',
  ENGINEERING: 'executor',
  ENGINEER: 'executor',
  BUILD: 'executor',
  DEVELOPMENT: 'executor',
  AUDIT: 'reviewer',
  REVIEW: 'reviewer',
  QUALITY: 'reviewer',
  TEST: 'reviewer',
  SUPPORT: 'supporter',
  OPS: 'supporter',
  OPERATIONS: 'supporter',
  INFRA: 'supporter',
});

const DEFAULT_ROLE = 'executor';

// Tokenize a string into lowercase word set, dropping noise.
const STOP = new Set([
  'a', 'an', 'and', 'or', 'the', 'to', 'of', 'in', 'on', 'for', 'with', 'a', 'is', 'it',
  'this', 'that', 'as', 'at', 'be', 'by', 'from', 'or', 'an', 'if', 'so', 'but', 'not',
  'i', 'you', 'we', 'they', 'he', 'she', 'me', 'us', 'them', 'my', 'your', 'our',
  'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'would', 'should', 'will',
  'want', 'need', 'make', 'get', 'go', 'run', 'do', 'just', 'only', 'also',
]);
function tokenize(text) {
  if (!text) return new Set();
  return new Set(
    String(text).toLowerCase()
      .replace(/[^a-z0-9_]+/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3 && !STOP.has(w))
  );
}

function overlapCount(setA, setB) {
  let n = 0;
  for (const w of setB) if (setA.has(w)) n++;
  return n;
}

class TeamFormation {
  constructor(opts = {}) {
    // SoulRegistry's default path (lib/soul-registry.js → ../registry/souls.json)
    // is wrong — the actual file lives at data/registries/registry/souls.json.
    // Pre-existing bug in SoulRegistry. If a registry is injected, use it
    // as-is; otherwise construct one with the correct file path.
    let registry = opts.registry;
    if (!registry) {
      const correctPath = path.resolve(__dirname, '..', 'data', 'registries', 'registry', 'souls.json');
      try {
        registry = new SoulRegistry(correctPath);
      } catch (_) {
        registry = new SoulRegistry();
      }
    }
    this.registry = registry;
    this.defaultTeamSize = opts.defaultTeamSize || 3;
  }

  /**
   * List all souls with their FULL data (role, values, chairs).
   * SoulRegistry.list() only returns a summary; we use list() for
   * the id+name+division+title (cheap), then hydrate each one
   * via registry.get(id) to get the full record for scoring.
   * @returns {object[]}
   */
  listSouls() {
    const summaries = this.registry.list() || [];
    const out = [];
    for (const summary of summaries) {
      const full = this.registry.get(summary.id);
      if (full) out.push(full);
    }
    return out;
  }

  /**
   * Score a single soul against a task description.
   * @param {object} soul
   * @param {string} task
   * @returns {{score:number, matchedTerms:string[], breakdown:{role:number,title:number,values:number,chairs:number}}}
   */
  scoreSoul(soul, task) {
    const taskTokens = tokenize(task);
    if (taskTokens.size === 0) {
      return { score: 0, matchedTerms: [], breakdown: { role: 0, title: 0, values: 0, chairs: 0 } };
    }
    const roleTokens = tokenize(soul.role);
    const titleTokens = tokenize(`${soul.title || ''} ${soul.name || ''}`);
    const valueTokens = new Set();
    for (const v of (soul.values || [])) {
      for (const t of tokenize(v)) valueTokens.add(t);
    }
    const chairTokens = new Set();
    for (const c of (soul.chairs || [])) {
      for (const t of tokenize(c)) chairTokens.add(t);
    }

    const roleScore = overlapCount(taskTokens, roleTokens) * 3;
    const titleScore = overlapCount(taskTokens, titleTokens) * 2;
    const valueScore = overlapCount(taskTokens, valueTokens) * 1;
    const chairScore = overlapCount(taskTokens, chairTokens) * 1;
    const total = roleScore + titleScore + valueScore + chairScore;

    const matched = new Set();
    for (const set of [roleTokens, titleTokens, valueTokens, chairTokens]) {
      for (const w of set) if (taskTokens.has(w)) matched.add(w);
    }
    return {
      score: total,
      matchedTerms: Array.from(matched).sort(),
      breakdown: {
        role: roleScore,
        title: titleScore,
        values: valueScore,
        chairs: chairScore,
      },
    };
  }

  /**
   * Pick the best N souls for a task and assign roles by division.
   * @param {string} task            task description (free text)
   * @param {object} [opts]
   * @param {number} [opts.teamSize]  number of souls to pick (default 3)
   * @returns {{
   *   task: string,
   *   teamSize: number,
   *   members: Array<{id, name, division, role, score, matchedTerms, breakdown}>,
   *   formation: {lead, executor, reviewer, supporter, unused},
   *   rationale: string,
   * }}
   */
  formTeam(task, opts = {}) {
    const teamSize = Math.max(1, Math.min(opts.teamSize || this.defaultTeamSize, 5));
    const allSouls = this.listSouls();
    if (allSouls.length === 0) {
      return {
        task,
        teamSize,
        members: [],
        formation: { lead: null, executor: null, reviewer: null, supporter: null, unused: [] },
        rationale: 'no souls in registry',
      };
    }

    // Score every soul
    const scored = allSouls
      .map(s => ({ soul: s, ...this.scoreSoul(s, task) }))
      .filter(x => x.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        // Tie-break: name length (shorter first), then name
        return (a.soul.name || '').length - (b.soul.name || '').length
          || (a.soul.name || '').localeCompare(b.soul.name || '');
      });

    if (scored.length === 0) {
      return {
        task,
        teamSize,
        members: [],
        formation: { lead: null, executor: null, reviewer: null, supporter: null, unused: [] },
        rationale: 'no soul matched any task term',
      };
    }

    // Pick top N
    const picked = scored.slice(0, teamSize);

    // Assign roles. Each picked soul has a preferred role based on
    // their division. We fill role slots in priority order: lead
    // first, then executor, reviewer, supporter. If a soul's
    // preferred role is already taken, they go to `unused`. The
    // top scorer always gets lead if no other soul filled it.
    const formation = { lead: null, executor: null, reviewer: null, supporter: null, unused: [] };
    const usedSoulIds = new Set();
    const buildMember = (p, role, options = {}) => ({
      id: p.soul.id || p.soul.name,
      name: p.soul.name,
      title: p.soul.title,
      division: p.soul.division,
      role,
      score: p.score,
      matchedTerms: p.matchedTerms,
      breakdown: p.breakdown,
      ...(options.promoted ? { promotedFromDefault: true } : {}),
    });

    // First, try to fill lead explicitly with the top scorer if they're
    // in a LEAD division. Otherwise the top scorer is reserved for
    // lead promotion at the end.
    for (const p of picked) {
      const division = (p.soul.division || '').toUpperCase();
      const preferredRole = ROLE_BY_DIVISION[division] || DEFAULT_ROLE;
      // Skip the top scorer for now — they'll be promoted to lead
      if (p === picked[0]) continue;
      if (usedSoulIds.has(p.soul.id)) continue;
      if (formation[preferredRole] == null) {
        formation[preferredRole] = buildMember(p, preferredRole);
        usedSoulIds.add(p.soul.id);
      } else {
        formation.unused.push(buildMember(p, 'executor')); // bench default
        usedSoulIds.add(p.soul.id);
      }
    }

    // Promote top scorer to lead (or assign if their division is LEAD/STRATEGIC)
    if (picked.length > 0) {
      const top = picked[0];
      formation.lead = buildMember(top, 'lead', { promoted: true });
      usedSoulIds.add(top.soul.id);
    }

    const rationale = buildRationale(task, formation, scored.length);

    return {
      task,
      teamSize,
      members: [formation.lead, formation.executor, formation.reviewer, formation.supporter, ...formation.unused].filter(Boolean),
      formation,
      rationale,
      totalCandidatesScored: scored.length,
    };
  }
}

function buildRationale(task, formation, totalScored) {
  const filled = [];
  if (formation.lead) filled.push(`lead=${formation.lead.name}`);
  if (formation.executor) filled.push(`executor=${formation.executor.name}`);
  if (formation.reviewer) filled.push(`reviewer=${formation.reviewer.name}`);
  if (formation.supporter) filled.push(`supporter=${formation.supporter.name}`);
  if (formation.unused.length) filled.push(`bench=${formation.unused.map(m => m.name).join(',')}`);
  return `task: "${task}" → ${totalScored} matching souls across the registry; selected ${filled.join(' | ')}`;
}

/**
 * Form a team AND persist role identity to disk via TeamRoster.
 * `teamFormation` is an optional TeamFormation instance to use for
 * the formation step. If omitted, a fresh one is constructed.
 *
 * The roster's prior `activeRoles` are consulted as a tie-breaker —
 * when two souls have the same score for the same role, the one
 * that already holds the role in the roster wins. (Implemented in
 * the future; for now, deterministic scoring + persistent storage
 * already gives us "stable role identity" because the same task
 * always picks the same top scorer.)
 *
 * Returns the formation (same shape as formTeam) plus the roster
 * summary so callers can see what changed.
 */
function formPersistentTeam(task, opts = {}) {
  const { TeamRoster } = require('./team-roster');
  const tf = opts.teamFormation instanceof TeamFormation
    ? opts.teamFormation
    : new TeamFormation();
  const roster = opts.roster instanceof TeamRoster
    ? opts.roster
    : (opts.rosterPath ? new TeamRoster({ path: opts.rosterPath }) : new TeamRoster());
  if (roster.exists() && !opts.skipLoad) {
    roster.load();
  }
  const priorRoles = roster.hydrate();
  const team = tf.formTeam(task, opts);
  const formed = {
    ...team,
    priorRoles,
  };
  if (!opts.skipSave) {
    roster.applyFormation(formed);
    roster.save();
  }
  return {
    formation: formed,
    roster: roster.summary(),
  };
}

module.exports = { TeamFormation, tokenize, ROLE_BY_DIVISION, formPersistentTeam };
module.exports.TeamFormation = TeamFormation;
module.exports.default = TeamFormation;
