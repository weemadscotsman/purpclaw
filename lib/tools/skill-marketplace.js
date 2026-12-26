'use strict';
/**
 * lib/tools/skill-marketplace.js
 * ==============================
 * Skill marketplace: search, install, uninstall, list.
 * Built-in skills live in PURP_DIR/skills/ (scanned via lib/skill-registry.js).
 * User-installed skills live in ~/.purpclaw/skills/ and are tracked in
 * ~/.purpclaw/skill-registry.json.
 *
 * Manifest format (SKILL.md YAML frontmatter):
 * {
 *   name: string,
 *   description: string,
 *   version: string,
 *   author: string,
 *   install_url: string | null,
 *   files: string[],
 *   dependencies: string[]
 * }
 */

const fs   = require('fs');
const path = require('path');
const https = require('https');
const http  = require('http');
const { URL } = require('url');

// ── Paths ──────────────────────────────────────────────────────────────────────

function purpDir() {
  const marker = 'docs' + path.sep + 'COMPANION_EVENT_MAP.md';
  const KNOWN = [
    'E:' + path.sep + 'god folder' + path.sep + '02_ACTIVE_PROJECTS' + path.sep + 'PURPCLAW',
  ];
  for (const p of KNOWN) {
    if (fs.existsSync(path.join(p, marker))) return p;
  }
  return process.cwd();
}

function userRegistryPath() {
  return path.join(osHomeDir(), '.purpclaw', 'skill-registry.json');
}

function userSkillsDir() {
  return path.join(osHomeDir(), '.purpclaw', 'skills');
}

function osHomeDir() {
  return process.env.HOME || process.env.USERPROFILE || 'C:\\Users\\' + (process.env.USERNAME || 'Admin');
}

// ── Registry CRUD ──────────────────────────────────────────────────────────────

function readUserRegistry() {
  const p = userRegistryPath();
  if (!fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
}

function writeUserRegistry(data) {
  const dir = path.dirname(userRegistryPath());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(userRegistryPath(), JSON.stringify(data, null, 2), 'utf8');
}

function listUserSkills() {
  return readUserRegistry();
}

// ── YAML frontmatter parsing ───────────────────────────────────────────────────

function parseFrontmatter(text) {
  const match = String(text).match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  try {
    // Use basic YAML parse (js-yaml is available in PURPCLAW)
    let yaml;
    try { yaml = require('js-yaml'); } catch { return {}; }
    return yaml.load(match[1]) || {};
  } catch { return {}; }
}

function parseSkillMeta(skillDir) {
  const mainFile = findMainFile(skillDir);
  if (!mainFile) return {};
  const content = fs.readFileSync(mainFile, 'utf8');
  return parseFrontmatter(content);
}

function findMainFile(skillDir) {
  for (const name of ['SKILL.md', 'AGENT.md']) {
    const f = path.join(skillDir, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// ── Built-in skill discovery ──────────────────────────────────────────────────

function listBuiltInSkills() {
  try {
    const reg = require(path.join(purpDir(), 'lib', 'skill-registry'));
    return reg.discover(purpDir()).map(s => ({
      name:        s.name,
      description: s.description || '',
      version:     s.metadata?.version || null,
      author:      s.metadata?.author  || 'ECC',
      install_url: null,
      source:      'built-in',
      path:        s.path,
    }));
  } catch {
    // Fallback: scan skills/ directory directly
    const skillsRoot = path.join(purpDir(), 'skills');
    if (!fs.existsSync(skillsRoot)) return [];
    return fs.readdirSync(skillsRoot, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => {
        const meta = parseSkillMeta(path.join(skillsRoot, e.name));
        return {
          name:        meta.name || e.name,
          description: meta.description || '',
          version:     meta.version || null,
          author:      meta.author  || 'ECC',
          install_url: null,
          source:      'built-in',
          path:        path.join(skillsRoot, e.name),
        };
      });
  }
}

// ── Search ────────────────────────────────────────────────────────────────────

function searchSkills(query) {
  const q = query.toLowerCase();
  const results = [];

  // Built-in skills
  for (const skill of listBuiltInSkills()) {
    const nameMatch = skill.name.toLowerCase().includes(q);
    const descMatch = skill.description.toLowerCase().includes(q);
    if (nameMatch || descMatch) {
      results.push({ ...skill, matched_on: nameMatch ? 'name' : 'description' });
    }
  }

  // User-installed skills
  const userReg = readUserRegistry();
  for (const [name, entry] of Object.entries(userReg)) {
    if (
      name.toLowerCase().includes(q) ||
      (entry.description || '').toLowerCase().includes(q)
    ) {
      results.push({
        name:        name,
        description: entry.description || '',
        version:     entry.version     || null,
        author:      entry.author     || null,
        install_url: entry.install_url || null,
        source:      'user',
        installed_at: entry.installed_at,
        path:        entry.path || path.join(userSkillsDir(), name),
        matched_on:  name.toLowerCase().includes(q) ? 'name' : 'description',
      });
    }
  }

  return results;
}

// ── Install ────────────────────────────────────────────────────────────────────

/**
 * Install a skill from:
 *  - A URL (https://... or http://...) — streams the skill bundle
 *  - A local path — copies the directory
 *  - A bare name (e.g. "brand-voice") — resolves from known sources
 */
async function installSkill(source) {
  const isUrl = /^https?:\/\//i.test(source);

  if (isUrl) {
    return installFromUrl(source);
  }

  if (fs.existsSync(source)) {
    return installFromPath(source);
  }

  // Bare name — search built-in for a match and copy it
  const builtins = listBuiltInSkills();
  const match = builtins.find(s => s.name === source || path.basename(s.path) === source);
  if (match) {
    return installFromPath(match.path);
  }

  throw new Error(`install source not found: ${source}`);
}

async function installFromUrl(url) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const parsed = new URL(url);
    const req = protocol.get(url, { headers: { 'User-Agent': 'purpclaw/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        // Follow redirect
        installFromUrl(res.headers.location).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode} for ${url}`)); return;
      }

      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          const buf = Buffer.concat(chunks);
          // Detect: zip/tar archive vs single SKILL.md
          if (buf[0] === 0x50 && buf[1] === 0x4B) {
            // ZIP — extract to user skills dir
            extractZip(buf).then(resolve).catch(reject);
          } else {
            // Assume single file or text — write as SKILL.md in a new dir
            const name = parsedHashName(url);
            writeUserSkill(name, buf.toString('utf8'), url);
            resolve({ name, source });
          }
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('download timeout')); });
  });
}

function parsedHashName(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/');
    const last  = parts[parts.length - 1] || 'skill';
    return last.replace(/\.(md|zip|tar\.gz)$/i, '');
  } catch { return 'skill'; }
}

async function extractZip(buf) {
  // Use yauzl (available in PURPCLAW) or built-in adm-zip if present
  let AdmZip;
  try { AdmZip = require('adm-zip'); } catch { throw new Error('adm-zip not available for ZIP extraction'); }
  const zip    = new AdmZip(buf);
  const entries = zip.getEntries();
  // Find the root dir name from the first entry
  const firstDir = entries[0]?.entryName || 'skill';
  const rootPrefix = firstDir.split('/')[0] + '/';
  const name = rootPrefix.replace(/\/$/, '');
  const destDir = path.join(userSkillsDir(), name);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const rel   = entry.entryName.replace(rootPrefix, '');
    if (!rel) continue;
    const full  = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, entry.getData());
  }
  // Register it
  const meta = parseSkillMeta(destDir);
  registerUserSkill(meta.name || name, destDir, null, meta);
  return { name: meta.name || name, source: 'zip' };
}

async function installFromPath(srcPath) {
  const stat = fs.statSync(srcPath);
  let name, destDir, meta;

  if (stat.isDirectory()) {
    const files = fs.readdirSync(srcPath);
    // Find SKILL.md or AGENT.md to get the name
    const mainFile = ['SKILL.md', 'AGENT.md'].map(f => path.join(srcPath, f)).find(f => fs.existsSync(f));
    if (mainFile) {
      meta = parseSkillMeta(srcPath);
      name = meta.name || path.basename(srcPath);
    } else {
      name = path.basename(srcPath);
    }
    destDir = path.join(userSkillsDir(), name);
    if (fs.existsSync(destDir)) {
      throw new Error(`skill already installed: ${name} (use --force to reinstall)`);
    }
    fs.mkdirSync(destDir, { recursive: true });
    await copyDir(srcPath, destDir);
  } else {
    // Single file
    name = path.basename(srcPath).replace(/\.(md|yaml|json)$/i, '');
    destDir = path.join(userSkillsDir(), name);
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(srcPath, path.join(destDir, 'SKILL.md'));
    meta = parseSkillMeta(destDir);
  }

  registerUserSkill(meta.name || name, destDir, srcPath, meta);
  return { name: meta.name || name, source: srcPath };
}

async function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src,  entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function registerUserSkill(name, skillPath, installUrl, meta) {
  const reg = readUserRegistry();
  reg[name] = {
    version:       meta.version     || null,
    description:   meta.description || '',
    author:        meta.author      || null,
    install_url:   installUrl       || null,
    installed_at:  new Date().toISOString(),
    path:          skillPath,
    files:         (meta.files || []),
    dependencies: (meta.dependencies || []),
  };
  writeUserRegistry(reg);
}

// ── Uninstall ─────────────────────────────────────────────────────────────────

function uninstallSkill(name) {
  const reg = readUserRegistry();
  if (!reg[name]) {
    // Check if it's a built-in (cannot uninstall)
    const builtins = listBuiltInSkills();
    const isBuiltin = builtins.some(s => s.name === name);
    if (isBuiltin) throw new Error(`cannot uninstall built-in skill: ${name}`);
    throw new Error(`skill not found in user registry: ${name}`);
  }
  delete reg[name];
  writeUserRegistry(reg);
  // Do NOT delete the files — spec says "does not delete the file"
  return name;
}

// ── List ───────────────────────────────────────────────────────────────────────

function listAllSkills() {
  const results = [];

  // Built-in skills
  for (const skill of listBuiltInSkills()) {
    results.push({
      name:         skill.name,
      description:  skill.description,
      version:      skill.version,
      author:       skill.author,
      source:       'built-in',
      installed_at: null,
    });
  }

  // User-installed skills
  const userReg = readUserRegistry();
  for (const [name, entry] of Object.entries(userReg)) {
    results.push({
      name:         name,
      description:  entry.description || '',
      version:      entry.version     || null,
      author:       entry.author       || null,
      source:       'user',
      installed_at: entry.installed_at  || null,
    });
  }

  return results;
}

// ── CLI renderer ──────────────────────────────────────────────────────────────

const C = {
  reset  : '\x1b[0m',
  bold   : '\x1b[1m',
  dim    : '\x1b[2m',
  cyan   : '\x1b[36m',
  green  : '\x1b[32m',
  yellow : '\x1b[33m',
  red    : '\x1b[31m',
  blue   : '\x1b[34m',
  gray   : '\x1b[90m',
};

function col(c, s) { return process.stdout.isTTY ? `${c}${s}${C.reset}` : s; }

function printSearchResults(results, query) {
  if (!results.length) {
    console.log(`  ${col(C.gray, 'No skills matching: ' + query)}`);
    return;
  }
  console.log(`\n  ${col(C.bold, results.length + ' result' + (results.length !== 1 ? 's' : '') + ' for:')} ${col(C.cyan, query)}\n`);
  for (const s of results) {
    const tag = s.source === 'user' ? col(C.green, '[user]') : col(C.blue, '[built-in]');
    const version = s.version ? col(C.gray, ' v' + s.version) : '';
    const matched  = col(C.gray, '(' + s.matched_on + ')');
    console.log(`  ${tag}  ${col(C.white + C.bold, s.name)}${version}  ${matched}`);
    if (s.description) console.log(`          ${col(C.gray, s.description)}`);
    if (s.author)       console.log(`          ${col(C.gray, 'by ' + s.author)}`);
    console.log();
  }
}

function printSkillList(skills) {
  const builtin = skills.filter(s => s.source === 'built-in');
  const user    = skills.filter(s => s.source === 'user');

  console.log(`\n  ${col(C.bold, 'Built-in Skills')} ${col(C.gray, '(' + builtin.length + ')')}`);
  if (!builtin.length) {
    console.log(`  ${col(C.gray, '  (none)')}`);
  } else {
    for (const s of builtin) {
      const version = s.version ? col(C.gray, ' v' + s.version) : '';
      console.log(`  ${col(C.blue, '*')}  ${col(C.white + C.bold, s.name)}${version}`);
      if (s.description) console.log(`      ${col(C.gray, s.description)}`);
    }
  }

  console.log(`\n  ${col(C.bold, 'User-Installed Skills')} ${col(C.gray, '(' + user.length + ')')}`);
  if (!user.length) {
    console.log(`  ${col(C.gray, '  (none — use `purpclaw skills install <name-or-url>`)')}`);
  } else {
    for (const s of user) {
      const version = s.version ? col(C.gray, ' v' + s.version) : '';
      const date    = s.installed_at ? col(C.gray, ' · ' + new Date(s.installed_at).toLocaleDateString()) : '';
      console.log(`  ${col(C.green, '*')}  ${col(C.white + C.bold, s.name)}${version}${date}`);
      if (s.description) console.log(`      ${col(C.gray, s.description)}`);
    }
  }
  console.log();
}

// ── Module exports ────────────────────────────────────────────────────────────

module.exports = {
  searchSkills,
  installSkill,
  uninstallSkill,
  listAllSkills,
  listBuiltInSkills,
  printSearchResults,
  printSkillList,
  userRegistryPath,
  userSkillsDir,
};
