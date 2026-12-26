'use strict';

const path = require('path');
const fs = require('fs');
const AGENTS = require('./agent-registry');

const FILE = path.resolve(__dirname, '..', 'registry', 'agent-roles.json');

function load() {
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const seen = new Set();
  for (const role of data.roles || []) {
    if (!role.role_id || seen.has(role.role_id)) throw new Error(`duplicate or missing agent role: ${role.role_id}`);
    if (!AGENTS.getAgent(role.canonical_agent)) throw new Error(`agent role ${role.role_id} references unknown Soul ${role.canonical_agent}`);
    seen.add(role.role_id);
  }
  return data;
}

function listRoles() {
  return load().roles.map(role => ({
    roleId: role.role_id,
    label: role.label,
    canonicalAgent: role.canonical_agent,
    reason: role.reason,
  }));
}

function resolve(value) {
  const requested = String(value || '').trim().toLowerCase();
  if (!requested) return null;
  const role = listRoles().find(item => item.roleId === requested);
  if (role) {
    const agent = AGENTS.getAgent(role.canonicalAgent);
    return {
      requested,
      requestedRole: role.roleId,
      canonicalAgent: agent.key,
      canonicalName: agent.name,
      source: 'role-map',
    };
  }
  const agent = AGENTS.getAgent(requested);
  if (!agent) return null;
  return {
    requested,
    requestedRole: null,
    canonicalAgent: agent.key,
    canonicalName: agent.name,
    source: 'canonical-agent',
  };
}

function resolveAssignments(values) {
  const assignments = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const assignment = resolve(value);
    if (!assignment || seen.has(assignment.canonicalAgent)) continue;
    seen.add(assignment.canonicalAgent);
    assignments.push(assignment);
  }
  return assignments;
}

module.exports = { FILE, load, listRoles, resolve, resolveAssignments };
