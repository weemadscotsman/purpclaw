'use strict';

/**
 * lib/team-roster.js
 * ══════════════════════════════════════════════════════════════
 * PurpClaw Team Roster — persistent role identity for formed teams.
 *
 * Extends `lib/team-formation.js` with disk-backed role slots. The
 * "ephemeral" team formation picks a fresh team on every task; the
 * "persistent" formation remembers which souls held which roles
 * across tasks, so a soul that's been the "lead" on a previous task
 * stays the lead on the next one (capped by the task's keyword score).
 *
 * Stolen from MiniMax's "Agent Teams with stable role identity"
 * (the user-facing win: agents remember their role, they don't reset
 * every task, more coherent team behaviour).
 *
 * On-disk format (one file per roster):
 *   <root>/team-roster.json
 *   {
 *     "schema": "purpclaw-team-roster/v1",
 *     "version": 1,
 *     "updatedAt": <epoch_ms>,
 *     "activeRoles": {
 *       "lead":     { "soulId": "...", "name": "...", "since": <ms> },
 *       "executor": { "soulId": "...", "name": "...", "since": <ms> },
 *       "reviewer": { "soulId": "...", "name": "...", "since": <ms> },
 *       "supporter":{ "soulId": "...", "name": "...", "since": <ms> }
 *     },
 *     "history": [
 *       { "task": "...", "formedAt": <ms>, "members": [...] }
 *     ]
 *   }
 *
 * The "activeRoles" map is the stable identity — a soul in a slot
 * stays there until either (a) the soul is replaced by a new formation,
 * (b) the soul is explicitly cleared, or (c) the file is missing.
 * The "history" log records every formation event with a cap so the
 * file doesn't grow unbounded.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROSTER_SCHEMA = 'purpclaw-team-roster/v1';
const ROSTER_VERSION = 1;
const HISTORY_CAP = 50; // last N formations kept in history
const VALID_ROLES = ['lead', 'executor', 'reviewer', 'supporter'];

class TeamRosterError extends Error {
  constructor(message, kind = 'runtime') {
    super(message);
    this.name = 'TeamRosterError';
    this.kind = kind;
  }
}

function defaultRosterPath(root) {
  return path.join(root || path.join(os.homedir(), '.purpclaw', 'teams'), 'team-roster.json');
}

/**
 * Validate a roster role entry. Throws on shape mismatch.
 */
function validateRoleEntry(role, entry, idx) {
  if (!entry || typeof entry !== 'object') {
    throw new TeamRosterError(`activeRoles.${role} is not an object`, 'corrupt');
  }
  if (typeof entry.soulId !== 'string' || entry.soulId.length === 0) {
    throw new TeamRosterError(`activeRoles.${role}.soulId must be a non-empty string`, 'corrupt');
  }
  if (typeof entry.name !== 'string') {
    throw new TeamRosterError(`activeRoles.${role}.name must be a string`, 'corrupt');
  }
  if (typeof entry.since !== 'number' || entry.since < 0) {
    throw new TeamRosterError(`activeRoles.${role}.since must be a positive number`, 'corrupt');
  }
}

/**
 * Validate a full roster object. Throws on shape mismatch.
 */
function validateRoster(roster) {
  if (!roster || typeof roster !== 'object') {
    throw new TeamRosterError('roster is not an object', 'corrupt');
  }
  if (roster.schema !== ROSTER_SCHEMA) {
    throw new TeamRosterError(`roster.schema must be "${ROSTER_SCHEMA}", got ${JSON.stringify(roster.schema)}`, 'corrupt');
  }
  if (roster.version !== ROSTER_VERSION) {
    throw new TeamRosterError(`roster.version must be ${ROSTER_VERSION}`, 'corrupt');
  }
  if (typeof roster.updatedAt !== 'number') {
    throw new TeamRosterError('roster.updatedAt must be a number', 'corrupt');
  }
  if (!roster.activeRoles || typeof roster.activeRoles !== 'object') {
    throw new TeamRosterError('roster.activeRoles must be an object', 'corrupt');
  }
  for (const [role, entry] of Object.entries(roster.activeRoles)) {
    if (entry !== null) validateRoleEntry(role, entry, 0);
  }
  for (const role of VALID_ROLES) {
    if (!(role in roster.activeRoles)) {
      throw new TeamRosterError(`roster.activeRoles missing role "${role}"`, 'corrupt');
    }
  }
  if (!Array.isArray(roster.history)) {
    throw new TeamRosterError('roster.history must be an array', 'corrupt');
  }
}

/**
 * Build an empty roster.
 */
function emptyRoster({ updatedAt = Date.now() } = {}) {
  return {
    schema: ROSTER_SCHEMA,
    version: ROSTER_VERSION,
    updatedAt,
    activeRoles: {
      lead: null, executor: null, reviewer: null, supporter: null,
    },
    history: [],
  };
}

/**
 * TeamRoster — disk-backed role storage.
 *
 *   r = new TeamRoster({ path: 'C:\\path\\to\\team-roster.json' });
 *   await r.load();           // reads from disk, or empty roster if missing
 *   r.applyFormation(team);   // writes new roles to activeRoles + history
 *   r.activeRoles;            // { lead, executor, reviewer, supporter }
 *   await r.save();
 *   r.clear();                // wipe everything
 */
class TeamRoster {
  /**
   * @param {object} [opts]
   * @param {string} [opts.path]   explicit roster file path
   * @param {string} [opts.root]   directory; path defaults to <root>/team-roster.json
   */
  constructor(opts = {}) {
    this.path = opts.path || defaultRosterPath(opts.root);
    this._roster = emptyRoster();
    this._dirty = false;
  }

  /** Where the roster lives on disk. */
  filePath() { return this.path; }

  /** True if the roster file exists. */
  exists() {
    try { fs.accessSync(this.path, fs.constants.R_OK); return true; }
    catch { return false; }
  }

  /**
   * Read the roster from disk. If the file is missing, the in-memory
   * roster becomes empty (and is not marked dirty). If the file is
   * corrupt, throws.
   */
  load() {
    if (!this.exists()) {
      this._roster = emptyRoster();
      this._dirty = false;
      return this._roster;
    }
    const text = fs.readFileSync(this.path, 'utf8');
    const parsed = JSON.parse(text);
    validateRoster(parsed);
    this._roster = parsed;
    this._dirty = false;
    return this._roster;
  }

  /**
   * Persist the in-memory roster to disk (fsync). mkdirSync the parent
   * if needed.
   */
  save() {
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const text = JSON.stringify(this._roster, null, 2);
    const fd = fs.openSync(this.path, 'w');
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this._dirty = false;
    return this.path;
  }

  /** Current in-memory roster (read-only — use applyFormation to mutate). */
  get activeRoles() { return this._roster.activeRoles; }
  get history() { return this._roster.history; }
  get updatedAt() { return this._roster.updatedAt; }
  get dirty() { return this._dirty; }

  /**
   * Apply a TeamFormation result to the roster:
   *   - Replaces the soul in each filled role slot (records `since`).
   *   - Leaves empty slots as `null` (no replacement, no record).
   *   - Appends a history entry with the task + timestamp + member summary.
   *   - Updates `updatedAt` to now.
   *   - Marks dirty so callers know to save.
   *
   * Returns the in-memory roster after the update.
   */
  applyFormation(teamFormation, { formedAt = Date.now() } = {}) {
    if (!teamFormation || typeof teamFormation !== 'object') {
      throw new TeamRosterError('applyFormation: team must be an object');
    }
    const formation = teamFormation.formation || {};
    const replaced = [];
    for (const role of VALID_ROLES) {
      const member = formation[role];
      if (member) {
        const prior = this._roster.activeRoles[role];
        if (prior && prior.soulId !== member.id) replaced.push({ role, from: prior.soulId, to: member.id });
        this._roster.activeRoles[role] = {
          soulId: member.id,
          name: member.name,
          since: formedAt,
        };
      }
      // Empty slots stay null — no replacement.
    }
    // Append a history entry (capped at HISTORY_CAP).
    this._roster.history.push({
      task: teamFormation.task || '',
      formedAt,
      members: (teamFormation.members || []).map((m) => ({ id: m.id, name: m.name, role: m.role })),
      replaced,
    });
    if (this._roster.history.length > HISTORY_CAP) {
      this._roster.history = this._roster.history.slice(-HISTORY_CAP);
    }
    this._roster.updatedAt = formedAt;
    this._dirty = true;
    return this._roster;
  }

  /**
   * Hydrate role preferences: returns a map of { role: soulId } from the
   * persisted active roles. Used by `formTeam` to bias the formation
   * toward keeping the same soul in the same role when their score is
   * competitive.
   */
  hydrate() {
    const out = {};
    for (const role of VALID_ROLES) {
      const entry = this._roster.activeRoles[role];
      out[role] = entry ? entry.soulId : null;
    }
    return out;
  }

  /**
   * Wipe everything in memory. Caller must `save()` to persist.
   */
  clear() {
    this._roster = emptyRoster();
    this._dirty = true;
    return this._roster;
  }

  /**
   * Return a summary suitable for printing. Stable, JSON-serializable.
   */
  summary() {
    const filled = Object.entries(this._roster.activeRoles)
      .filter(([, v]) => v !== null)
      .map(([role, v]) => ({ role, soulId: v.soulId, name: v.name, since: v.since }));
    return {
      path: this.path,
      updatedAt: this._roster.updatedAt,
      filledSlots: filled.length,
      totalSlots: VALID_ROLES.length,
      activeRoles: this._roster.activeRoles,
      historySize: this._roster.history.length,
      historyCap: HISTORY_CAP,
    };
  }
}

module.exports = {
  TeamRoster,
  TeamRosterError,
  ROSTER_SCHEMA,
  ROSTER_VERSION,
  HISTORY_CAP,
  VALID_ROLES,
  defaultRosterPath,
  validateRoster,
  validateRoleEntry,
  emptyRoster,
};
