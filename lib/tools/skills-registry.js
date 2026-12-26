'use strict';
/**
 * lib/tools/skills-registry.js — Bulk registration of all Hermes skills
 * as native PurpClaw tools. Scans skills/ directory, registers every skill
 * that has executable code, and loads prompt-only skills as references.
 *
 * Production-grade behavior:
 *   - Skills that declare required optional deps (e.g. torch, transformers)
 *     and find those deps missing register as: "Skill unavailable: missing
 *     package X. Install: pip install -r requirements.skills.<group>.txt"
 *   - The tool still gets registered, but its execute() returns the
 *     guidance message instead of crashing on ImportError.
 *   - The skill is marked as "degraded" in its metadata so health checks
 *     can report on it.
 */
const fs = require('fs');
const path = require('path');
const { execSafe } = require('../child-registry');

const SKILLS_DIR = path.join(__dirname, '..', '..', 'skills');
const ROOT = path.resolve(__dirname, '..', '..');
const REQUIREMENTS_GROUPS = {
  ml: 'requirements.skills.ml.txt',
  media: 'requirements.skills.media.txt',
  crypto: 'requirements.skills.crypto.txt',
  web: 'requirements.skills.web.txt',
};

/**
 * Register all executable skills into a tool registry.
 * @param {object} registry — the registry object with a .register() method
 */
function registerAllSkills(registry) {
  const skills = scanSkills();
  let count = 0;
  let degraded = 0;

  for (const skill of skills) {
    if (!skill.hasScript) continue;

    // Importing every optional Python package at gateway startup can block
    // admission for minutes. Probe the selected executor when it is invoked.
    skill.missingDeps = [];
    skill.degraded = false;
    skill.dependencyState = skill.requirements ? 'CHECK_ON_EXECUTION' : 'NO_OPTIONAL_DEPENDENCIES';

    let description = skill.description || `Execute the ${skill.name} skill`;
    if (skill.degraded) {
      description += ` [DEGRADED: missing ${missing.join(', ')}]`;
    }

    const inputSchema = {
      type: 'object',
      properties: {
        args: { type: 'string', description: 'Arguments to pass to the skill executor (optional)' },
        query: { type: 'string', description: 'Alias for args — search/query text' },
      },
    };

    registry.register({
      name: `skill_${skill.name.replace(/[^a-zA-Z0-9_]/g, '_')}`,
      description: description.substring(0, 300),
      inputSchema,
      execute: async (args) => {
        skill.missingDeps = probeMissingDeps(skill);
        skill.degraded = skill.missingDeps.length > 0;
        skill.dependencyState = skill.degraded ? 'MISSING_DEPENDENCIES' : 'DEPENDENCIES_AVAILABLE';
        if (skill.degraded) {
          // Graceful: return guidance, don't crash
          return {
            ok: false,
            degraded: true,
            error: `Skill unavailable: missing package ${skill.missingDeps.join(', ')}`,
            install: `Install: pip install ${skill.missingDeps.join(' ')}`,
            requirements: skill.requirements,
            skill: skill.name,
          };
        }
        // Models reasonably call a search skill with {query:…}, {input:…} or
        // {text:…}; only `args` was read, so the script got no argv and printed
        // its usage banner — which looks like a broken tool, not a bad call.
        const a = args || {};
        if (!a.args && !a.argv) {
          const alias = a.query ?? a.input ?? a.text ?? a.prompt ?? a.q ?? a.search;
          // One logical value → one argv entry, so a multi-word query survives.
          if (alias != null) a.argv = [String(alias)];
        }
        return executeSkill(skill, a);
      },
    });
    count++;
    if (skill.degraded) degraded++;
  }

  return { registered: count, degraded, total: skills.length };
}

/**
 * Extract the "requires:" field from SKILL.md frontmatter.
 * Format: requires: [torch, transformers]
 *      or: requires: { ml: [torch, transformers], media: [kokoro] }
 */
function extractRequirements(skillMd) {
  if (!fs.existsSync(skillMd)) return null;
  try {
    const content = fs.readFileSync(skillMd, 'utf8');
    // Match: requires: [package1, package2]
    const listMatch = content.match(/^requires:\s*\[([^\]]+)\]/m);
    if (listMatch) {
      return {
        ml: listMatch[1].split(',').map(s => s.trim()).filter(Boolean),
      };
    }
    // Match: requires: { ml: [torch], media: [kokoro] }
    const mapMatch = content.match(/^requires:\s*\{([\s\S]+?)\}/m);
    if (mapMatch) {
      const result = {};
      const body = mapMatch[1];
      const fieldMatches = body.matchAll(/(\w+):\s*\[([^\]]+)\]/g);
      for (const m of fieldMatches) {
        result[m[1]] = m[2].split(',').map(s => s.trim()).filter(Boolean);
      }
      return Object.keys(result).length > 0 ? result : null;
    }
  } catch {}
  return null;
}

/**
 * Probe which declared deps are missing.
 * Returns array of missing package names (e.g. ['torch', 'transformers']).
 */
function probeMissingDeps(skill) {
  if (!skill.requirements) return [];
  const missing = [];
  for (const [, packages] of Object.entries(skill.requirements)) {
    for (const pkg of packages) {
      if (!isImportable(pkg)) {
        missing.push(pkg);
      }
    }
  }
  return missing;
}

/**
 * Check if a Python package is importable. Cache results.
 */
const _importCache = new Map();
function isImportable(pkgName) {
  if (_importCache.has(pkgName)) return _importCache.get(pkgName);
  try {
    // Try `python -c "import X"` first
    const py = process.env.PYTHON_BIN || 'python';
    const r = require('child_process').spawnSync(
      py, ['-c', `import ${pkgName}`],
      { stdio: 'ignore', timeout: 5000, windowsHide: true }
    );
    const ok = r.status === 0;
    _importCache.set(pkgName, ok);
    return ok;
  } catch {
    _importCache.set(pkgName, false);
    return false;
  }
}

function scanSkills() {
  const skills = [];
  for (const definition of require('../skill-registry').discover()) {
    if (definition.inline) {
      skills.push({ name: definition.name, canonicalId: definition.name,
        description: definition.description, hasScript: false, scripts: [], requirements: null });
      continue;
    }
    const originalDirectory = definition.originalPath && fs.existsSync(definition.originalPath)
      ? path.dirname(definition.originalPath) : null;
    const skillPath = definition.harvested
      ? originalDirectory || path.join(ROOT, 'purp mobile/app/src/main/assets/native_skills', definition.name)
      : definition.path;
    const skillMd = definition.main;
    const description = definition.description;
    // Preserve existing executable tool IDs while exposing the shared inventory ID.
    const name = definition.harvested ? definition.name : path.basename(skillPath);
    const requirements = extractRequirements(skillMd);

    const scripts = [];
    findScripts(skillPath, scripts);

      skills.push({
        name, canonicalId: definition.name, description, path: skillPath,
        hasScript: scripts.length > 0, scripts, requirements,
      });
  }

  return skills;
}

function findScripts(dir, results, depth = 0) {
  if (depth > 3) return;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (fs.statSync(full).isDirectory()) {
        if (entry !== 'node_modules' && entry !== '__pycache__' && entry !== '.git') {
          findScripts(full, results, depth + 1);
        }
      } else if (entry.endsWith('.js') || entry.endsWith('.py') || entry.endsWith('.sh')) {
        results.push(full);
      }
    }
  } catch {}
}

async function executeSkill(skill, args) {
  const script = findBestScript(skill.scripts);
  if (!script) return { ok: false, error: `No executable script found for ${skill.name}` };

  try {
    const ext = path.extname(script);
    let command = null, cmdArgs = null;

    if (ext === '.py') {
      command = process.env.PYTHON_BIN || 'python';
      cmdArgs = [script];
    } else if (ext === '.js') {
      command = process.execPath;
      cmdArgs = [script];
    } else if (ext === '.sh') {
      command = 'bash';
      cmdArgs = [script];
    } else {
      return { ok: false, error: `Unknown script type: ${ext}` };
    }

    // argv wins: it is already a list of discrete arguments, so a multi-word
    // value stays one argument. The `args` string is tokenized quote-aware —
    // a naive split(' ') turned the query "purpclaw ai" into query="purpclaw"
    // and max_results="ai", which the search CLI rejected as a usage error.
    if (args && Array.isArray(args.argv)) {
      cmdArgs.push(...args.argv.map(String));
    } else if (args && args.args) {
      const toks = String(args.args).match(/"[^"]*"|'[^']*'|\S+/g) || [];
      cmdArgs.push(...toks.map(t => t.replace(/^["']|["']$/g, '')));
    }

    const result = await execSafe(command, cmdArgs, { timeoutMs: 30000 });
    return {
      // execSafe reports `code`, not `ok`. Reading result.ok gave undefined, so
      // EVERY skill returned ok:false — a successful search with 2.3KB of
      // results still read as a failure. Judge it by the exit code.
      ok: result.code === 0,
      stdout: result.stdout?.substring(0, 5000),
      stderr: result.stderr?.substring(0, 1000),
      exitCode: result.code,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function findBestScript(scripts) {
  const mainNames = ['main', 'index', 'run', 'app', 'server', 'cli', 'start', '__main__'];
  for (const s of scripts) {
    const base = path.basename(s, path.extname(s));
    if (mainNames.includes(base)) return s;
  }
  for (const s of scripts) {
    const rel = path.relative(path.dirname(path.dirname(s)), s);
    if (!rel.includes(path.sep)) return s;
  }
  return scripts[0];
}

/**
 * Health summary for the doctor scorecard.
 */
function getSkillHealth() {
  const skills = scanSkills();
  const withReqs = skills.filter(s => s.requirements);
  const degraded = withReqs.filter(s => probeMissingDeps(s).length > 0);
  return {
    total: skills.length,
    with_requirements_declared: withReqs.length,
    degraded_count: degraded.length,
    degraded: degraded.map(s => ({
      name: s.name,
      missing: probeMissingDeps(s),
    })),
  };
}

module.exports = {
  registerAllSkills, scanSkills, executeSkill, getSkillHealth,
  extractRequirements, probeMissingDeps, isImportable,
};
