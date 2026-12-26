'use strict';

/**
 * test-soul-memory.js
 * ══════════════════════════════════════════════════════
 * USER.md / MEMORY.md contract enforcement test.
 */

const fs = require('fs');
const path = require('path');
const sm = require('../../lib/soul-memory');

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  \x1b[32m✓\x1b[0m  ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m  ${name}${detail ? ' — ' + detail : ''}`); }
}

function run() {
  console.log('\n  \x1b[36mSOUL MEMORY CONTRACT — Test Suite\x1b[0m\n');

  // ── Test 1: readContracts returns both files ─────────────────────────
  console.log('  ── Test 1: readContracts returns both files ──');
  const r = sm.readContracts();
  check('USER.md exists', r.user.exists);
  check('MEMORY.md exists', r.memory.exists);
  check('USER.md has content', r.user.content.length > 0);
  check('MEMORY.md has content', r.memory.content.length > 0);
  check('USER.md is reasonably sized', r.user.chars > sm.USER_MIN_CHARS && r.user.chars < sm.USER_MAX_CHARS * 2, `chars=${r.user.chars}`);
  check('MEMORY.md is reasonably sized', r.memory.chars > sm.MEMORY_MIN_CHARS && r.memory.chars < sm.MEMORY_MAX_CHARS * 2, `chars=${r.memory.chars}`);

  // ── Test 2: validateContracts — current state should pass ───────────
  console.log('\n  ── Test 2: validateContracts on current state ──');
  const v = sm.validateContracts();
  check('no error-severity issues on current state', v.ok, JSON.stringify(v.issues.filter(i => i.severity === 'error')));
  check('USER.md in size window', v.user.chars >= sm.USER_MIN_CHARS && v.user.chars <= sm.USER_MAX_CHARS, `chars=${v.user.chars}`);
  check('MEMORY.md in size window', v.memory.chars >= sm.MEMORY_MIN_CHARS && v.memory.chars <= sm.MEMORY_MAX_CHARS, `chars=${v.memory.chars}`);

  // ── Test 3: size limits are enforced ─────────────────────────────────
  console.log('\n  ── Test 3: size limits are enforced ──');
  const bigContent = 'x'.repeat(sm.USER_MAX_CHARS + 100);
  let threw = false;
  try { sm.updateContract('USER.md', bigContent); } catch (e) { threw = true; }
  check('over-limit USER.md write is rejected', threw);

  // ── Test 4: TOCTOU guard works ──────────────────────────────────────
  console.log('\n  ── Test 4: TOCTOU guard prevents stale writes ──');
  // Read current state
  const before = sm.readContracts();
  // Simulate external modification by touching the file
  fs.utimesSync(sm.USER_FILE, new Date(), new Date());
  // Now try to update with stale mtime — should throw
  let toctouThrew = false;
  try { sm.updateContract('USER.md', 'new content', before.user.mtime); } catch (e) { toctouThrew = true; }
  check('TOCTOU guard throws on stale mtime', toctouThrew);

  // ── Test 5: prompt context builder ──────────────────────────────────
  console.log('\n  ── Test 5: buildPromptContext produces valid injection ──');
  const ctx = sm.buildPromptContext();
  check('prompt context is non-empty', ctx.length > 0);
  check('prompt context includes USER.md marker', ctx.includes('USER.md'));
  check('prompt context includes MEMORY.md marker', ctx.includes('MEMORY.md'));
  check('prompt context has end markers', ctx.includes('end USER.md') && ctx.includes('end MEMORY.md'));
  check('prompt context starts with USER.md then MEMORY.md', ctx.indexOf('USER.md') < ctx.indexOf('MEMORY.md'));

  // Test truncation
  const big = sm.buildPromptContext({ maxChars: 100 });
  check('truncation works (truncated marker present)', big.includes('truncated'), `len=${big.length}`);

  // ── Test 6: write/read round-trip preserves content ─────────────────
  console.log('\n  ── Test 6: write/read round-trip preserves content ──');
  // Save current state first (don't clobber)
  const userBackup = r.user.content;
  const memoryBackup = r.memory.content;
  // Write test content
  const testUser = '# USER.md test\n\nStable test fact: ' + 'A'.repeat(500);
  const testMemory = '# MEMORY.md test\n\nCurrent: ' + 'B'.repeat(200);
  sm.updateContract('USER.md', testUser);
  sm.updateContract('MEMORY.md', testMemory);
  const r2 = sm.readContracts();
  check('USER.md round-trip preserves content', r2.user.content === testUser);
  check('MEMORY.md round-trip preserves content', r2.memory.content === testMemory);
  // Restore
  sm.updateContract('USER.md', userBackup);
  sm.updateContract('MEMORY.md', memoryBackup);
  const r3 = sm.readContracts();
  check('USER.md restored to original', r3.user.content === userBackup);
  check('MEMORY.md restored to original', r3.memory.content === memoryBackup);

  // ── Summary ──────────────────────────────────────────────────────────
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
  console.log(`  \x1b[32m\x1b[1mSOUL MEMORY CONTRACT: VALIDATED\x1b[0m`);
  console.log(`  USER.md + MEMORY.md enforced as the high-signal prompt context.`);
  console.log(`  Size limits, TOCTOU guard, prompt injection all verified.\n`);
}

if (require.main === module) {
  run();
}
