'use strict';
/**
 * lib/onboarding/onboarding-state.js — The ONE canonical hatch/adopt state machine.
 *
 * Every surface (Web, CLI, TUI, Mobile) reads this. Persistence is per-process
 * in-memory cache backed by an atomic file write. Loaded once per process;
 * mutations are atomic and event-emitted.
 *
 * State graph (canonical — see docs/PURPCLAW_ONBOARDING_BORN_ADOPTED_SPEC.md §2):
 *
 *   WELCOME → USER_PROFILE → NAME_PURPCLAW → PRIVACY_PROMISE → VAULT_INIT
 *     → TVG_G1_IDENTITY → TVG_G2_RUNTIME → TVG_G3_PRIVACY
 *     → HATCH_SEAL → HATCH_CELEBRATION → BIRTH_CERTIFICATE
 *     → ADOPTION_CEREMONY → ADOPTION_CERTIFICATE → WELCOME_PACK
 *     → COMPLETE
 *
 * Gates G1/G2/G3 must ALL pass before HATCH_SEAL can advance to HATCH_CELEBRATION.
 * Once COMPLETE, the machine is terminal; reset() is the only escape.
 *
 * No browser localStorage as source of truth (spec §6).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..', '..');
const PURPCLAW_DATA = process.env.PURPCLAW_DATA
  || process.env.OPENCLAUDE_CONFIG_DIR
  || path.join(ROOT, '.purpclaw');
const STATE_FILE = path.join(PURPCLAW_DATA, 'onboarding', 'state.json');
const STATE_SCHEMA = '1.0.0';

// Canonical state list. Order matters (used by some UIs that linear-render progress).
const STATES = Object.freeze([
  'WELCOME',
  'USER_PROFILE',
  'NAME_PURPCLAW',
  'PRIVACY_PROMISE',
  'VAULT_INIT',
  'TVG_G1_IDENTITY',
  'TVG_G2_RUNTIME',
  'TVG_G3_PRIVACY',
  'HATCH_SEAL',
  'HATCH_CELEBRATION',
  'BIRTH_CERTIFICATE',
  'ADOPTION_CEREMONY',
  'ADOPTION_CERTIFICATE',
  'WELCOME_PACK',
  'COMPLETE',
]);

const TERMINAL = 'COMPLETE';

// Allowed transitions. Anything not in this table is refused with a reason.
const EDGES = Object.freeze({
  WELCOME:             ['USER_PROFILE'],
  USER_PROFILE:        ['NAME_PURPCLAW'],
  NAME_PURPCLAW:       ['PRIVACY_PROMISE'],
  PRIVACY_PROMISE:     ['VAULT_INIT'],
  VAULT_INIT:          ['TVG_G1_IDENTITY'],
  TVG_G1_IDENTITY:     ['TVG_G2_RUNTIME'],
  TVG_G2_RUNTIME:      ['TVG_G3_PRIVACY'],
  TVG_G3_PRIVACY:      ['HATCH_SEAL'],
  HATCH_SEAL:          ['HATCH_CELEBRATION'],   // requires G1+G2+G3 all pass
  HATCH_CELEBRATION:   ['BIRTH_CERTIFICATE'],
  BIRTH_CERTIFICATE:   ['ADOPTION_CEREMONY'],
  ADOPTION_CEREMONY:   ['ADOPTION_CERTIFICATE'],
  ADOPTION_CERTIFICATE: ['WELCOME_PACK'],
  WELCOME_PACK:        ['COMPLETE'],
  COMPLETE:            [],                       // terminal
});

const ALL_GATES = ['G1', 'G2', 'G3'];

function initialState() {
  return {
    schemaVersion: STATE_SCHEMA,
    state: 'WELCOME',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    operator: null,         // { displayName, alias, location? }
    purpclaw: null,         // { name }
    privacy: null,          // { acknowledged: bool, telemetryOptIn: bool }
    vault: null,            // { initialized: bool, recoveryKeyHint: string|null }
    gates: { G1: false, G2: false, G3: false },   // TVG gate receipts
    gatesPassedAt: {},      // { G1: iso, ... }
    hatchCompletedAt: null,
    adoptionCompletedAt: null,
    history: [],            // [{ from, to, at, note }]
  };
}

function _emit(emitter, evt) {
  emitter.emit('onboarding/state', evt);
  if (emitter.listenerCount('onboarding/state:' + evt.kind) > 0) {
    emitter.emit('onboarding/state:' + evt.kind, evt);
  }
}

function _atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, data, { encoding: 'utf8' });
  fs.renameSync(tmp, filePath);
}

function _readOrNull(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
}

function _validate(persisted) {
  if (!persisted || typeof persisted !== 'object') return 'corrupt state file (not an object)';
  if (persisted.schemaVersion !== STATE_SCHEMA) return `unknown schemaVersion ${persisted.schemaVersion} (expected ${STATE_SCHEMA})`;
  if (!STATES.includes(persisted.state)) return `unknown state value: ${persisted.state}`;
  if (!persisted.gates || typeof persisted.gates !== 'object') return 'missing gates object';
  return null;
}

function create() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);

  const cache = _readOrNull(STATE_FILE);
  // Validate the cached file BEFORE we adopt it. A corrupt/incompatible
  // schema must NOT be silently overwritten — the caller can reset() to nuke.
  const validationError = cache ? _validate(cache) : null;
  if (validationError) {
    throw new Error(`onboarding-state: ${validationError}`);
  }
  let memory = cache || initialState();

  function persist() {
    memory.updatedAt = new Date().toISOString();
    _atomicWrite(STATE_FILE, JSON.stringify(memory, null, 2));
  }

  return {
    _emitter: emitter,

    current() {
      // Return a sanitized copy (no internal _emitter ref).
      return JSON.parse(JSON.stringify(memory));
    },

    serialize() {
      return JSON.stringify(memory, null, 2);
    },

    isTerminal() {
      return memory.state === TERMINAL;
    },

    canAdvance(to) {
      const allowed = EDGES[memory.state] || [];
      if (!allowed.includes(to)) {
        return { ok: false, reason: `illegal transition from ${memory.state} to ${to}` };
      }
      // Hatch gate: HATCH_SEAL → HATCH_CELEBRATION requires all gates pass.
      if (memory.state === 'HATCH_SEAL' && to === 'HATCH_CELEBRATION') {
        const missing = ALL_GATES.filter(g => !memory.gates[g]);
        if (missing.length) {
          return { ok: false, reason: `TVG gates not passed: ${missing.join(',')}` };
        }
      }
      return { ok: true };
    },

    advance(to, note) {
      const check = this.canAdvance(to);
      if (!check.ok) {
        _emit(emitter, { kind: 'transition-refused', from: memory.state, to, reason: check.reason });
        return check;
      }
      const from = memory.state;
      memory.state = to;
      memory.history.push({ from, to, at: new Date().toISOString(), note: note || null });
      if (to === 'BIRTH_CERTIFICATE' && !memory.hatchCompletedAt) memory.hatchCompletedAt = new Date().toISOString();
      if (to === 'ADOPTION_CERTIFICATE' && !memory.adoptionCompletedAt) memory.adoptionCompletedAt = new Date().toISOString();
      persist();
      _emit(emitter, { kind: 'transition', from, to });
      return { ok: true };
    },

    save(partial) {
      if (!partial || typeof partial !== 'object') return;
      // Whitelist of fields safe to merge.
      const safe = {};
      for (const k of ['operator', 'purpclaw', 'privacy', 'vault', 'gates', 'gatesPassedAt']) {
        if (partial[k] !== undefined) safe[k] = partial[k];
      }
      Object.assign(memory, safe);
      // Merge nested objects rather than replace
      if (partial.gates) memory.gates = { ...memory.gates, ...partial.gates };
      if (partial.gatesPassedAt) memory.gatesPassedAt = { ...memory.gatesPassedAt, ...partial.gatesPassedAt };
      persist();
      _emit(emitter, { kind: 'saved', partial: Object.keys(safe) });
    },

    gatePass(gate, receipt) {
      if (!ALL_GATES.includes(gate)) {
        return { ok: false, reason: `unknown gate ${gate}` };
      }
      memory.gates[gate] = true;
      memory.gatesPassedAt[gate] = new Date().toISOString();
      persist();
      _emit(emitter, { kind: 'gate-pass', gate, receipt: receipt || null });
      return { ok: true };
    },

    gatesPassed() {
      return ALL_GATES.every(g => memory.gates[g] === true);
    },

    missingGates() {
      return ALL_GATES.filter(g => !memory.gates[g]);
    },

    events() { return emitter; },

    /** Nukes the persisted state. Only use after explicit user confirmation. */
    reset() {
      try { fs.unlinkSync(STATE_FILE); } catch (_) { /* may not exist */ }
      memory = initialState();
      _emit(emitter, { kind: 'reset' });
      return { ok: true };
    },

    STATE_FILE,
    STATES,
    EDGES,
    SCHEMA: STATE_SCHEMA,
  };
}

module.exports = { create, STATES, EDGES, SCHEMA: STATE_SCHEMA, ALL_GATES };
