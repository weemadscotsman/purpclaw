'use strict';
/**
 * lib/projects.js â€” a project is a registered real folder. The folder is the truth.
 *
 * Metadata lives INSIDE the project at <root>/.purpclaw/project.json and holds
 * only what cannot be derived: id, name, root, and a few defaults. Everything
 * dynamic â€” file counts, memory atoms, missions, agents â€” is computed from the
 * canonical runtimes at read time.
 *
 * That split is the whole point. A stored `agentCount: 83` would keep claiming
 * 83 long after the registry dropped to 44, and then nobody knows which number
 * is real. Store identity; derive facts.
 *
 * There are no hardcoded workspace names here. DreamForge or Gotham appear only
 * if those folders exist and are registered â€” the composer's workspace menu and
 * this page must read the same registry or they will drift apart.
 */
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA = require('./paths').DATA_ROOT;
const INDEX = path.join(DATA, 'projects.json');       // registered roots only
const MEM_DIR = path.join(DATA, 'memory');

const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function readIndex() {
  try {
    const j = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
    return Array.isArray(j.roots) ? j.roots : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`PROJECT_INDEX_UNREADABLE:${error.message}`);
  }
}

function writeIndex(roots) {
  try {
    fs.mkdirSync(path.dirname(INDEX), { recursive: true });
    fs.writeFileSync(INDEX, JSON.stringify({ roots: [...new Set(roots)] }, null, 2));
  } catch (error) { throw new Error(`PROJECT_INDEX_PERSIST_FAILED:${error.message}`); }
}

/** Read <root>/.purpclaw/project.json, or synthesise the minimum from the folder. */
function manifest(root) {
  const file = path.join(root, '.purpclaw', 'project.json');
  let m = {};
  let manifestFailure = null;
  try {
    const retained = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!retained || typeof retained !== 'object' || Array.isArray(retained))
      throw new Error('PROJECT_MANIFEST_INVALID_OBJECT');
    m = retained;
  } catch (error) {
    if (error.code !== 'ENOENT') manifestFailure = `PROJECT_MANIFEST_UNREADABLE:${error.message}`;
  }
  const name = m.name || path.basename(root);
  return {
    ...m,
    id: m.id || slug(name),
    projectSeedId: m.projectSeedId || null,
    provenanceStatus: manifestFailure ? 'MANIFEST_UNREADABLE' :
      m.projectSeedId && m.provenance?.origin ? 'ORIGIN_BOUND' : 'LEGACY_ASSOCIATION_UNRESOLVED',
    manifestFailure,
    name,
    root,
    recordedRoot: m.root || null,
    memoryNamespace: m.memoryNamespace || `project:${m.id || slug(name)}`,
    defaultMemoryScope: m.defaultMemoryScope || 'project',
    defaultAccess: m.defaultAccess || 'agent-actions',
    defaultAgents: Array.isArray(m.defaultAgents) ? m.defaultAgents : [],
    defaultSkills: Array.isArray(m.defaultSkills) ? m.defaultSkills : [],
    type: m.type || null,
    manifestPresent: fs.existsSync(file),
    manifestPath: file,
  };
}

/**
 * Count files without walking a whole disk. Bounded deliberately: an unbounded
 * recursive count on a project root can take minutes and would block the page,
 * so this reports a floor and says when it stopped rather than lying.
 */
function countFiles(root, cap = 20000) {
  let files = 0, dirs = 0, truncated = false;
  const skip = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'venv', '__pycache__']);
  const walk = (p, depth) => {
    if (truncated || depth > 6) return;
    let items = [];
    try { items = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (files >= cap) { truncated = true; return; }
      if (it.isDirectory()) {
        if (skip.has(it.name) || it.name.startsWith('.')) continue;
        dirs++; walk(path.join(p, it.name), depth + 1);
      } else files++;
    }
  };
  walk(root, 0);
  return { files, dirs, truncated };
}

/** Memory atoms whose scope names this project. Derived, never stored. */
function memoryAtoms(projectId) {
  let total = 0;
  let layerFiles = [];
  try { layerFiles = fs.readdirSync(MEM_DIR).filter(f => f.endsWith('.jsonl')); } catch {}
  for (const f of layerFiles) {
    try {
      for (const line of fs.readFileSync(path.join(MEM_DIR, f), 'utf8').split('\n')) {
        if (!line) continue;
        if (line.includes(`"project":"${projectId}"`) || line.includes(`project:${projectId}`)) total++;
      }
    } catch {}
  }
  return total;
}

/**
 * Metrics TTL cache. Deriving metrics walks every root (bounded 20k files) and
 * line-reads every memory layer â€” synchronous disk work that blocks the event
 * loop for seconds. Without a cache, any client that hits /api/projects on
 * every interaction (workspace menu open, drawer open, boot) re-walks all
 * roots and pegs the CPU, stalling every other request behind it. The cache
 * is in-memory and short-lived: derivation stays the source of truth, only
 * the re-derivation frequency is bounded. Mutations (register/unregister)
 * invalidate immediately.
 */
const METRICS_TTL_MS = 30000;
const metricsCache = new Map(); // root -> { at, value }

function metricsFor(root, id) {
  const hit = metricsCache.get(root);
  if (hit && Date.now() - hit.at < METRICS_TTL_MS) return hit.value;
  const c = countFiles(root);
  const value = {
    files: c.files, dirs: c.dirs, fileCountTruncated: c.truncated,
    memoryAtoms: memoryAtoms(id),
    snapshots: snapshots(root),
    hasGit: fs.existsSync(path.join(root, '.git')),
  };
  metricsCache.set(root, { at: Date.now(), value });
  return value;
}

function snapshots(root) {
  const dir = path.join(root, '.purpclaw', 'snapshots');
  try { return fs.readdirSync(dir).length; } catch { return 0; }
}

function persistManifest(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + randomUUID();
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, file);
}

/** Register a folder as a project. The folder must actually exist. */
function register(root, meta = {}) {
  const abs = path.resolve(root);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { ok: false, error: `not a directory: ${abs}` };
  }
  const retained = manifest(abs);
  if (retained.manifestFailure) return { ok: false, error: retained.manifestFailure };
  if (retained.recordedRoot && path.resolve(retained.recordedRoot) !== abs)
    return { ok: false, error: 'PROJECT_WORKSPACE_IDENTITY_MISMATCH' };
  const roots = readIndex();
  metricsCache.delete(abs); // the folder just changed â€” drop derived counts
  // Write the manifest only when asked to, or when none exists yet.
  const file = path.join(abs, '.purpclaw', 'project.json');
  if (!fs.existsSync(file) || !manifest(abs).projectSeedId || Object.keys(meta).length) {
    const cur = manifest(abs);
    let stored = {};
    try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      if (fs.existsSync(file)) return { ok: false, error: `PROJECT_MANIFEST_UNREADABLE:${error.message}` };
    }
    if (stored.root && path.resolve(stored.root) !== abs)
      return { ok: false, error: 'PROJECT_WORKSPACE_IDENTITY_MISMATCH' };
    const next = {
      ...stored,
      projectSeedId: stored.projectSeedId || randomUUID(),
      id: meta.id || cur.id,
      name: meta.name || cur.name,
      root: abs,
      memoryNamespace: meta.memoryNamespace || cur.memoryNamespace,
      defaultMemoryScope: meta.defaultMemoryScope || cur.defaultMemoryScope,
      defaultAccess: meta.defaultAccess || cur.defaultAccess,
      defaultAgents: meta.defaultAgents || cur.defaultAgents,
      defaultSkills: meta.defaultSkills || cur.defaultSkills,
      ...(meta.type ? { type: meta.type } : {}),
    };
    try {
      persistManifest(file, next);
    } catch (e) { return { ok: false, error: e.message }; }
  }
  if (!roots.includes(abs)) {
    roots.push(abs);
    try { writeIndex(roots); } catch (error) { return { ok: false, error: error.message }; }
  }
  return { ok: true, project: manifest(abs) };
}

function unregister(root) {
  const abs = path.resolve(root);
  const roots = readIndex().filter(r => r !== abs);
  try { writeIndex(roots); } catch (error) { return { ok: false, error: error.message }; }
  metricsCache.delete(abs);
  // The manifest stays on disk: unregistering removes it from PurpClaw's list,
  // it does not touch the operator's folder.
  return { ok: true, removed: abs };
}

/**
 * Every project: registered roots plus the current working folder, which is
 * always available even before anything is registered.
 */
function list({ withMetrics = true } = {}) {
  const cwd = process.cwd();
  const roots = [...new Set([...readIndex(), cwd])].filter(r => {
    try { return fs.statSync(r).isDirectory(); } catch { return false; }
  });

  const projects = roots.map(root => {
    const m = manifest(root);
    const registered = readIndex().includes(root);
    const base = { ...m, registered, isCwd: root === cwd, exists: true };
    if (!withMetrics) return base;
    return { ...base, ...metricsFor(root, m.id) };
  });

  return {
    ok: true,
    count: projects.length,
    projects,
    note: 'a project is a registered folder; counts are derived from canonical state, never stored',
  };
}

/** Join existing records in the existing workspace manifest; never copy their payloads. */
function recordProvenance(root, update) {
  const abs = path.resolve(root);
  const file = path.join(abs, '.purpclaw', 'project.json');
  let stored;
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { return { ok: false, error: `PROJECT_MANIFEST_UNREADABLE:${error.message}` }; }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored))
    return { ok: false, error: 'PROJECT_MANIFEST_INVALID_OBJECT' };
  if (!stored.root || path.resolve(stored.root) !== abs || !fs.statSync(abs).isDirectory())
    return { ok: false, error: 'PROJECT_WORKSPACE_IDENTITY_MISMATCH' };
  if (update.projectSeedId && stored.projectSeedId && update.projectSeedId !== stored.projectSeedId)
    return { ok: false, error: 'PROJECT_SEED_IDENTITY_MISMATCH' };
  const seedId = stored.projectSeedId || randomUUID();
  if (stored.provenance && (typeof stored.provenance !== 'object' || Array.isArray(stored.provenance)))
    return { ok: false, error: 'PROJECT_PROVENANCE_UNREADABLE' };
  const prior = stored.provenance || {};
  const next = { ...prior };
  for (const key of ['chatIds', 'turnIds', 'workSessionIds', 'runGraphIds', 'agentSessionIds',
    'agentIds', 'skillIds', 'toolIds', 'sourcePaths', 'artifactPaths', 'buildPaths', 'checkpointRefs', 'receiptIds',
    'routingPinRefs', 'verificationRefs', 'revisionRefs', 'browserRefs']) {
    if (prior[key] !== undefined && (!Array.isArray(prior[key]) || prior[key].some(value => typeof value !== 'string' || !value.trim())))
      return { ok: false, error: `PROJECT_RETAINED_REFERENCE_INVALID:${key}` };
    if (update[key] !== undefined && (!Array.isArray(update[key]) ||
      update[key].some(value => typeof value !== 'string' || !value.trim())))
      return { ok: false, error: `PROJECT_REFERENCE_INVALID:${key}` };
    if (['sourcePaths', 'artifactPaths', 'buildPaths'].includes(key) &&
      (update[key] || []).some(value => !path.isAbsolute(value)))
      return { ok: false, error: `PROJECT_REFERENCE_PATH_NOT_ABSOLUTE:${key}` };
    next[key] = [...new Set([...(prior[key] || []), ...(update[key] || [])])];
  }
  if (update.origin) {
    if (!update.origin.chatId || !update.origin.turnId || !update.origin.request)
      return { ok: false, error: 'PROJECT_ORIGIN_INCOMPLETE' };
    if (prior.origin && JSON.stringify(prior.origin) !== JSON.stringify(update.origin))
      return { ok: false, error: 'PROJECT_ORIGIN_IMMUTABLE' };
    next.origin = update.origin;
    next.chatIds = [...new Set([...next.chatIds, update.origin.chatId])];
    next.turnIds = [...new Set([...next.turnIds, update.origin.turnId])];
  }
  if (update.currentArtifact) {
    const artifact = update.currentArtifact;
    if (artifact.projectSeedId !== seedId || !artifact.path || !path.isAbsolute(artifact.path) || !fs.existsSync(artifact.path) ||
      !artifact.workSessionId || !artifact.turnId || !artifact.revisionId ||
      !artifact.receiptId || !artifact.evidenceHash || !artifact.sha256 || artifact.verificationState !== 'VERIFIED')
      return { ok: false, error: 'PROJECT_CURRENT_ARTIFACT_REQUIRES_VERIFIED_OWNERSHIP' };
    if (!next.artifactPaths.includes(artifact.path) || !next.workSessionIds.includes(artifact.workSessionId) || !next.turnIds.includes(artifact.turnId) ||
      !next.receiptIds.includes(artifact.receiptId))
      return { ok: false, error: 'PROJECT_CURRENT_ARTIFACT_REFERENCE_MISMATCH' };
    if (!fs.statSync(artifact.path).isFile() ||
      createHash('sha256').update(fs.readFileSync(artifact.path)).digest('hex') !== artifact.sha256)
      return { ok: false, error: 'PROJECT_ARTIFACT_CONTENT_MISMATCH' };
    if (prior.currentArtifact && prior.currentArtifact.revisionId !== artifact.revisionId)
      next.supersededArtifacts = [...(prior.supersededArtifacts || []), { ...prior.currentArtifact, state: 'SUPERSEDED' }];
    next.currentArtifact = { ...artifact, state: 'CURRENT' };
  }
  if (update.state) {
    if (!['ACTIVE', 'VERIFIED', 'FAILED', 'BLOCKED', 'CANCELLED', 'ABANDONED'].includes(update.state))
      return { ok: false, error: 'PROJECT_STATE_INVALID' };
    next.state = update.state;
  }
  next.updatedAt = new Date().toISOString();
  const result = { ...stored, projectSeedId: seedId, provenance: next };
  try {
    persistManifest(file, result);
  } catch (error) { return { ok: false, error: `PROJECT_PROVENANCE_PERSIST_FAILED:${error.message}` }; }
  return { ok: true, project: manifest(abs) };
}

/** Admit an explicitly owned turn before tools run; cwd alone never invents a project. */
function bindTurn({ projectSeedId, projectRoot, chatId, turnId, request }) {
  if (!chatId || !turnId || !request) return { ok: false, error: 'PROJECT_TURN_ORIGIN_REQUIRED' };
  let project;
  if (projectRoot) {
    if (!path.isAbsolute(projectRoot)) return { ok: false, error: 'PROJECT_WORKSPACE_PATH_NOT_ABSOLUTE' };
    project = manifest(path.resolve(projectRoot));
    if (!project.manifestPresent || project.manifestFailure || !project.projectSeedId)
      return { ok: false, error: 'PROJECT_REGISTERED_MANIFEST_REQUIRED' };
    if (projectSeedId && project.projectSeedId !== projectSeedId)
      return { ok: false, error: 'PROJECT_SEED_IDENTITY_MISMATCH' };
  } else {
    const resolved = resolveSeed(projectSeedId);
    if (!resolved.ok) return resolved;
    project = resolved.project;
  }
  const recorded = recordProvenance(project.root, {
    projectSeedId: project.projectSeedId, chatIds: [chatId], turnIds: [turnId],
    ...(project.provenance?.origin ? {} : { origin: { chatId, turnId, request } }),
  });
  if (!recorded.ok) return recorded;
  return { ok: true, project: recorded.project, ownership: {
    projectSeedId: recorded.project.projectSeedId, projectRoot: recorded.project.root, chatId, turnId,
  } };
}

function resolveSeed(projectSeedId) {
  if (typeof projectSeedId !== 'string' || !projectSeedId.trim()) return { ok: false, error: 'PROJECT_SEED_REQUIRED' };
  const matches = [...new Set(readIndex())].map(root => manifest(root))
    .filter(project => project.projectSeedId === projectSeedId);
  if (matches.length !== 1) return { ok: false, error: matches.length ? 'PROJECT_SEED_AMBIGUOUS' : 'PROJECT_SEED_NOT_FOUND' };
  const project = matches[0];
  if (project.recordedRoot && path.resolve(project.recordedRoot) !== path.resolve(project.root))
    return { ok: false, error: 'PROJECT_WORKSPACE_IDENTITY_MISMATCH', project };
  if (!fs.existsSync(project.root)) return { ok: false, error: 'PROJECT_WORKSPACE_MISSING', project };
  const missingPaths = [...(project.provenance?.sourcePaths || []), ...(project.provenance?.artifactPaths || [])]
    .filter(file => !path.isAbsolute(file) || !fs.existsSync(file));
  const current = project.provenance?.currentArtifact;
  if (!missingPaths.length && current && (!current.sha256 || !fs.existsSync(current.path) ||
    !fs.statSync(current.path).isFile() ||
    createHash('sha256').update(fs.readFileSync(current.path)).digest('hex') !== current.sha256))
    return { ok: false, error: 'PROJECT_CURRENT_ARTIFACT_REVISION_MISMATCH', project, missingPaths };
  return { ok: missingPaths.length === 0, project, missingPaths,
    ...(missingPaths.length ? { error: 'PROJECT_RECORDED_FILES_MISSING' } : {}) };
}

module.exports = { list, register, unregister, manifest, recordProvenance, bindTurn, resolveSeed, readIndex, INDEX };
