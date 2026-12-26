'use strict';

/**
 * lib/skills-graph.js — Skills Dependency Graph + Provenance + Preprocessing
 * Ports:
 *   - Hermes agent/learning_graph.py (SkillNode, edges, lexical memory links)
 *   - Hermes tools/skill_provenance.py (write origin tracking)
 *   - Hermes agent/skill_preprocessing.py (template vars, inline shell)
 *
 * Features:
 * - Graph: nodes (skills) + edges (related_skills)
 * - Circular dep detection, topological sort
 * - Memory→skill lexical links
 * - Provenance: foreground/background_review/agent-created/community
 * - Template vars: ${SKILL_DIR}, ${SESSION_ID}
 * - Inline shell expansion: !`date +%Y` style
 */

const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');

const PURP_DIR   = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const SKILLS_DIR = path.join(PURP_DIR, 'skills');
const GRAPH_FILE = path.join(PURP_DIR, 'skills-graph.json');

// ── Skill Node ────────────────────────────────────────────────────────────────

class SkillNode {
  constructor(name, data = {}) {
    this.name         = name;
    this.category     = data.category     || 'general';
    this.source       = data.source       || 'profile'; // profile|base|agent-created|community
    this.timestamp    = data.timestamp   || Date.now();
    this.useCount     = data.useCount    || 0;
    this.state        = data.state       || 'active';  // active|inactive|deleted
    this.createdBy    = data.createdBy   || null;
    this.pinned       = data.pinned      || false;
    this.related      = data.related     || [];
    this.provenance   = data.provenance  || 'foreground';
    this.version      = data.version     || '1.0.0';
    this.description  = data.description || '';
    this.tags         = data.tags        || [];
  }
}

// ── Skills Graph ─────────────────────────────────────────────────────────────

class SkillsGraph {
  constructor() {
    this.nodes    = new Map(); // name → SkillNode
    this.edges    = new Map(); // skillName → string[] (outgoing deps)
    this.reverse  = new Map(); // skillName → string[] (incoming deps / dependents)
    this.memory   = new Map(); // memoryId → { content, skills: string[] }
  }

  // ── Nodes ─────────────────────────────────────────────────────────────────

  addSkill(name, data = {}) {
    if (!this.nodes.has(name)) {
      this.nodes.set(name, new SkillNode(name, data));
    }
    if (!this.edges.has(name))    this.edges.set(name, []);
    if (!this.reverse.has(name)) this.reverse.set(name, []);
  }

  getSkill(name) {
    return this.nodes.get(name) || null;
  }

  addDep(from, to) {
    if (!this.edges.has(from)) this.edges.set(from, []);
    const deps = this.edges.get(from);
    if (!deps.includes(to)) deps.push(to);

    if (!this.reverse.has(to)) this.reverse.set(to, []);
    const rdeps = this.reverse.get(to);
    if (!rdeps.includes(from)) rdeps.push(from);
  }

  // ── Cycles ────────────────────────────────────────────────────────────────

  detectCycles() {
    const cycles = [];
    const visited = new Set();
    const stack   = new Set();

    const dfs = (node, path) => {
      if (stack.has(node)) {
        const cycleStart = path.indexOf(node);
        const cycle = path.slice(cycleStart);
        cycles.push([...cycle, node]);
        return;
      }
      if (visited.has(node)) return;
      visited.add(node);
      stack.add(node);
      path.push(node);
      for (const dep of (this.edges.get(node) || [])) {
        dfs(dep, [...path]);
      }
      stack.delete(node);
    };

    for (const node of this.nodes.keys()) {
      dfs(node, []);
    }

    // Deduplicate cycles (same cycle different entry points)
    const seen = new Set();
    return cycles.filter(cycle => {
      const key = cycle.slice().sort().join('→');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ── Topological Sort ─────────────────────────────────────────────────────

  topologicalSort() {
    const cycles = this.detectCycles();
    if (cycles.length > 0) {
      throw new Error(`Cannot sort: circular dependencies detected: ${cycles.map(c => c.join(' → ')).join('; ')}`);
    }

    const visited = new Set();
    const result  = [];

    const visit = (node) => {
      if (visited.has(node)) return;
      visited.add(node);
      for (const dep of (this.edges.get(node) || [])) {
        visit(dep);
      }
      result.push(node);
    };

    for (const node of this.nodes.keys()) {
      visit(node);
    }
    return result;
  }

  // ── Dependents ────────────────────────────────────────────────────────────

  getDependents(name) {
    return this.reverse.get(name) || [];
  }

  // ── Memory links ──────────────────────────────────────────────────────────

  /**
   * Link memory chunks to skills via lexical overlap.
   * Call after adding all skills.
   */
  buildMemoryLinks(memoryChunks) {
    for (const chunk of memoryChunks) {
      const content = (chunk.content || '').toLowerCase();
      const linked  = [];

      for (const [skillName, node] of this.nodes) {
        const desc = (node.description + ' ' + node.name + ' ' + node.tags.join(' ')).toLowerCase();
        // Check for keyword overlap
        const words = new Set(desc.split(/\W+/).filter(w => w.length > 3));
        const overlap = words.filter(w => content.includes(w));
        if (overlap.length >= 2) {
          linked.push(skillName);
          // Also add reverse link: skill → memory
          node.useCount = (node.useCount || 0) + 1;
        }
      }

      this.memory.set(chunk.id || chunk.name, {
        id:      chunk.id || chunk.name,
        content: chunk.content,
        skills:  linked,
      });
    }
  }

  // ── Import / Export ───────────────────────────────────────────────────────

  toJSON() {
    return {
      version:   1,
      exportedAt: new Date().toISOString(),
      nodes:     [...this.nodes.entries()].map(([k, v]) => [k, v]),
      edges:     [...this.edges.entries()],
      reverse:   [...this.reverse.entries()],
      memory:    [...this.memory.entries()],
    };
  }

  static fromJSON(json) {
    const g = new SkillsGraph();
    if (json.nodes)    for (const [k, v] of json.nodes)    g.nodes.set(k, v);
    if (json.edges)    for (const [k, v] of json.edges)    g.edges.set(k, v);
    if (json.reverse)  for (const [k, v] of json.reverse)  g.reverse.set(k, v);
    if (json.memory)   for (const [k, v] of json.memory)   g.memory.set(k, v);
    return g;
  }

  save() {
    fs.writeFileSync(GRAPH_FILE, JSON.stringify(this.toJSON(), null, 2));
    return GRAPH_FILE;
  }

  static load() {
    if (!fs.existsSync(GRAPH_FILE)) return new SkillsGraph();
    return SkillsGraph.fromJSON(JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8')));
  }
}

// ── Skill Preprocessing ──────────────────────────────────────────────────────

/**
 * Expand ${SKILL_DIR} and ${SESSION_ID} tokens in skill content.
 */
function expandTemplateVars(content, vars = {}) {
  const defaults = {
    SKILL_DIR:   vars.SKILL_DIR   || SKILLS_DIR,
    SESSION_ID:  vars.SESSION_ID || 'no-session',
    PURP_DIR,
    HOSTNAME:    os.hostname(),
    USER:        os.userInfo().username,
    DATE:        new Date().toISOString().slice(0, 10),
  };

  return content.replace(/\$\{(\w+)\}/g, (match, key) => {
    if (key in defaults)  return defaults[key];
    if (key in vars)      return vars[key];
    return match; // leave unresolved tokens as-is
  });
}

/**
 * Expand inline shell snippets: !`date +%Y`
 * Only runs if explicitly enabled in vars.
 */
function expandInlineShell(content, vars = {}) {
  if (!vars.ALLOW_SHELL_EXPAND) return content;

  return content.replace(/!`([^`\n]+)`/g, (match, cmd) => {
    try {
      const output = execSync(cmd, {
        cwd:    vars.CWD || os.homedir(),
        timeout: 5000,
        encoding: 'utf8',
        maxBuffer: 4000,
      }).trim().slice(0, 4000);
      return output;
    } catch (e) {
      return match; // leave failed commands as-is
    }
  });
}

/**
 * Full preprocessing pipeline.
 */
function preprocessSkillContent(content, vars = {}) {
  return expandInlineShell(expandTemplateVars(content, vars), vars);
}

// ── Provenance ──────────────────────────────────────────────────────────────

const PROVENANCE = {
  FOREGROUND:      'foreground',
  BACKGROUND_REVIEW:'background_review',
  AGENT_CREATED:   'agent-created',
  COMMUNITY:       'community',
};

let _currentProvenance = PROVENANCE.FOREGROUND;

function setProvenance(p) {
  _currentProvenance = p;
}

function getProvenance() {
  return _currentProvenance;
}

function resetProvenance() {
  _currentProvenance = PROVENANCE.FOREGROUND;
}

// ── Skill File Scanner ──────────────────────────────────────────────────────

/**
 * Scan SKILLS_DIR and build a graph from all skill files.
 * Respects related_skills frontmatter.
 */
function scanSkillsDir(graph, opts = {}) {
  const {
    roots = [[SKILLS_DIR, 'profile']],
  } = opts;

  for (const [root, source] of roots) {
    if (!fs.existsSync(root)) continue;

    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const category = entry.name;
      const skillDir = path.join(root, entry.name);

      let subEntries;
      try { subEntries = fs.readdirSync(skillDir); } catch { continue; }

      for (const sub of subEntries) {
        const skillPath = path.join(skillDir, sub, 'SKILL.md');
        if (!fs.existsSync(skillPath)) continue;

        let skillData;
        try {
          const content = fs.readFileSync(skillPath, 'utf8');
          skillData = parseSkillFrontmatter(content);
          skillData._rawPath = skillPath;
          skillData.category = category;
          skillData.source   = source;
        } catch { continue; }

        graph.addSkill(sub, skillData);

        // Add declared dependencies
        for (const dep of (skillData.related_skills || [])) {
          graph.addDep(sub, dep);
          if (!graph.nodes.has(dep)) {
            graph.addSkill(dep, { category: 'unknown', source: 'derived' });
          }
        }
      }
    }
  }

  return graph;
}

/**
 * Parse frontmatter from a SKILL.md file.
 * Returns { title, description, related_skills, category, tags, ... }
 */
function parseSkillFrontmatter(content) {
  const result = {};
  if (!content.startsWith('---')) return result;

  const end = content.indexOf('---', 3);
  if (end === -1) return result;

  const fm = content.slice(3, end);
  for (const line of fm.split('\n')) {
    const m = line.match(/^(\w+(?:_?\w+)*):\s*(.*)$/);
    if (!m) continue;
    const [, key, val] = m;
    result[key] = yamlValue(val.trim());
  }
  return result;
}

function yamlValue(v) {
  if (v === 'true')  return true;
  if (v === 'false') return false;
  if (v === 'null')  return null;
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
  }
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  return v;
}

// ── CLI helpers ─────────────────────────────────────────────────────────────

function cliBuildGraph() {
  const g = new SkillsGraph();
  scanSkillsDir(g);
  return g;
}

function cliShowDeps(name) {
  const g = SkillsGraph.load();
  const deps  = g.edges.get(name)  || [];
  const rdeps = g.reverse.get(name) || [];
  return { name, deps, dependents: rdeps };
}

function cliFindCycles() {
  const g = SkillsGraph.load();
  return g.detectCycles();
}

// ── Module ─────────────────────────────────────────────────────────────────

module.exports = {
  SkillsGraph,
  SkillNode,
  PROVENANCE,
  setProvenance,
  getProvenance,
  resetProvenance,
  expandTemplateVars,
  expandInlineShell,
  preprocessSkillContent,
  scanSkillsDir,
  parseSkillFrontmatter,
  cliBuildGraph,
  cliShowDeps,
  cliFindCycles,
  SKILLS_DIR,
  GRAPH_FILE,
};
