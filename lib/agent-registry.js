'use strict';

/**
 * Canonical agent registry reader.
 *
 * The generated file is the stable machine surface. If it is missing during
 * development, fall back to the generator's in-memory build.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// Candidate registry paths. Under Next's bundler __dirname is virtualized, so
// __dirname-relative resolution fails silently → empty roster. Try cwd too
// (the app + CLI both run from the repo root).
const REGISTRY_CANDIDATES = [
  path.join(ROOT, 'agents', 'AGENT_REGISTRY.json'),
  path.join(process.cwd(), 'agents', 'AGENT_REGISTRY.json'),
];
const REGISTRY_PATH = REGISTRY_CANDIDATES[0]; // primary (kept for external refs)
const SOUL_CANDIDATES = [...new Set([ROOT, process.cwd()])]
  .map(root => path.join(root, 'data', 'registries', 'registry', 'souls.json'));

function normalizeAgent(a) {
  return {
    key: String(a.key || a.id || a.name || '').toLowerCase(),
    name: a.name || a.key || a.id,
    type: a.type || 'unknown',
    division: a.division || null,
    role: a.role || null,
    model: a.model || null,
    emoji: a.emoji || null,
    tier: typeof a.tier === 'number' ? a.tier : (a.tier != null ? parseInt(a.tier, 10) : null),
    file: a.file || null,
    sources: a.sources || (a.file ? [a.file] : []),
    skills: Array.isArray(a.skills) ? a.skills.map(String) : [],
    pairedSkills: Array.isArray(a.pairedSkills) ? a.pairedSkills.map(String) : [],
    soul: a.soul || null,
    collectedDefinitions: a.collectedDefinitions || [],
  };
}

let registryCache = null;
let registryCacheAt = 0;

function readRegistry() {
  if (registryCache && Date.now() - registryCacheAt < 30000) return registryCache;
  for (const candidate of SOUL_CANDIDATES) {
    try {
      const canonical = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const values = canonical.souls;
      if (!values || typeof values !== 'object') throw new Error('SOUL_REGISTRY_INVALID');
      const rows = Array.isArray(values) ? values : Object.entries(values).map(([id, soul]) => ({ ...soul, id }));
      if (!rows.length) throw new Error('SOUL_REGISTRY_EMPTY');
      const seen = new Set();
      const older = REGISTRY_CANDIDATES.map(file => {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')).agents || []; } catch { return []; }
      }).flat();
      const agents = rows.map(soul => {
        const key = String(soul.id || '').toLowerCase();
        if (!key || seen.has(key)) throw new Error(`SOUL_ID_INVALID_OR_DUPLICATE:${key}`);
        seen.add(key);
        const prior = older.find(agent => String(agent.key || agent.id || '').toLowerCase() === key) || {};
        return { ...prior, key, name: soul.name || soul.id, division: soul.division,
          role: soul.role || soul.title, emoji: soul.emoji || prior.emoji,
          type: prior.type || 'canonical-soul', soul,
          pairedSkills: soul.paired_skills || soul.pairedSkills || [],
          skills: [...new Set([...(prior.skills || []), ...(soul.paired_skills || soul.pairedSkills || [])])],
          sources: [...new Set([...(prior.sources || []), path.relative(ROOT, candidate)])] };
      });
      // Imported persona definitions are native members too. Exact IDs merge
      // with canonical souls; genuinely additional IDs retain their own source.
      for (const directory of ['organisation/agents/agents', 'agent_work/agents/root']) {
        for (const definition of require('./agent-personas').loadPersonas(path.join(ROOT, directory))) {
          if (seen.has(definition.key)) continue;
          seen.add(definition.key);
          agents.push({ ...definition, type: 'persona', skills: definition.tools || [],
            pairedSkills: [], sources: [directory], soul: null });
        }
      }
      const importedHashes = new Map();
      for (const record of require('./collected-definitions').collected('agents')) {
        const declared = record.id.toLowerCase();
        const alias = String(record.metadata.is_alias_of || '').toLowerCase();
        const binding = String(record.metadata.binds_to_soul || '').toLowerCase();
        const fingerprint = String(record.originalHash || record.sha256).toLowerCase();
        let agent = agents.find(item => item.key === declared) ||
          (alias ? agents.find(item => item.key === alias) : null) || importedHashes.get(fingerprint);
        if (!agent && binding) agent = agents.find(item => item.key === binding);
        if (!agent && /-config$/.test(declared)) {
          const sibling = declared.replace(/-config$/, '-agent');
          agent = agents.find(item => item.key === sibling ||
            (item.collectedDefinitions || []).some(definition => definition.declaredId.toLowerCase() === sibling));
        }
        if (!agent) {
          const key = declared;
          agent = { key, name: record.metadata.name || record.metadata.title || record.id,
            role: record.metadata.mission || record.metadata.role || '',
            division: record.metadata.division || 'UNASSIGNED', type: 'collected-persona',
            sources: [], skills: [], pairedSkills: [], soul: record.metadata };
          agents.push(agent);
          seen.add(key);
        }
        importedHashes.set(fingerprint, agent);
        agent.sources = [...new Set([...(agent.sources || []), record.main])];
        agent.collectedDefinitions = [...(agent.collectedDefinitions || []), {
          source: record.source, path: record.main, declaredId: record.id,
          originalPath: record.originalPath, sha256: record.sha256,
          metadata: record.metadata, instructions: record.text }];
      }
      for (const record of require('./collected-definitions').collected('skills')) {
        const binding = String(record.metadata.binds_to_soul || '').trim().toLowerCase();
        const agent = agents.find(item => item.key === binding);
        if (!agent) continue;
        const skillId = `${record.source}--${record.id}`;
        agent.pairedSkills = [...new Set([...(agent.pairedSkills || []), skillId])];
        agent.skills = [...new Set([...(agent.skills || []), skillId])];
      }
      registryCache = { schema: 'purpclaw.agent-registry.v1', version: canonical.version,
        updated: canonical.updated, total: agents.length, source: 'CANONICAL_SOUL_REGISTRY',
        by_type: agents.reduce((out, agent) => { out[agent.type] = (out[agent.type] || 0) + 1; return out; }, {}),
        by_division: agents.reduce((out, agent) => { const division = agent.division || 'UNASSIGNED'; out[division] = (out[division] || 0) + 1; return out; }, {}),
        agents };
      registryCacheAt = Date.now();
      return registryCache;
    } catch (error) { console.warn(`[agent-registry] Canonical source unavailable at ${candidate}: ${error.message}`); }
  }
  for (const candidate of REGISTRY_CANDIDATES) {
    try {
      registryCache = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      registryCacheAt = Date.now();
      return registryCache;
    } catch { /* try next */ }
  }
  {
    try {
      registryCache = eval('require')(path.join(process.cwd(), 'tools', 'scripts', 'sync-agents.js')).build();
      registryCacheAt = Date.now();
      return registryCache;
    } catch {
      return {
        schema: 'purpclaw.agent-registry.v1',
        version: null,
        total: 0,
        agents: [],
      };
    }
  }
}

function listAgents() {
  const reg = readRegistry();
  return (reg.agents || []).map(normalizeAgent).filter(a => a.key);
}

function getAgent(id) {
  const key = String(id || '').toLowerCase();
  return listAgents().find(a => a.key === key || String(a.name || '').toLowerCase() === key) || null;
}

module.exports = { ROOT, REGISTRY_PATH, readRegistry, listAgents, getAgent };
