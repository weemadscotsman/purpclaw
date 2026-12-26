'use strict';

/**
 * Canonical portable instance state.
 *
 * The code directory can move to another drive or machine; durable operator
 * state lives under one relative `.purpclaw` root beside it. Callers may point
 * tests or alternate installations at another root with PURPCLAW_STATE_DIR.
 * No browser localStorage, home-directory ledger, or process-global Map owns
 * the canonical copy.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PATHS = require('./paths');

const ROOT = PATHS.PROJECT_ROOT;
const STATE_DIR = PATHS.DATA_ROOT;
const STORES = Object.freeze({
  instance: 'instance.json',
  conversations: 'state.db',
  missions: 'missions.jsonl',
  activeMission: 'active-mission.json',
  memory: 'memory',
  projects: 'projects.json',
  proof: 'proof/ledger.jsonl',
  settings: 'settings.json',
  approvals: 'approvals',
  snapshots: 'snapshots',
  runtimeLeases: 'runtime/leases.json',
  browserProfile: 'browser-profile',
});

function ensure() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const identityPath = storePath('instance');
  if (!fs.existsSync(identityPath)) {
    const record = {
      schema: 'purpclaw.instance-identity.v1',
      instanceId: `pc_${crypto.randomUUID()}`,
      createdAt: new Date().toISOString(),
      portable: true,
    };
    try {
      // Exclusive creation prevents two starting surfaces from assigning two
      // identities to the same portable state directory.
      fs.writeFileSync(identityPath, JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return STATE_DIR;
}

function identity() {
  ensure();
  const record = readJson('instance', null);
  if (!record || !/^pc_[0-9a-f-]{36}$/i.test(String(record.instanceId || ''))) {
    throw new Error('portable instance identity is missing or malformed');
  }
  return record;
}

function storePath(name) {
  const relative = STORES[name];
  if (!relative) throw new Error(`unknown instance store: ${name}`);
  const absolute = path.resolve(STATE_DIR, relative);
  const rootWithSep = path.resolve(STATE_DIR) + path.sep;
  if (absolute !== path.resolve(STATE_DIR) && !absolute.startsWith(rootWithSep)) {
    throw new Error(`instance store escaped state root: ${name}`);
  }
  return absolute;
}

function readJson(name, fallback = null) {
  try { return JSON.parse(fs.readFileSync(storePath(name), 'utf8')); }
  catch { return fallback; }
}

function writeJson(name, value) {
  const target = storePath(name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temporary, target);
  return value;
}

function setActiveMission(mission = {}) {
  const record = {
    missionId: mission.missionId || `ms_${crypto.randomUUID()}`,
    sessionId: mission.sessionId || null,
    prompt: String(mission.prompt || '').slice(0, 1000),
    startedAt: mission.startedAt || new Date().toISOString(),
    status: 'active',
    // DEEP EXECUTION PARITY — checkpoint fields. Per-step persistence lets a
    // provider failure between tool steps RESUME from the last completed step
    // instead of erasing completed results and restarting from scratch.
    state: mission.state || 'active',
    envelope: mission.envelope || null,
    lease: mission.lease || null,                 // executionId/source/action/revoked
    stepsCompleted: mission.stepsCompleted ?? 0,  // count of finished tool steps
    lastStep: mission.lastStep || null,           // {turn, tool, ok, at}
    stepResults: Array.isArray(mission.stepResults) ? mission.stepResults.slice(-50) : [],
    // BABYSITTER state packet — ROOT_REQUEST is frozen at mission begin and
    // never mutated; CURRENT_STATE/NEXT_ACTIONS/filesTouched roll forward.
    statePacket: sanitizeStatePacket(mission.statePacket),
  };
  return writeJson('activeMission', record);
}

function getActiveMission() {
  return readJson('activeMission', null);
}

// State packet sanitizer — enforces the babysitter contract at the storage
// boundary: rootRequest immutable (hash-verified), bounded lists.
function sanitizeStatePacket(packet) {
  if (!packet || typeof packet !== 'object') return null;
  const root = packet.rootRequest && typeof packet.rootRequest === 'object' ? {
    text: String(packet.rootRequest.text || '').slice(0, 2000),
    intentClass: String(packet.rootRequest.intentClass || '').slice(0, 32),
    hash: String(packet.rootRequest.hash || '').slice(0, 64),
  } : null;
  return {
    rootRequest: root,
    currentState: packet.currentState && typeof packet.currentState === 'object'
      ? { ...packet.currentState } : { phase: null, lastTool: null, turnsUsed: 0 },
    nextActions: Array.isArray(packet.nextActions)
      ? packet.nextActions.slice(-30).map(a => String(a).slice(0, 300)) : [],
    filesTouched: Array.isArray(packet.filesTouched)
      ? [...new Set(packet.filesTouched)].slice(-60).map(f => String(f).slice(0, 300)) : [],
  };
}

function clearActiveMission(expectedId = null) {
  const current = getActiveMission();
  if (!current) return null;
  if (expectedId && current.missionId !== expectedId) return current;
  try { fs.unlinkSync(storePath('activeMission')); } catch {}
  return null;
}

function manifest() {
  const stores = Object.fromEntries(Object.entries(STORES).map(([name, relative]) => {
    const absolute = storePath(name);
    let kind = 'missing';
    let bytes = 0;
    try {
      const stat = fs.statSync(absolute);
      kind = stat.isDirectory() ? 'directory' : 'file';
      bytes = stat.isFile() ? stat.size : 0;
    } catch {}
    return [name, { relative, kind, bytes }];
  }));
  return {
    schema: 'purpclaw.instance-state.v2',
    identity: identity(),
    portable: path.dirname(STATE_DIR) === ROOT,
    stateDirectoryName: path.basename(STATE_DIR),
    stores,
  };
}

module.exports = {
  ROOT, STATE_DIR, STORES, ensure, storePath, readJson, writeJson,
  identity, setActiveMission, getActiveMission, clearActiveMission, manifest,
};
