'use strict';

/**
 * lib/evolution/skill-graph.js
 * ═══════════════════════════════════════════════════════════════════
 * Hierarchical Skills — typed-edge composition graph.
 *
 * Stolen from MiniMax's "Hierarchical Skills (composable + chainable)" —
 * skills declare typed `requires` (input contracts) and `produces` (output
 * contracts); the graph resolves a target skill into the ordered chain
 * of skills that must run first.
 *
 * Each skill is `{ id, name, requires: string[], produces: string[] }`
 * where every entry in `produces` is a typed output name. A skill can
 * require another skill's `id` (direct dependency) OR a `produces`
 * output name (data dependency). The graph keeps both edges and
 * resolves them in one pass.
 *
 * Public API:
 *   g = new SkillGraph();
 *   g.addSkill({ id, requires: [...], produces: [...] });
 *   g.plan('release')       // returns ordered chain of skill ids
 *   g.validate()             // returns { ok, cycles: [...], missing: [...] }
 *   g.serialize() / loadJSON()
 */

const fs = require('fs');
const path = require('path');

class SkillGraphError extends Error {
  constructor(message, kind = 'runtime') {
    super(message);
    this.name = 'SkillGraphError';
    this.kind = kind;
  }
}

function validateSkillShape(skill, idx) {
  if (!skill || typeof skill !== 'object') {
    throw new SkillGraphError(`skills[${idx}] is not an object`, 'corrupt');
  }
  if (typeof skill.id !== 'string' || !skill.id) {
    throw new SkillGraphError(`skills[${idx}].id must be a non-empty string`, 'corrupt');
  }
  if (!Array.isArray(skill.requires)) {
    throw new SkillGraphError(`skills[${idx}].requires must be an array`, 'corrupt');
  }
  if (!Array.isArray(skill.produces)) {
    throw new SkillGraphError(`skills[${idx}].produces must be an array`, 'corrupt');
  }
  for (const r of skill.requires) {
    if (typeof r !== 'string' || !r) {
      throw new SkillGraphError(`skills[${idx}].requires contains a non-string`, 'corrupt');
    }
  }
  for (const p of skill.produces) {
    if (typeof p !== 'string' || !p) {
      throw new SkillGraphError(`skills[${idx}].produces contains a non-string`, 'corrupt');
    }
  }
}

class SkillGraph {
  constructor() {
    this._skills = new Map(); // id -> skill
    this._producesIndex = new Map(); // outputName -> Set of skillIds that produce it
  }

  /**
   * Add one skill. Throws on duplicate id, invalid shape, or self-reference.
   */
  addSkill(skill) {
    validateSkillShape(skill, 0);
    if (this._skills.has(skill.id)) {
      throw new SkillGraphError(`duplicate skill id: ${skill.id}`, 'duplicate');
    }
    if (skill.requires.includes(skill.id)) {
      throw new SkillGraphError(`skill ${skill.id} requires itself`, 'cycle');
    }
    if (skill.produces.includes(skill.id)) {
      throw new SkillGraphError(`skill ${skill.id} produces itself`, 'cycle');
    }
    this._skills.set(skill.id, {
      id: skill.id,
      name: skill.name || skill.id,
      requires: [...skill.requires],
      produces: [...skill.produces],
    });
    for (const p of skill.produces) {
      if (!this._producesIndex.has(p)) this._producesIndex.set(p, new Set());
      this._producesIndex.get(p).add(skill.id);
    }
  }

  /** Add many skills in one call. Throws on the first invalid entry. */
  addSkills(skills) {
    if (!Array.isArray(skills)) throw new SkillGraphError('skills must be an array', 'corrupt');
    for (let i = 0; i < skills.length; i++) {
      this.addSkill(skills[i]);
    }
  }

  /** Number of registered skills. */
  get size() { return this._skills.size; }

  /** Get a single skill by id, or undefined. */
  get(id) { return this._skills.get(id); }

  /** All skills as an array (in insertion order). */
  list() { return Array.from(this._skills.values()); }

  /**
   * Find a skill that produces the given output name. If multiple, returns
   * the first registered. Returns undefined if no skill produces it.
   */
  findProducer(outputName) {
    const ids = this._producesIndex.get(outputName);
    if (!ids || ids.size === 0) return undefined;
    const first = ids.values().next().value;
    return this._skills.get(first);
  }

  /**
   * Validate the graph: returns { ok, cycles, missing }.
   *   - cycles: array of cycle chains (each as array of skill ids)
   *   - missing: array of [skillId, requiredName] tuples for unresolvable
   *     requires (no skill with that id AND no skill produces that name)
   * `ok: true` only if both arrays are empty.
   */
  validate() {
    const cycles = this._findCycles();
    const missing = this._findMissing();
    return { ok: cycles.length === 0 && missing.length === 0, cycles, missing };
  }

  /**
   * Plan the chain for a target skill. Returns the ordered list of skill
   * ids (target last) such that every skill's `requires` is satisfied by
   * the union of all prior skills' `produces` (or by a registered skill
   * that has the same id). Throws on missing requirements or cycles.
   *
   * For a target with no requires, the chain is just [target].
   */
  plan(target) {
    if (!this._skills.has(target)) {
      throw new SkillGraphError(`target skill not in graph: ${target}`, 'missing');
    }
    const ordered = [];
    const visited = new Set();
    const visiting = new Set();
    const visit = (id, trail) => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        // Found a cycle. trail is the path of currently-visiting nodes.
        const cycle = [...trail, id];
        throw new SkillGraphError(`cycle detected: ${cycle.join(' -> ')}`, 'cycle');
      }
      visiting.add(id);
      const skill = this._skills.get(id);
      for (const req of skill.requires) {
        if (this._skills.has(req)) {
          visit(req, [...trail, id]);
        } else if (this._producesIndex.has(req)) {
          // Data dependency — at least one skill produces this. Pick one
          // (deterministic: first registered) and recurse.
          const producerId = this._producesIndex.get(req).values().next().value;
          visit(producerId, [...trail, id]);
        } else {
          throw new SkillGraphError(
            `unresolvable requirement: skill "${id}" requires "${req}" (no skill with that id produces that name)`,
            'missing'
          );
        }
      }
      visiting.delete(id);
      visited.add(id);
      ordered.push(id);
    };
    visit(target, []);
    // De-duplicate while preserving first-seen order (a skill that
    // appears via two paths must execute once, at the latest position).
    const seen = new Set();
    const deduped = [];
    for (const id of ordered) {
      if (!seen.has(id)) { seen.add(id); deduped.push(id); }
    }
    return deduped;
  }

  /**
   * Serialize the entire graph to a plain JSON object.
   */
  serialize() {
    return {
      schema: 'purpclaw-skill-graph/v1',
      version: 1,
      skills: this.list(),
    };
  }

  /**
   * Load from a JSON object. Returns a fresh SkillGraph.
   * Throws on schema mismatch.
   */
  static loadJSON(data) {
    if (!data || typeof data !== 'object') {
      throw new SkillGraphError('data is not an object', 'corrupt');
    }
    if (data.schema !== 'purpclaw-skill-graph/v1') {
      throw new SkillGraphError(
        `data.schema must be "purpclaw-skill-graph/v1", got ${JSON.stringify(data.schema)}`,
        'corrupt'
      );
    }
    if (data.version !== 1) {
      throw new SkillGraphError(`unsupported version: ${data.version}`, 'corrupt');
    }
    if (!Array.isArray(data.skills)) {
      throw new SkillGraphError('data.skills must be an array', 'corrupt');
    }
    const g = new SkillGraph();
    g.addSkills(data.skills);
    return g;
  }

  // ── private ─────────────────────────────────────────────────────────

  _findCycles() {
    const cycles = [];
    const visited = new Set();
    const visiting = new Set();
    const trail = [];
    const visit = (id) => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        const startIdx = trail.indexOf(id);
        if (startIdx >= 0) {
          cycles.push([...trail.slice(startIdx), id]);
        }
        return;
      }
      visiting.add(id);
      trail.push(id);
      const skill = this._skills.get(id);
      if (skill) {
        for (const req of skill.requires) {
          if (this._skills.has(req)) {
            visit(req);
          } else if (this._producesIndex.has(req)) {
            visit(this._producesIndex.get(req).values().next().value);
          }
        }
      }
      trail.pop();
      visiting.delete(id);
      visited.add(id);
    };
    for (const id of this._skills.keys()) visit(id);
    return cycles;
  }

  _findMissing() {
    const missing = [];
    for (const skill of this._skills.values()) {
      for (const req of skill.requires) {
        if (!this._skills.has(req) && !this._producesIndex.has(req)) {
          missing.push([skill.id, req]);
        }
      }
    }
    return missing;
  }
}

/**
 * Load the seed catalog at `<repo>/data/registries/skills/catalog.json`
 * (or the supplied path) and return a SkillGraph.
 */
function loadSeedCatalog({ path: explicitPath } = {}) {
  const defaultPath = path.resolve(__dirname, '..', '..', 'data', 'registries', 'skills', 'catalog.json');
  const p = explicitPath || defaultPath;
  if (!fs.existsSync(p)) {
    return null;
  }
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  return SkillGraph.loadJSON(data);
}

module.exports = {
  SkillGraph,
  SkillGraphError,
  validateSkillShape,
  loadSeedCatalog,
};
