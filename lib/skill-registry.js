'use strict';
const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const os = require('os');
const crypto = require('crypto');

// Skill search roots: env override → project-local → user-local
// Order: env var wins, then caller's cwd, then this file's dir (the canonical
// project root — survives reorgs that move skill-* dirs to the project root
// but don't update every caller's cwd). Discovery is read-only across all
// roots and de-duplicates by skill name, so it's safe to add a fallback.
function roots(cwd = process.cwd()) {
  return [
    process.env.PURPCLAW_SKILLS_DIR,
    path.join(cwd, 'skills'),
    path.join(cwd, '.purpclaw', 'skills'),
    path.join(cwd, '.claude', 'skills'),
    path.join(process.env.PURPCLAW_HOME || path.join(os.homedir(), '.purpclaw'), 'skills'),
    // Canonical fallback: <project>/skills, where this lib/ lives. The
    // reorg moved skill-* dirs into a sibling `skills/` subdir rather than
    // scattering them at the project root, so we still need the /skills
    // suffix. Without this, any caller whose cwd != PURP_DIR saw 0 skills.
    path.join(__dirname.replace(/[\\/]lib$/, ''), 'skills'),
  ].filter(Boolean).map(value => path.resolve(value)).filter((value, index, all) => all.indexOf(value) === index);
}

function metadata(text, fallback) {
  const match = String(text).match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: fallback, description: '' };
  try {
    return { name: fallback, ...yaml.load(match[1]) };
  } catch {
    return { name: fallback, description: '' };
  }
}

// P1-6: Merge plugin skills into discovery results.
// Plugin skills are namespaced as "plugin-name:skill-name" and take
// precedence over disk skills with the same base name.
function discover(cwd = process.cwd()) {
  const found = new Map();

  // P0 freshness enrichment: pull freshness entries from evolution store.
  let _freshness = null;
  try { _freshness = require('./evolution/freshness').load(); } catch { /* optional */ }

  // Disk-based skills
  for (const root of roots(cwd)) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })
      .filter(item => item.isDirectory())) {
      const dir  = path.join(root, entry.name);
      const main = ['SKILL.md', 'AGENT.md']
        .map(name => path.join(dir, name))
        .find(file => fs.existsSync(file));
      if (!main) continue;
      const bytes = fs.readFileSync(main);
      const head = bytes.toString('utf8').slice(0, 16384);
      const meta = metadata(head, entry.name);
      if (!found.has(meta.name)) {
        found.set(meta.name, {
          name        : meta.name,
          description : meta.description || '',
          version     : meta.version || null,
          path        : dir,
          main,
          metadata    : meta,
          source      : 'disk',
          inline      : false,
          originalHash: crypto.createHash('sha256').update(bytes).digest('hex'),
        });
      }
    }
  }

  // Plugin skills (inline — from PluginManager.registerSkill)
  for (const record of require('./collected-definitions').collected('skills')) {
    const key = `${record.source}--${record.id}`;
    const hash = String(record.originalHash || record.sha256).toLowerCase();
    const identical = [...found.values()].find(skill => skill.originalHash && String(skill.originalHash).toLowerCase() === hash);
    if (identical || found.has(key)) {
      const existing = identical || found.get(key);
      existing.collectedSources = [...(existing.collectedSources || []), record.main];
      existing.resourceVariants = [...(existing.resourceVariants || []), { source: record.source, originalPath: record.originalPath, definitionPath: record.main }];
      existing.aliases = [...new Set([...(existing.aliases || []), key, `${record.source}--${record.fileId}`])];
      continue;
    }
    found.set(key, { name: key, aliases: [...new Set([record.id, `${record.source}--${record.fileId}`])],
      description: record.metadata.mission || record.metadata.description || '',
      metadata: record.metadata, path: path.dirname(record.main), main: record.main,
      source: record.source, inline: false, harvested: true,
      originalPath: record.originalPath, originalHash: record.originalHash || record.sha256,
      collectedSources: [record.main], resourceVariants: [{ source: record.source, originalPath: record.originalPath, definitionPath: record.main }] });
  }

  // Plugin skills (inline — from PluginManager.registerSkill)
  // Plugin skills are additive: they don't overwrite disk skills,
  // but are available under both their namespaced and bare names.
  try {
    const pm = require('./plugin-manager');
    const pluginSkills = pm.pluginRegistry ? pm.pluginRegistry() : [];
    for (const s of pluginSkills) {
      // Always available as namespaced
      if (!found.has(s.name)) {
        found.set(s.name, { ...s, source: 'plugin', inline: true });
      }
      // Bare names are lookup aliases, not additional inventory members.
      const bare = s.name.includes(':') ? s.name.substring(s.name.indexOf(':') + 1) : s.name;
      const item = found.get(s.name);
      if (item) item.aliases = [...new Set([...(item.aliases || []), bare])];
    }
  } catch { /* plugin system not available */ }

  return [...found.values()].map(s => ({
    ...s,
    freshness: _freshness && _freshness.entries ? (_freshness.entries[s.name] || null) : null,
  }));
}

function resolveIdentity(skills, name) {
  const exact = skills.find(skill => skill.name === name);
  if (exact) return exact;
  const matches = skills.filter(skill => (skill.aliases || []).includes(name) ||
    (skill.path && path.basename(skill.path) === name));
  if (matches.length > 1) {
    const error = new Error(`SKILL_ALIAS_AMBIGUOUS:${name}:${matches.map(skill => skill.name).join(',')}`);
    error.code = 'SKILL_ALIAS_AMBIGUOUS';
    error.candidates = matches.map(skill => skill.name);
    throw error;
  }
  return matches[0];
}

function find(name, cwd) {
  return resolveIdentity(discover(cwd), name);
}

// P1-6: Handle inline (plugin) skills that have no main file.
// For disk skills: read instructions from main file.
// For plugin skills: use the inline content field.
function resourceDirectories(skill) {
  const directories = [];
  if (!skill.harvested && skill.path) directories.push(skill.path);
  for (const variant of skill.resourceVariants || []) {
    if (!variant.originalPath || !fs.existsSync(variant.originalPath)) continue;
    directories.push(fs.statSync(variant.originalPath).isDirectory() ? variant.originalPath : path.dirname(variant.originalPath));
  }
  if (skill.harvested) directories.push(path.join(__dirname, '..', 'purp mobile', 'app', 'src', 'main', 'assets', 'native_skills', skill.name));
  return [...new Set(directories.map(directory => path.resolve(directory)))].filter(directory => fs.existsSync(directory));
}

function load(name, cwd = process.cwd()) {
  const skill = find(name, cwd);
  if (!skill) throw new Error(`skill not found: ${name}`);

  let instructions, resources;
  if (skill.inline || skill.source === 'plugin') {
    // Inline skill — content is already in memory
    instructions = skill.content || '';
    resources     = [];
  } else {
    // Disk skill — read from file
    if (!skill.main) throw new Error(`skill has no main file: ${name}`);
    instructions = fs.readFileSync(skill.main, 'utf8');
    resources = [];
    for (const resourceDirectory of resourceDirectories(skill)) for (const folder of ['references', 'scripts', 'assets']) {
      const root = path.join(resourceDirectory, folder);
      if (fs.existsSync(root)) {
        for (const file of walk(root)) {
          resources.push({
            type : folder,
            path : path.relative(resourceDirectory, file).replace(/\\/g, '/'),
            resourceRoot: resourceDirectory,
            size : fs.statSync(file).size,
          });
        }
      }
    }
  }

  return { ...skill, instructions, resources };
}

function walk(root) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walk(target));
    else if (entry.isFile()) out.push(target);
  }
  return out;
}

function resource(name, relative, cwd = process.cwd()) {
  const skill = find(name, cwd);
  if (!skill) throw new Error(`skill not found: ${name}`);
  if (skill.inline || skill.source === 'plugin') {
    throw new Error('plugin skills do not expose file resources');
  }
  return resolveResource(skill, relative);
}

function resolveResource(skill, relative) {
  const name = skill.name;
  const matches = [];
  for (const directory of resourceDirectories(skill)) {
    const target = path.resolve(directory, relative);
    if (!(target === directory || target.startsWith(directory + path.sep)))
      throw Object.assign(new Error('skill resource escapes skill directory'), { code: 'SKILL_RESOURCE_PATH_ESCAPE' });
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) continue;
    matches.push({ target, bytes: fs.readFileSync(target) });
  }
  if (!matches.length) throw Object.assign(new Error('skill resource not found'), { code: 'SKILL_RESOURCE_NOT_FOUND' });
  if (matches.some(match => !match.bytes.equals(matches[0].bytes)))
    throw Object.assign(new Error(`Skill resource differs between retained source variants: ${name}/${relative}`),
      { code: 'SKILL_RESOURCE_VARIANT_AMBIGUOUS', candidates: matches.map(match => match.target) });
  return { skill: skill.name, path: relative, content: matches[0].bytes.toString('utf8'), sourcePaths: matches.map(match => match.target) };
}

module.exports = { discover, load, resource, find, roots, resolveIdentity, resolveResource, resourceDirectories };
