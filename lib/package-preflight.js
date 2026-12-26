'use strict';

/**
 * Native package-operation preflight.
 *
 * This is deliberately read-only. It establishes the real host OS, nearest
 * project manifest, lockfile contract and requested package-manager command
 * before the shell is allowed to improvise an install. It complements
 * driver-preflight.js; it is not another installer or execution path.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const LOCKFILES = Object.freeze({
  npm: 'package-lock.json',
  pnpm: 'pnpm-lock.yaml',
  yarn: 'yarn.lock',
  bun: 'bun.lockb',
});

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function nearestManifest(start = process.cwd()) {
  let dir = path.resolve(start);
  try { if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) dir = path.dirname(dir); } catch {}
  for (;;) {
    const manifestPath = path.join(dir, 'package.json');
    if (fs.existsSync(manifestPath)) {
      return { projectRoot: dir, manifestPath, manifest: readJson(manifestPath) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { projectRoot: null, manifestPath: null, manifest: null };
    dir = parent;
  }
}

function packageManagerContract(projectRoot, manifest) {
  if (!projectRoot) return { manager: null, source: 'no-manifest', explicit: false, lockfiles: [], ambiguous: false };
  const lockfiles = Object.entries(LOCKFILES)
    .filter(([, file]) => fs.existsSync(path.join(projectRoot, file)))
    .map(([manager, file]) => ({ manager, file }));
  const declared = typeof manifest?.packageManager === 'string'
    ? manifest.packageManager.split('@')[0].trim().toLowerCase()
    : '';
  if (declared) return { manager: declared, source: 'package.json#packageManager', explicit: true, lockfiles, ambiguous: false };
  if (lockfiles.length === 1) return { manager: lockfiles[0].manager, source: lockfiles[0].file, explicit: false, lockfiles, ambiguous: false };
  if (lockfiles.length > 1) {
    // package-lock is the safest compatibility default for this CommonJS
    // workstation when the project failed to declare a manager. We still make
    // the ambiguity visible so the agent does not silently rewrite other locks.
    const npm = lockfiles.find(x => x.manager === 'npm');
    return { manager: npm ? 'npm' : lockfiles[0].manager, source: npm ? npm.file : lockfiles[0].file,
      explicit: false, lockfiles, ambiguous: true };
  }
  return { manager: 'npm', source: 'default-no-lockfile', explicit: false, lockfiles, ambiguous: false };
}

function parsePackageCommand(command) {
  const text = String(command || '').trim();
  const match = text.match(/^(?:call\s+)?(npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+([^\r\n]+)/i);
  if (!match) return { isPackageCommand: false, isInstall: false };
  const manager = match[1].toLowerCase();
  const tail = match[2].trim();
  const verb = (tail.match(/^([^\s;&|]+)/) || [,''])[1].toLowerCase();
  const installVerbs = manager === 'npm' ? ['install', 'i', 'ci'] : ['install', 'i', 'add'];
  const isInstall = installVerbs.includes(verb);
  const global = /(?:^|\s)(?:-g|--global)(?:\s|$)/i.test(tail);
  const args = tail.match(/"[^"]*"|'[^']*'|[^\s;&|]+/g) || [];
  const packageTokens = isInstall ? args.slice(1).filter(x => !x.startsWith('-')) : [];
  const packages = packageTokens.map(token => {
    const value = token.replace(/^['"]|['"]$/g, '');
    if (/^(?:\.|\/|[A-Za-z]:\\|https?:|git\+|file:)/i.test(value)) return null;
    if (value.startsWith('@')) {
      const m = value.match(/^(@[^/]+\/[^@]+)(?:@(.+))?$/);
      return m ? { name: m[1], version: m[2] || null } : null;
    }
    const at = value.lastIndexOf('@');
    return at > 0 ? { name: value.slice(0, at), version: value.slice(at + 1) || null } : { name: value, version: null };
  }).filter(Boolean);
  const changesDependencyClass = /(?:^|\s)(?:-D|--save-dev|-P|--save-prod|-E|--save-exact)(?:\s|$)/.test(tail);
  return { isPackageCommand: true, isInstall, manager, verb, global, packages, changesDependencyClass, command: text };
}

function runtimeSnapshot(cwd = process.cwd()) {
  const resolvedCwd = path.resolve(cwd);
  const found = nearestManifest(resolvedCwd);
  const contract = packageManagerContract(found.projectRoot, found.manifest);
  const platformNames = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  return {
    platform: process.platform,
    operatingSystem: platformNames[process.platform] || os.type(),
    release: os.release(),
    arch: process.arch,
    node: process.versions.node,
    cwd: resolvedCwd,
    projectRoot: found.projectRoot,
    manifestPath: found.manifestPath,
    packageManager: contract,
  };
}

function inspectPackageCommand(command, cwd = process.cwd()) {
  const parsed = parsePackageCommand(command);
  const runtime = runtimeSnapshot(cwd);
  if (!parsed.isPackageCommand) return { ...parsed, runtime, allowed: true, warnings: [] };
  const warnings = [];
  const contract = runtime.packageManager;
  const requiresManifest = parsed.isInstall && !parsed.global;
  if (contract.ambiguous) warnings.push(`multiple lockfiles present: ${contract.lockfiles.map(x => x.file).join(', ')}`);
  if (requiresManifest && !runtime.manifestPath) {
    return { ...parsed, runtime, requiresManifest, allowed: false, code: 'PACKAGE_MANIFEST_NOT_FOUND', warnings,
      reason: `No package.json exists at or above ${runtime.cwd}. Run the operation from the actual package root.` };
  }
  const managerMismatch = Boolean(parsed.isInstall && contract.manager && parsed.manager !== contract.manager &&
    (contract.explicit || !contract.ambiguous));
  if (managerMismatch) {
    return { ...parsed, runtime, requiresManifest, allowed: false, code: 'PACKAGE_MANAGER_MISMATCH', warnings,
      reason: `This project is owned by ${contract.manager} (${contract.source}); refusing to mutate its lockfile with ${parsed.manager}.` };
  }
  const manifest = runtime.manifestPath ? readJson(runtime.manifestPath) : null;
  const declared = { ...(manifest?.dependencies || {}), ...(manifest?.devDependencies || {}), ...(manifest?.optionalDependencies || {}) };
  const packageStates = (parsed.packages || []).map(pkg => {
    const packagePath = runtime.projectRoot
      ? path.join(runtime.projectRoot, 'node_modules', ...pkg.name.split('/'), 'package.json')
      : null;
    return { ...pkg, declared: Object.hasOwn(declared, pkg.name), installed: Boolean(packagePath && fs.existsSync(packagePath)),
      declaredVersion: declared[pkg.name] || null };
  });
  const noOp = Boolean(parsed.isInstall && !parsed.global && !parsed.changesDependencyClass && packageStates.length &&
    packageStates.every(pkg => pkg.declared && pkg.installed && !pkg.version));
  return { ...parsed, runtime, requiresManifest, packageStates, noOp, allowed: true, warnings,
    ...(noOp ? { code: 'PACKAGE_ALREADY_INSTALLED',
      reason: `${packageStates.map(x => x.name).join(', ')} already ${packageStates.length === 1 ? 'exists' : 'exist'} in this project and node_modules; installation is a safe no-op.` } : {}) };
}

function failureAdvice(preflight, stderr = '', stdout = '', exitCode = undefined) {
  const output = `${stderr}\n${stdout}`;
  const steps = [];
  let kind = 'PACKAGE_INSTALL_FAILED';
  if (exitCode === null) {
    kind = 'PACKAGE_COMMAND_TIMEOUT';
    steps.push('The package process exceeded its lease. Inspect whether a download/build was still progressing, then retry with the project manager and an install-appropriate timeout.');
  } else if (/ERESOLVE|unable to resolve dependency tree/i.test(output)) {
    kind = 'DEPENDENCY_CONFLICT';
    steps.push('Inspect the conflicting dependency and installed tree; do not repeat with --force or --legacy-peer-deps blindly.');
  } else if (/ENOSPC|no space left/i.test(output)) {
    kind = 'DISK_FULL';steps.push('Inspect governed disk usage and free space before retrying.');
  } else if (/EPERM|EACCES|operation not permitted|access is denied/i.test(output)) {
    kind = 'FILE_LOCK_OR_PERMISSION';steps.push('Identify the process locking the target and release that owned process before retrying; do not default to elevation.');
  } else if (/ETIMEDOUT|ECONNRESET|EAI_AGAIN|network.*timeout|socket hang up/i.test(output)) {
    kind = 'PACKAGE_NETWORK_FAILURE';steps.push('Treat as retryable network/provider failure and retry without changing the package manager or lockfiles.');
  } else if (/ENOENT.*package\.json|Could not read package\.json|package\.json.*not found/i.test(output)) {
    kind = 'WRONG_PACKAGE_ROOT';steps.push(`Run from the discovered package root: ${preflight.runtime.projectRoot || 'none found'}.`);
  } else {
    steps.push('Read the first causal npm/package-manager error above; correct that cause before retrying the same command.');
  }
  if (preflight.warnings?.length) steps.push(...preflight.warnings.map(w => `Resolve project ambiguity: ${w}.`));
  return { kind, retrySameCommand: false, steps };
}

function promptBlock(cwd = process.cwd()) {
  const r = runtimeSnapshot(cwd), pm = r.packageManager;
  const locks = pm.lockfiles.length ? pm.lockfiles.map(x => x.file).join(', ') : 'none';
  return [
    '# Native workstation preflight (live, not assumed)',
    `Host OS: ${r.operatingSystem} ${r.release} (${r.platform}/${r.arch}) · Node ${r.node}`,
    `Project root: ${r.projectRoot || 'not discovered'} · package manager: ${pm.manager || 'none'} (${pm.source}) · lockfiles: ${locks}`,
    'Before installing anything: inspect the existing project/manifests and query PurpClaw capabilities; prefer capability_execute or an installed native driver/skill/tool.',
    'Use an already-installed dependency before adding another. Install only when the capability is genuinely missing, from the discovered package root, with its owning package manager.',
    'Never switch package managers, rewrite lockfiles, add --force, or repeat a failed install blindly. Read the structured preflight/failure cause, correct it, then verify behaviour.',
  ].join('\n');
}

module.exports = {
  LOCKFILES,
  nearestManifest,
  packageManagerContract,
  parsePackageCommand,
  runtimeSnapshot,
  inspectPackageCommand,
  failureAdvice,
  promptBlock,
};
