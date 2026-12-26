'use strict';
/**
 * lib/slash-registry.js — SLASH BINDING REGISTRY ENDPOINTS (single source of truth)
 *
 * GET  /api/registry/commands      → the 6 slash commands
 * GET  /api/registry/agents        → souls from agent roster
 * GET  /api/registry/skills        → skill registry
 * GET  /api/registry/tools         → tool registry, grouped by namespace
 * GET  /api/registry/instructions  → instruction templates
 *
 * All dynamic — generated from live registries. Add a soul, it appears in
 * /agent with zero code.
 */

function loadAgents() {
  try {
    const roster = require('./agent-roster-loader') || null;
    return null; // loader resolved below via unified_api's loadAgentRoster injection
  } catch { return null; }
}

function createSlashRegistry(deps = {}) {
  const { loadAgentRoster, TOOLS, skillRegistry } = deps;
  const { SoulRegistry } = require('./soul-registry');
  const { resolveSoulVoiceProfile } = require('./soul-voice-profile');
  const souls = new SoulRegistry();

  function textValue(value) {
    if (Array.isArray(value)) return value.join('; ');
    return value == null ? '' : String(value);
  }

  function agents() {
    try {
      const roster = loadAgentRoster ? loadAgentRoster() : [];
      return (roster || []).map(a => {
        const key = String(a.key || a.id || a.name || '').toLowerCase();
        const soul = souls.get(key) || Object.values(souls.souls)
          .find(item => String(item.name || '').toLowerCase() === String(a.name || '').toLowerCase()) || {};
        return {
          id: a.key || a.id || a.name,
          name: soul.name || a.name || a.id,
          desc: soul.role || a.role || a.description || a.division || '',
          icon: soul.emoji || a.emoji || '🤖',
          model: a.model || null,
          tools: Array.isArray(a.tools) ? a.tools.length : null,
          soul: a.soul || soul.name || a.name || a.id,
          division: soul.division || a.division || null,
          role: soul.title || soul.role || a.role || null,
          wants: textValue(soul.wants),
          needs: textValue(soul.needs),
          goals: textValue(soul.goals),
          wishes: textValue(soul.wishes || soul.dream),
          soulDescription: textValue(soul.role || a.description),
          voice: textValue(soul.voice),
          voiceProfile: resolveSoulVoiceProfile(key, soul),
        };
      });
    } catch { return []; }
  }

  function skills() {
    try {
      const list = skillRegistry && skillRegistry.list ? skillRegistry.list() : [];
      return (list || []).map(s => ({
        id: s.id || s.name,
        name: s.name || s.id,
        desc: s.description || s.desc || '',
        steps: Array.isArray(s.steps) ? s.steps.length : (s.stepCount || null),
        allowTools: s.allowTools || null,
      }));
    } catch { return []; }
  }

  function tools() {
    try {
      const all = TOOLS.list().map(t => ({
        id: t.function?.name || t.name,
        name: t.function?.name || t.name,
        ns: (t.function?.name || t.name).split(/[_.]/)[0],
        desc: (t.function?.description || '').slice(0, 90),
        risk: t.risk || 'normal',
      }));
      // group by namespace
      const byNs = {};
      for (const t of all) (byNs[t.ns] = byNs[t.ns] || []).push(t);
      return { flat: all, grouped: byNs };
    } catch { return { flat: [], grouped: {} }; }
  }

  function instructions() {
    // Instruction templates: workspace/instructions/*.md if present
    const fs = require('fs'); const path = require('path');
    const dir = path.join(process.cwd(), 'workspace', 'instructions');
    try {
      return fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => ({
        id: f.replace(/\.md$/, ''),
        name: f.replace(/\.md$/, ''),
        desc: '',
        template: fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 4000),
      }));
    } catch { return []; }
  }

  const COMMANDS = [
    { cmd: 'agent',       icon: '🧠', hint: 'Bind a soul/persona to this turn',     leaseAction: 'ASSIGN_AGENT' },
    { cmd: 'skill',       icon: '⚡', hint: 'Run a skill procedure',                leaseAction: 'RUN_SKILL' },
    { cmd: 'tool',        icon: '🔧', hint: 'Bind an explicit capability',          leaseAction: 'RUN_TOOL' },
    { cmd: 'instruction', icon: '📝', hint: 'Inject an instruction template',       leaseAction: null },
    { cmd: 'workflow',    icon: '🕸️', hint: 'Run a workflow DAG',                  leaseAction: 'RUN_WORKFLOW' },
    { cmd: 'goal',        icon: '🎯', hint: 'Start an autonomous goal',            leaseAction: 'START_GOAL' },
    { cmd: 'judge',       icon: '⚖️', hint: 'Repo Judge: audit completion claims',  leaseAction: 'RUN_REPO_JUDGE' },
    { cmd: 'audit',       icon: '🔍', hint: 'Run-on audit + self-repair pipeline',  leaseAction: null },
  ];

  return {
    commands: () => COMMANDS,
    agents, skills,
    tools: () => tools(),
    instructions: () => instructions(),
  };
}

module.exports = { createSlashRegistry };
