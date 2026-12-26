'use strict';

/**
 * SPEC-010: Team Coordination
 *
 * Multi-agent teams with explicit role assignment, shared context,
 * dependency tracking, and structured handoff between agents.
 *
 * Architecture:
 *   - teams registry: teamId → team state
 *   - roles: named slots (architect, builder, reviewer, ...)
 *   - handoffs: trigger → callback chains
 *   - broadcast: fan-out to all roles
 */

const fs   = require('fs');
const path = require('path');

const ROOT = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW';
const DIR  = path.join(ROOT, '.purpclaw', 'teams');

function safeMkdir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function teamPath(teamId) {
  return path.join(DIR, teamId + '.json');
}

// ── Team lifecycle ─────────────────────────────────────────────────────────────

/**
 * Create a team.
 * @param {object} opts
 * @param {string} opts.teamId   - unique team identifier
 * @param {object} opts.roles    - { roleName: { agent, scope } }
 * @param {Array}  opts.handoffs - [{ from, to, trigger }]
 * @param {Array}  [opts.sharedContext] - initial shared context
 */
function createTeam({ teamId, roles = {}, handoffs = [], sharedContext = [] }) {
  safeMkdir();
  const team = {
    teamId,
    roles: {},           // roleName → { agent, scope, status, context }
    handoffs: [],        // [{ from, to, trigger, fired }]
    sharedContext,       // shared context entries
    broadcasts: [],       // all broadcast messages
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  for (const [name, config] of Object.entries(roles)) {
    team.roles[name] = {
      agent: config.agent || null,
      scope: config.scope || '',
      status: 'idle',
      context: [],
    };
  }
  for (const h of handoffs) {
    team.handoffs.push({ from: h.from, to: h.to, trigger: h.trigger, fired: false, firedAt: null });
  }

  fs.writeFileSync(teamPath(teamId), JSON.stringify(team, null, 2));
  return team;
}

/**
 * Load a team.
 */
function getTeam(teamId) {
  try {
    return JSON.parse(fs.readFileSync(teamPath(teamId), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Save a team.
 */
function _save(team) {
  team.updatedAt = new Date().toISOString();
  fs.writeFileSync(teamPath(team.teamId), JSON.stringify(team, null, 2));
  return team;
}

// ── Role assignment ───────────────────────────────────────────────────────────

/**
 * Assign a task to a role.
 * @param {string} teamId
 * @param {string} role
 * @param {string} task
 * @returns {object} updated role
 */
function assign(teamId, role, task) {
  const team = getTeam(teamId);
  if (!team) throw new Error('Team not found: ' + teamId);
  if (!team.roles[role]) throw new Error('Role not found: ' + role);

  team.roles[role].task = task;
  team.roles[role].status = 'working';
  team.roles[role].assignedAt = new Date().toISOString();
  return _save(team).roles[role];
}

/**
 * Get current task for a role.
 */
function getTask(teamId, role) {
  const team = getTeam(teamId);
  return team?.roles?.[role]?.task || null;
}

// ── Handoff ─────────────────────────────────────────────────────────────────

/**
 * Signal that a role is done and trigger handoff to next role.
 * @param {string} teamId
 * @param {string} fromRole
 * @param {object} [context] - context to pass to next role
 * @returns {Array} handoffs that fired
 */
function handoff(teamId, fromRole, context = {}) {
  const team = getTeam(teamId);
  if (!team) throw new Error('Team not found: ' + teamId);

  const fired = [];
  for (const h of team.handoffs) {
    if (h.from === fromRole && !h.fired) {
      h.fired = true;
      h.firedAt = new Date().toISOString();
      h.context = context;

      // Update target role status
      if (team.roles[h.to]) {
        team.roles[h.to].status = 'ready';
        // Append context — sharedContext can be array or object or null
        const incoming = Array.isArray(context.sharedContext)
          ? context.sharedContext
          : context.sharedContext ? [context.sharedContext]
          : [];
        team.roles[h.to].context = [
          ...(team.roles[h.to].context || []),
          ...incoming,
        ];
        if (context.task) team.roles[h.to].task = context.task;
      }

      fired.push({ from: h.from, to: h.to, trigger: h.trigger, context });
    }
  }

  team.roles[fromRole].status = 'done';
  _save(team);
  return fired;
}

/**
 * Get handoff status for a team.
 */
function getHandoffs(teamId) {
  const team = getTeam(teamId);
  return team?.handoffs || [];
}

// ── Broadcast ────────────────────────────────────────────────────────────────

/**
 * Broadcast a message to all roles.
 * @param {string} teamId
 * @param {string} message
 * @param {Array}  [tags]   - optional tags
 * @returns {object} broadcast record
 */
function broadcast(teamId, message, tags = []) {
  const team = getTeam(teamId);
  if (!team) throw new Error('Team not found: ' + teamId);

  const record = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    message,
    tags,
    from: null,
    timestamp: new Date().toISOString(),
  };
  team.broadcasts.push(record);
  _save(team);
  return record;
}

/**
 * Get all broadcasts for a team.
 */
function getBroadcasts(teamId) {
  const team = getTeam(teamId);
  return team?.broadcasts || [];
}

// ── Status ──────────────────────────────────────────────────────────────────

/**
 * Get full team status.
 */
function status(teamId) {
  const team = getTeam(teamId);
  if (!team) return null;
  return {
    teamId: team.teamId,
    status: team.status,
    roles: Object.entries(team.roles).map(([name, r]) => ({
      name, status: r.status, scope: r.scope, agent: r.agent,
    })),
    completedHandoffs: team.handoffs.filter(h => h.fired).length,
    totalHandoffs: team.handoffs.length,
    broadcastCount: team.broadcasts.length,
  };
}

/**
 * Delete a team.
 */
function deleteTeam(teamId) {
  try { fs.unlinkSync(teamPath(teamId)); } catch {}
}

// ── Module API ───────────────────────────────────────────────────────────────

module.exports = { createTeam, getTeam, assign, getTask, handoff, getHandoffs, broadcast, getBroadcasts, status, deleteTeam, DIR };
