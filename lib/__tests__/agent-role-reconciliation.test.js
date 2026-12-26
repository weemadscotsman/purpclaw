'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-agent-role-test-'));
process.env.PURPCLAW_STATE_DIR = stateDir;
process.env.PURPCLAW_DATA = stateDir;
process.env.PURPCLAW_EVENTBUS = 'off';

try {
  const ROOT = path.resolve(__dirname, '..', '..');
  const AGENTS = require('../agent-registry');
  const ROLES = require('../agent-role-resolver');
  const ENVELOPE = require('../mission-envelope');
  const MISSIONS = require('../missions');

  const roster = AGENTS.listAgents();
  assert.equal(roster.length, 44, 'canonical Soul roster must contain 44 real agents');
  assert(roster.every(agent => !agent.key.endsWith('-agent')), 'capability pseudo-agents leaked into Soul roster');

  const roles = ROLES.listRoles();
  assert.equal(roles.length, 8, 'composer must expose the eight canonical role aliases');
  for (const role of roles) {
    assert(AGENTS.getAgent(role.canonicalAgent), `${role.roleId} points to an unknown Soul`);
  }

  const normalized = ENVELOPE.normalize({ agents: ['planner', 'builder', 'ghost'] });
  assert.deepEqual(
    normalized.agentAssignments.map(item => item.canonicalAgent),
    ['navigator', 'robot', 'ghost']
  );
  assert(ENVELOPE.toPromptBlock(normalized).includes('planner → NAVIGATOR'));
  assert(ENVELOPE.toPromptBlock(normalized).includes('builder → ROBOT'));

  const recorded = MISSIONS.record({
    prompt: 'role reconciliation acceptance',
    envelope: normalized,
    result: 'ok',
    toolCalls: [],
  });
  const durable = MISSIONS.get(recorded.missionId);
  assert.deepEqual(durable.envelope.agentAssignments, normalized.agentAssignments,
    'resolved Soul assignments must survive in the durable mission ledger');

  const api = fs.readFileSync(path.join(ROOT, 'unified_api.js'), 'utf8');
  const rosterLoader = api.slice(api.indexOf('function loadAgentRoster()'), api.indexOf('async function ps('));
  assert(rosterLoader.includes("require('./lib/agent-registry')"), 'API does not use the canonical Soul registry');
  assert(!rosterLoader.includes('agent_profiles.json'), 'API still builds a second roster from agent_profiles.json');
  assert(api.includes("require('./lib/agent-role-resolver').listRoles()"), 'API does not publish role aliases');

  const cockpit = fs.readFileSync(path.join(ROOT, 'public', 'cockpit.html'), 'utf8');
  assert(cockpit.includes('reg.roles.map'), 'cockpit does not hydrate composer roles from the API');
  assert(cockpit.includes('MISSION HISTORY'), 'agent detail does not render durable mission history');

  console.log('agent role reconciliation: OK (8 roles → 44 Souls, durable assignment + canonical API/cockpit)');
} finally {
  fs.rmSync(stateDir, { recursive: true, force: true });
}
