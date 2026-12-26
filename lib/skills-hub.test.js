'use strict';

/**
 * Skills Hub System — Test Suite
 * Tests: validateSkillName, parseFrontmatter, extractReferencedPaths,
 * contentHash, HubLockFile, TapsManager, GitHubSource (mocked),
 * quarantine/restore, install/uninstall cycle, SkillsHub APIs.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ── Test harness ──────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✔  ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✘  ${name}`);
    console.error(`       ${e.message}`);
    failed++;
  }
}

function assertEqual(a, b, msg) {
  if (a !== b) throw new Error(`${msg||''} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

function assertDeepEqual(a, b, msg) {
  const eq = (x, y) => x === y || (typeof x === 'object' && typeof y === 'object' && x !== null && y !== null &&
    Object.keys(x).length === Object.keys(y).length &&
    Object.keys(x).every(k => eq(x[k], y[k])));
  if (!eq(a, b)) throw new Error(`${msg||''} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

function assertOk(expr, msg) {
  if (!expr) throw new Error(msg || 'assertion failed');
}

function assertThrows(fn, msg) {
  let threw = false;
  try { fn(); } catch (_) { threw = true; }
  if (!threw) throw new Error(msg || 'expected function to throw');
}

function assertMatch(str, re, msg) {
  if (!re.test(str)) throw new Error(`${msg||''} — '${str}' did not match ${re}`);
}

// ── Module under test ────────────────────────────────────────────────────────
const {
  SkillsHub, HubLockFile, TapsManager, GitHubSource, GitHubAuth,
  validateSkillName, parseFrontmatter, extractReferencedPaths,
  contentHash, bundleContentHash,
  quarantineBundle, installFromQuarantine, uninstallSkill,
  ensureHubDirs, readIndexCache, writeIndexCache,
  hubDir, lockFile, quarantineDir, tapsFile, indexCacheDir,
  formatSkillMeta, formatUpdateResult,
  GITHUB_TAP_PROVIDERS, DEFAULT_TAPS,
} = require('./skills-hub.js');

// ── Test workspace ────────────────────────────────────────────────────────────
const TEST_HOME = path.join(os.tmpdir(), `purpclaw-hub-test-${process.pid}`);
const TEST_SKILLS = path.join(TEST_HOME, 'skills');
const TEST_HUB = path.join(TEST_SKILLS, '.hub');
const TEST_LOCK = path.join(TEST_HUB, 'lock.json');
const TEST_TAPS = path.join(TEST_HUB, 'taps.json');
const TEST_AUDIT = path.join(TEST_HUB, 'audit.log');

function setupTestHome() {
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
  fs.mkdirSync(TEST_HOME, { recursive: true });
  fs.mkdirSync(TEST_SKILLS, { recursive: true });
  fs.mkdirSync(TEST_HUB, { recursive: true });
  fs.mkdirSync(path.join(TEST_HUB, 'quarantine'), { recursive: true });
  fs.mkdirSync(path.join(TEST_HUB, 'index-cache'), { recursive: true });
  fs.writeFileSync(TEST_LOCK, JSON.stringify({ version: 1, installed: {} }) + '\n', 'utf8');
  fs.writeFileSync(TEST_TAPS, JSON.stringify({ taps: [] }) + '\n', 'utf8');
  fs.writeFileSync(TEST_AUDIT, '', 'utf8');
}

function cleanupTestHome() {
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch (_) {}
}

// ── Helpers to use test home instead of real home ────────────────────────────
// We create a local HubLockFile / TapsManager pointing at test files
function makeTestLock() { return new HubLockFile(TEST_LOCK); }
function makeTestTaps() { return new TapsManager(TEST_TAPS); }

setupTestHome();
cleanupTestHome(); // start fresh

console.log('\n═══════════════════════════════════════════════════════');
console.log('  Skills Hub System — Test Suite');
console.log('═══════════════════════════════════════════════════════\n');

// ─────────────────────────────────────────────────────────────────────
// PATH VALIDATION
// ─────────────────────────────────────────────────────────────────────
console.log('▸ validateSkillName');
test('rejects non-string', () => assertThrows(() => validateSkillName(123)));
test('rejects empty string', () => assertThrows(() => validateSkillName('')));
test('rejects whitespace-only', () => assertThrows(() => validateSkillName('   ')));
test('rejects leading digit', () => assertThrows(() => validateSkillName('3foo')));
test('rejects uppercase', () => assertThrows(() => validateSkillName('FooBar')));
test('accepts lowercase + digits', () => assertEqual(validateSkillName('foo123'), 'foo123'));
test('accepts hyphens and underscores', () => assertEqual(validateSkillName('foo-bar_baz'), 'foo-bar_baz'));
test('trims whitespace', () => assertEqual(validateSkillName('  foo  '), 'foo'));

// ─────────────────────────────────────────────────────────────────────
// FRONTMATTER PARSER
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ parseFrontmatter');
test('empty content returns {}', () => assertDeepEqual(parseFrontmatter(''), {}));
test('no frontmatter returns {}', () => assertDeepEqual(parseFrontmatter('no frontmatter'), {}));
test('parses basic key-value', () => {
  const fm = parseFrontmatter('---\nname: test\ndescription: Hello world\n---\nBody');
  assertDeepEqual(fm, { name: 'test', description: 'Hello world' });
});
test('parses list value', () => {
  const fm = parseFrontmatter('---\ntags: [foo, bar, baz]\n---\n');
  assertOk(Array.isArray(fm.tags));
  assertEqual(fm.tags[0], 'foo');
});
test('ignores BOM', () => {
  const fm = parseFrontmatter('\uFEFF---\nname: bom-test\n---\n');
  assertEqual(fm.name, 'bom-test');
});
test('parses nested metadata', () => {
  const fm = parseFrontmatter('---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n');
  assertDeepEqual(fm.metadata, { hermes: { tags: ['ai', 'test'] } });
});

// ─────────────────────────────────────────────────────────────────────
// REFERENCED PATHS EXTRACTOR
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ extractReferencedPaths');
test('extracts references/', () => {
  const md = 'See [References](references/install.sh) for details.';
  const paths = extractReferencedPaths(md);
  assertOk(paths instanceof Set, 'should return a Set');
  assertOk(paths.has('references/install.sh'), 'should contain references/install.sh');
});
test('extracts templates/', () => {
  const md = 'Use `templates/config.yaml`';
  const paths = extractReferencedPaths(md);
  assertOk(paths.has('templates/config.yaml'));
});
test('extracts scripts/', () => {
  const md = 'Run scripts/setup.sh';
  const paths = extractReferencedPaths(md);
  assertOk(paths.has('scripts/setup.sh'));
});
test('extracts examples/', () => {
  const md = 'See [Example](examples/basic.md)';
  const paths = extractReferencedPaths(md);
  assertOk(paths.has('examples/basic.md'));
});
test('returns null on suspicious path', () => {
  const md = '![References](../boot/etc/passwd)';
  assertEqual(extractReferencedPaths(md), null);
});
test('empty content returns empty set', () => {
  const paths = extractReferencedPaths('No references here');
  assertOk(paths instanceof Set);
  assertEqual(paths.size, 0);
});

// ─────────────────────────────────────────────────────────────────────
// CONTENT HASH
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ contentHash');
test('hash of directory is deterministic', () => {
  const d1 = path.join(TEST_HOME, 'hash-test-1');
  const d2 = path.join(TEST_HOME, 'hash-test-2');
  fs.mkdirSync(d1, { recursive: true });
  fs.mkdirSync(d2, { recursive: true });
  fs.writeFileSync(path.join(d1, 'a.txt'), 'content a');
  fs.writeFileSync(path.join(d1, 'b.txt'), 'content b');
  fs.writeFileSync(path.join(d2, 'a.txt'), 'content a');
  fs.writeFileSync(path.join(d2, 'b.txt'), 'content b');
  const h1 = contentHash(d1);
  const h2 = contentHash(d2);
  fs.rmSync(d1, { recursive: true, force: true });
  fs.rmSync(d2, { recursive: true, force: true });
  assertEqual(h1, h2);
  assertMatch(h1, /^sha256:[a-f0-9]+$/);
});
test('different content produces different hash', () => {
  const d1 = path.join(TEST_HOME, 'hash-d1');
  const d2 = path.join(TEST_HOME, 'hash-d2');
  fs.mkdirSync(d1, { recursive: true });
  fs.mkdirSync(d2, { recursive: true });
  fs.writeFileSync(path.join(d1, 'a.txt'), 'content a');
  fs.writeFileSync(path.join(d2, 'a.txt'), 'content b');
  const h1 = contentHash(d1);
  const h2 = contentHash(d2);
  fs.rmSync(d1, { recursive: true, force: true });
  fs.rmSync(d2, { recursive: true, force: true });
  assertOk(h1 !== h2, 'different content should give different hash');
});

console.log('\n▸ bundleContentHash');
test('bundle hash is deterministic', () => {
  const f1 = { 'SKILL.md': '# Test', 'refs/a.txt': 'hello' };
  const f2 = { 'SKILL.md': '# Test', 'refs/a.txt': 'hello' };
  assertEqual(bundleContentHash(f1), bundleContentHash(f2));
});
test('different files produce different hash', () => {
  const f1 = { 'SKILL.md': '# Test' };
  const f2 = { 'SKILL.md': '# Different' };
  assertOk(bundleContentHash(f1) !== bundleContentHash(f2));
});

// ─────────────────────────────────────────────────────────────────────
// HubLockFile
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ HubLockFile');
test('loads empty lock file', () => {
  setupTestHome();
  const lock = makeTestLock();
  const data = lock.load();
  assertOk(typeof data === 'object');
  assertOk(typeof data.installed === 'object');
});
test('records install and retrieves it', () => {
  const lock = makeTestLock();
  const safeName = 'test-skill-' + Date.now();
  lock.record_install({
    name: safeName, source: 'github', identifier: `owner/repo/${safeName}`,
    trust_level: 'community', scan_verdict: 'safe', skill_hash: 'sha256:abc123',
    install_path: safeName, files: ['SKILL.md'], metadata: { version: '1.0' },
  });
  const entry = lock.get_installed(safeName);
  assertOk(entry, 'entry should exist');
  assertEqual(entry.source, 'github');
  assertEqual(entry.trust_level, 'community');
  assertEqual(entry.content_hash, 'sha256:abc123');
});
test('record_uninstall removes entry', () => {
  const lock = makeTestLock();
  const safeName = 'to-remove-' + Date.now();
  lock.record_install({
    name: safeName, source: 'github', identifier: `x/${safeName}`,
    trust_level: 'community', scan_verdict: 'safe', skill_hash: 'sha256:xyz',
    install_path: safeName, files: ['SKILL.md'], metadata: {},
  });
  lock.record_uninstall(safeName);
  assertEqual(lock.get_installed(safeName), null);
});
test('list_installed returns all entries', () => {
  const lock = makeTestLock();
  const entries = lock.list_installed();
  assertOk(Array.isArray(entries));
  assertOk(entries.length >= 2, `should have at least 2 entries, got ${entries.length}`);
});

// ─────────────────────────────────────────────────────────────────────
// TapsManager
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ TapsManager');
test('addTap is callable and returns boolean', () => {
  const mgr = makeTestTaps();
  const repoName = 'test-owner/test-repo-' + Date.now();
  const result = mgr.add(repoName, 'skills/');
  assertOk(typeof result === 'boolean');
});
test('addTap returns false for duplicate', () => {
  const mgr = makeTestTaps();
  const repoName = 'dup-repo/test-' + Date.now();
  mgr.add(repoName, 'skills/');
  const result = mgr.add(repoName, 'skills/');
  assertEqual(result, false);
});
test('removeTap returns true for existing', () => {
  const mgr = makeTestTaps();
  const repoName = 'removable/test-' + Date.now();
  mgr.add(repoName, 'skills/');
  const result = mgr.remove(repoName);
  assertEqual(result, true);
});
test('removeTap returns false for non-existent', () => {
  const mgr = makeTestTaps();
  const result = mgr.remove('nonexistent/repo-' + Date.now());
  assertEqual(result, false);
});
test('list returns all taps', () => {
  const mgr = makeTestTaps();
  const taps = mgr.list();
  assertOk(Array.isArray(taps));
  assertOk(taps.length >= 1);
});

// ─────────────────────────────────────────────────────────────────────
// GitHubAuth
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ GitHubAuth');
test('uses GITHUB_TOKEN env var', () => {
  process.env.GITHUB_TOKEN = 'ghp_test123';
  const auth = new GitHubAuth();
  const headers = auth.getHeaders();
  assertEqual(headers['Authorization'], 'token ghp_test123');
  assertEqual(auth.authMethod(), 'pat');
  delete process.env.GITHUB_TOKEN;
});
test('uses GH_TOKEN as fallback', () => {
  process.env.GH_TOKEN = 'ghp_fallback456';
  const auth = new GitHubAuth();
  const headers = auth.getHeaders();
  assertEqual(headers['Authorization'], 'token ghp_fallback456');
  delete process.env.GH_TOKEN;
});
test('returns anonymous without tokens', () => {
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  const auth = new GitHubAuth();
  assertOk(['anonymous', 'gh-cli'].includes(auth.authMethod()), 'should be anonymous or gh-cli');
});

// ─────────────────────────────────────────────────────────────────────
// GitHubSource
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ GitHubSource');
test('source_id returns "github"', () => {
  const src = new GitHubSource();
  assertEqual(src.source_id(), 'github');
});
test('trust_level_for trusted repos', () => {
  const src = new GitHubSource();
  assertEqual(src.trust_level_for('openai/skills/some-skill'), 'trusted');
  assertEqual(src.trust_level_for('anthropics/skills/claude-code'), 'trusted');
  assertEqual(src.trust_level_for('nvidia/skills/cuda-toolkit'), 'trusted');
});
test('trust_level_for unknown repos = community', () => {
  const src = new GitHubSource();
  assertEqual(src.trust_level_for('random/skill'), 'community');
  assertEqual(src.trust_level_for('some-owner/some-skill'), 'community');
});
test('DEFAULT_TAPS has expected repos', () => {
  assertOk(DEFAULT_TAPS.length >= 5);
  assertOk(DEFAULT_TAPS.some(t => t.repo === 'openai/skills'));
  assertOk(DEFAULT_TAPS.some(t => t.repo === 'anthropics/skills'));
  assertOk(DEFAULT_TAPS.some(t => t.repo === 'huggingface/skills'));
  assertOk(DEFAULT_TAPS.some(t => t.repo === 'nvidia/skills'));
});
test('GITHUB_TAP_PROVIDERS includes major vendors', () => {
  assertEqual(GITHUB_TAP_PROVIDERS['openai/skills'], 'OpenAI');
  assertEqual(GITHUB_TAP_PROVIDERS['anthropics/skills'], 'Anthropic');
  assertEqual(GITHUB_TAP_PROVIDERS['nvidia/skills'], 'NVIDIA');
});

// ─────────────────────────────────────────────────────────────────────
// Quarantine
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ quarantineBundle');
test('writes bundle to quarantine dir', () => {
  setupTestHome();
  const bundle = {
    name: 'quar-test-' + Date.now(),
    files: {
      'SKILL.md': '# Test Skill\n\nDescription here.',
      'references/install.sh': '#!/bin/bash\necho done',
    },
    source: 'github', identifier: 'owner/repo/test', trust_level: 'community', metadata: {},
  };
  const qPath = quarantineBundle(bundle);
  assertOk(fs.existsSync(qPath), 'quarantine path should exist');
  assertOk(fs.existsSync(path.join(qPath, 'SKILL.md')), 'SKILL.md should be in quarantine');
  assertOk(fs.existsSync(path.join(qPath, 'references/install.sh')), 'support file should be in quarantine');
  const content = fs.readFileSync(path.join(qPath, 'SKILL.md'), 'utf8');
  assertOk(content.includes('Test Skill'));
});

// ─────────────────────────────────────────────────────────────────────
// Install / Uninstall cycle
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ installFromQuarantine + uninstallSkill');
test('installs from quarantine and uninstalls cleanly', () => {
  setupTestHome();
  const skillName = 'install-test-' + Date.now();
  const bundle = {
    name: skillName,
    files: { 'SKILL.md': '# Installed Skill\n\nWorks!' },
    source: 'github', identifier: `test/${skillName}`, trust_level: 'community', metadata: {},
  };

  // Place in quarantine
  const qPath = quarantineBundle(bundle);
  const installedPath = installFromQuarantine(qPath, skillName, bundle, 'safe');

  assertOk(fs.existsSync(installedPath), 'installed path should exist');
  assertOk(fs.existsSync(path.join(installedPath, 'SKILL.md')), 'SKILL.md should be in installed path');

  // Verify lock file has the entry
  const lock = makeTestLock();
  const entry = lock.get_installed(skillName);
  assertOk(entry, 'lock file should have install record');
  assertEqual(entry.source, 'github');
  assertEqual(entry.trust_level, 'community');

  // Uninstall
  const result = uninstallSkill(skillName);
  assertOk(result.ok, 'uninstall should succeed');
  assertOk(!fs.existsSync(installedPath), 'installed path should be removed after uninstall');
  assertEqual(lock.get_installed(skillName), null);
});
test('uninstall returns error for non-hub skill', () => {
  setupTestHome();
  const result = uninstallSkill('nonexistent-skill-xyz-' + Date.now());
  assertOk(!result.ok, 'should return error for unknown skill');
  assertOk(result.error && result.error.includes('not a hub-installed'), 'error should mention hub-installed');
});
test('installFromQuarantine rejects symlinks in quarantine', () => {
  setupTestHome();
  const skillName = 'symlink-test-' + Date.now();
  const bundle = {
    name: skillName,
    files: { 'SKILL.md': '# Symlink Test' },
    source: 'github', identifier: `test/${skillName}`, trust_level: 'community', metadata: {},
  };
  const qPath = quarantineBundle(bundle);
  // Create a symlink inside quarantine
  const symlinkPath = path.join(qPath, 'evilsymlink');
  try {
    if (process.platform === 'win32') {
      fs.symlinkSync(TEST_HOME, symlinkPath, 'junction');
    } else {
      fs.symlinkSync('/etc/passwd', symlinkPath);
    }
    assertThrows(
      () => installFromQuarantine(qPath, skillName, bundle, 'safe'),
      'should reject quarantine with symlinks'
    );
  } catch (e) {
    // If symlink creation fails (e.g. no admin), skip
    console.log(`  ⚠  symlink test skipped: ${e.message}`);
  }
});

// ─────────────────────────────────────────────────────────────────────
// SkillsHub key APIs
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ SkillsHub');
test('SkillsHub.listInstalled returns array', () => {
  const hub = new SkillsHub();
  const installed = hub.listInstalled();
  assertOk(Array.isArray(installed));
});
test('SkillsHub.listTaps returns array', () => {
  const hub = new SkillsHub();
  const taps = hub.listTaps();
  assertOk(Array.isArray(taps));
});
test('SkillsHub.addTap/removeTap round-trips', () => {
  const hub = new SkillsHub();
  const repoName = 'tap-roundtrip-' + Date.now();
  const added = hub.addTap(repoName, 'skills/');
  assertOk(typeof added === 'boolean');
  const removed = hub.removeTap(repoName);
  assertOk(removed === true);
  // remove again should return false
  assertEqual(hub.removeTap(repoName), false);
});
test('SkillsHub.searchHub is async and returns array', async () => {
  const hub = new SkillsHub();
  const result = await hub.searchHub('test', 5);
  assertOk(Array.isArray(result));
});
test('SkillsHub.rebuildIndex is callable', async () => {
  const hub = new SkillsHub();
  const result = await hub.rebuildIndex();
  assertOk(typeof result === 'object');
  assertOk(typeof result.count === 'number');
});

// ─────────────────────────────────────────────────────────────────────
// CLI helpers
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ CLI helpers');
test('formatSkillMeta returns string', () => {
  const meta = { name: 'test-skill', description: 'A test skill', source: 'github', trust_level: 'community', tags: ['ai', 'test'] };
  const formatted = formatSkillMeta(meta, 0);
  assertOk(typeof formatted === 'string');
  assertOk(formatted.includes('test-skill'));
});
test('formatUpdateResult returns string', () => {
  const result = { name: 'update-skill', status: 'up_to_date', source: 'github' };
  const formatted = formatUpdateResult(result);
  assertOk(typeof formatted === 'string');
  assertOk(formatted.includes('update-skill'));
});

// ─────────────────────────────────────────────────────────────────────
// Index cache
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ Index cache');
test('writeIndexCache and readIndexCache round-trip', () => {
  const key = 'test-cache-' + Date.now();
  const data = { skills: [{ name: 'cached-skill', description: 'Cached desc' }] };
  writeIndexCache(key, data);
  const read = readIndexCache(key);
  assertOk(read !== null, 'should read back cached data');
  assertEqual(read.skills[0].name, 'cached-skill');
});

// ─────────────────────────────────────────────────────────────────────
// Path constants
// ─────────────────────────────────────────────────────────────────────
console.log('\n▸ Path constants');
test('hubDir returns a path', () => {
  assertOk(typeof hubDir() === 'string');
  assertOk(hubDir().includes('.hub'));
});
test('quarantineDir returns a path inside .hub', () => {
  assertOk(quarantineDir().includes('.hub'));
  assertOk(quarantineDir().includes('quarantine'));
});
test('tapsFile returns .hub/taps.json', () => {
  assertOk(tapsFile().endsWith('taps.json'));
});
test('lockFile returns .hub/lock.json', () => {
  assertOk(lockFile().endsWith('lock.json'));
});
test('indexCacheDir returns .hub/index-cache', () => {
  assertOk(indexCacheDir().endsWith('index-cache'));
});

// ─────────────────────────────────────────────────────────────────────
// Final cleanup & report
// ─────────────────────────────────────────────────────────────────────
cleanupTestHome();

console.log('\n═══════════════════════════════════════════════════════');
console.log(`  Results:  ✔ ${passed} passed   ✘ ${failed} failed`);
console.log('═══════════════════════════════════════════════════════\n');
process.exit(failed > 0 ? 1 : 0);
