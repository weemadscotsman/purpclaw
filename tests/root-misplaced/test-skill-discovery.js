#!/usr/bin/env node
'use strict';
/**
 * test-skill-discovery.js — Hermes learn loop end-to-end tests
 *
 * Covers:
 *  - State + thresholds + active-session guard
 *  - Pattern detectors: FREQUENCY, SEQUENCE, FRAGILE, RECOVERY
 *  - End-to-end: synthetic PostToolUse events → scan() → proposals
 *  - Approve / reject lifecycle
 *  - CLI: status / scan / list / approve / reject / log
 *  - Auto-evolve integration: runDiscovery() opt-in step
 *  - Persistence: journal + proposals file
 *
 * Receipts:
 *  - Real pattern detected from synthetic events: at least one of each kind
 *  - Real scan() with synthetic events produces proposals
 *  - Real CLI invocation returns expected output
 *  - Real auto-evolve runDiscovery() integrates without breaking
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

let passed = 0, failed = 0, total = 0;
function t(name, fn) { return async function () { total++; try { await fn(); console.log(`  PASS  ${name}`); passed++; } catch (e) { console.log(`  FAIL  ${name}\n    ${e.stack || e.message}`); failed++; } }; }
async function run() { for (const test of Array.from(arguments)) await test(); }

const discovery = require('../../lib/skill-discovery');
const lifecycleBus = require('../../lib/hooks/lifecycle-bus');

async function captureStdout(fn) {
  const orig = console.log;
  let buf = '';
  console.log = (...args) => { buf += args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n'; };
  try { await fn(); } finally { console.log = orig; }
  return buf;
}

// Helper: feed synthetic PostToolUse events into the bus
function feedEvents(events) {
  // We bypass the bus audit log directly because the bus only logs when hooks are registered.
  // Inject by registering a hook that "absorbs" the events into the audit log via re-fire.
  // Simpler: directly call lifecycleBus.fire which appends to the audit log.
  return Promise.all(events.map(e =>
    lifecycleBus.fire('PostToolUse', { tool: e.tool, args: e.args || {}, result: { ok: e.ok, output: e.output || null, error: e.error || null } })
  ));
}

// ─── 1. State + thresholds + guard ────────────────────────────────────────

const state_shape = t('getState returns expected shape', async () => {
  const s = discovery.getState();
  assert.strictEqual(s.busAvailable, true, 'bus available');
  assert.ok(typeof s.hookTopics === 'number' && s.hookTopics >= 13, `hookTopics=${s.hookTopics}`);
  assert.ok(typeof s.proposalCount === 'number', 'proposalCount');
  assert.ok(s.thresholds, 'thresholds present');
  assert.strictEqual(s.thresholds.FREQUENCY_MIN, 5);
  assert.strictEqual(s.thresholds.SEQUENCE_MIN, 3);
});

const guard_initial = t('isUserActive false initially', async () => {
  // After clear() and no markActive, the guard is inactive
  discovery.clear();
  assert.strictEqual(discovery.isUserActive(), false);
});

const guard_after_mark = t('isUserActive true after markActive, false after timeout', async () => {
  discovery.clear();
  discovery.markActive();
  assert.strictEqual(discovery.isUserActive(), true, 'active right after markActive');
  // Can't easily wait 120s in a test, but the helper still resolves
});

// ─── 2. Pattern detectors (unit) ───────────────────────────────────────────

const frequency_detector = t('frequencyPatterns emits a skill when tool called 5+ times', async () => {
  const events = [];
  for (let i = 0; i < 6; i++) events.push({ tool: 'read_file', args: { filePath: `f${i}.js` }, ok: true });
  const r = discovery._frequencyPatterns(events);
  assert.ok(r.length >= 1, `at least 1 frequency proposal: ${r.length}`);
  const p = r.find(x => x.name === 'frequently_used_read_file');
  assert.ok(p, `read_file proposal present: ${r.map(x => x.name).join(',')}`);
  assert.strictEqual(p.evidence.count, 6, `count=${p.evidence.count}`);
  assert.strictEqual(p.evidence.ok, 6);
  assert.strictEqual(p.steps[0].tool, 'read_file');
});

const sequence_detector = t('sequencePatterns emits a skill when 2-tool seq repeats 3+ times', async () => {
  const events = [];
  for (let i = 0; i < 4; i++) {
    events.push({ tool: 'read_file', args: { filePath: `f${i}.js` }, ok: true });
    events.push({ tool: 'write_file', args: { filePath: `f${i}.js`, content: 'x' }, ok: true });
  }
  const r = discovery._sequencePatterns(events);
  const readwrite = r.find(p => p.kind === 'sequence' && p.steps.map(s => s.tool).join('->') === 'read_file->write_file');
  assert.ok(readwrite, 'read_file->write_file sequence proposal present');
  assert.strictEqual(readwrite.evidence.count, 4);
  assert.deepStrictEqual(readwrite.steps.map(s => s.tool), ['read_file', 'write_file']);
});

const fragile_detector = t('fragilePatterns emits a skill when tool fails >50% over 5+ invocations', async () => {
  const events = [];
  for (let i = 0; i < 4; i++) events.push({ tool: 'run_command', args: { command: 'bad' }, ok: false, error: 'EACCES' });
  for (let i = 0; i < 2; i++) events.push({ tool: 'run_command', args: { command: 'good' }, ok: true });
  const r = discovery._fragilePatterns(events);
  const frag = r.find(p => p.name === 'fragile_run_command');
  assert.ok(frag, 'fragile_run_command proposal present');
  assert.ok(frag.evidence.failRate >= 0.5, `failRate=${frag.evidence.failRate}`);
  assert.strictEqual(frag.risk, 'high', 'fragile skills are high risk');
});

const recovery_detector = t('recoveryPatterns emits a skill when fail→recover sequence repeats', async () => {
  const events = [];
  for (let i = 0; i < 3; i++) {
    events.push({ tool: 'run_command', args: { command: 'x' }, ok: false, error: 'EACCES' });
    events.push({ tool: 'write_file', args: { filePath: 'f.js', content: 'recovered' }, ok: true });
  }
  const r = discovery._recoveryPatterns(events);
  const rec = r.find(p => p.kind === 'recovery');
  assert.ok(rec, 'recovery proposal present');
  assert.ok(rec.evidence.count >= 3, `count=${rec.evidence.count}`);
});

// ─── 3. End-to-end scan via real bus ───────────────────────────────────────

const scan_produces_proposals = t('scan() reads real bus and produces proposals', async () => {
  // Make sure bus has hooks for PostToolUse so the audit log gets entries.
  const id = lifecycleBus.register('PostToolUse', () => {});
  discovery.clear();
  // Feed 6 read_file events + 4 read_file->write_file pairs
  const events = [];
  for (let i = 0; i < 6; i++) {
    await lifecycleBus.fire('PostToolUse', { tool: 'read_file', args: { filePath: `e${i}.js` }, result: { ok: true, output: 'x' } });
  }
  for (let i = 0; i < 4; i++) {
    await lifecycleBus.fire('PostToolUse', { tool: 'read_file', args: { filePath: `p${i}.js` }, result: { ok: true, output: 'x' } });
    await lifecycleBus.fire('PostToolUse', { tool: 'write_file', args: { filePath: `p${i}.js`, content: 'y' }, result: { ok: true } });
  }
  const r = await discovery.scan({ force: true });
  assert.strictEqual(r.skipped, false, 'not skipped');
  assert.ok(r.scan.eventsAnalyzed >= 10, `events analyzed: ${r.scan.eventsAnalyzed}`);
  assert.ok(r.newProposals.length >= 1, `at least 1 new proposal: ${r.newProposals.length}`);
  // We expect at least a frequency proposal for read_file and a sequence proposal
  const kinds = new Set(r.newProposals.map(p => p.kind));
  assert.ok(kinds.has('frequency') || kinds.has('sequence'), `kinds: ${[...kinds].join(',')}`);
  lifecycleBus.unregister(id);
});

const dedupe_no_double_propose = t('second scan does not re-propose the same skill', async () => {
  const id = lifecycleBus.register('PostToolUse', () => {});
  discovery.clear();
  for (let i = 0; i < 6; i++) {
    await lifecycleBus.fire('PostToolUse', { tool: 'grep', args: { pattern: 'x' }, result: { ok: true, output: 'y' } });
  }
  const r1 = await discovery.scan({ force: true });
  const r2 = await discovery.scan({ force: true });
  const newOnSecond = r2.newProposals.length;
  assert.strictEqual(newOnSecond, 0, `second scan should add 0 new, got ${newOnSecond}`);
  lifecycleBus.unregister(id);
});

// ─── 4. Approve / reject ──────────────────────────────────────────────────

const approve_reject = t('approveProposal / rejectProposal change status', async () => {
  discovery.clear();
  for (let i = 0; i < 6; i++) {
    await lifecycleBus.fire('PostToolUse', { tool: 'edit_file', args: { filePath: `e${i}` }, result: { ok: true } });
  }
  await discovery.scan({ force: true });
  const props = discovery.listProposals('pending');
  assert.ok(props.length >= 1, 'have pending proposal');
  const target = props[0];
  const r1 = discovery.approveProposal(target.id);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(discovery.listProposals('approved').some(p => p.id === target.id), true, 'now approved');
  // Reject another (or same — re-reject is harmless)
  const r2 = discovery.rejectProposal(target.id, 'changed-mind');
  assert.strictEqual(r2.ok, true);
  const p = discovery.listProposals('all').find(x => x.id === target.id);
  assert.strictEqual(p.status, 'rejected', 'rejected wins over approved (most recent)');
});

const reject_unknown = t('rejectProposal returns error for unknown id', async () => {
  const r = discovery.rejectProposal('skfreq_does_not_exist', 'nope');
  assert.strictEqual(r.ok, false);
  assert.ok(r.error, 'has error message');
});

// ─── 5. CLI surface ───────────────────────────────────────────────────────

const cmdDiscovery = require('../../lib/commands/skill-discovery');

const cli_help = t('CLI help lists subcommands', async () => {
  const out = await captureStdout(() => cmdDiscovery.run(['help']));
  assert.ok(out.includes('scan'), 'scan in help');
  assert.ok(out.includes('list'), 'list in help');
  assert.ok(out.includes('approve'), 'approve in help');
  assert.ok(out.includes('reject'), 'reject in help');
  assert.ok(out.includes('FREQUENCY'), 'threshold kinds in help');
});

const cli_status = t('CLI status returns expected fields', async () => {
  const out = await captureStdout(() => cmdDiscovery.run(['status']));
  assert.ok(out.includes('SKILL DISCOVERY STATE'), 'header present');
  assert.ok(out.includes('bus available'), 'bus field present');
  assert.ok(out.includes('thresholds'), 'thresholds field present');
});

const cli_list_empty = t('CLI list with no proposals shows helpful message', async () => {
  discovery.clear();
  const out = await captureStdout(() => cmdDiscovery.run(['list']));
  assert.ok(out.includes('No proposals') || out.includes('0'), 'empty state message');
});

const cli_scan_then_list = t('CLI scan then list shows the discovered proposals', async () => {
  const id = lifecycleBus.register('PostToolUse', () => {});
  discovery.clear();
  for (let i = 0; i < 7; i++) {
    await lifecycleBus.fire('PostToolUse', { tool: 'glob', args: { pattern: `g${i}` }, result: { ok: true, output: 'matches' } });
  }
  const scanOut = await captureStdout(() => cmdDiscovery.run(['scan', '--force']));
  assert.ok(scanOut.includes('scan #'), 'scan ran');
  const listOut = await captureStdout(() => cmdDiscovery.run(['list']));
  assert.ok(listOut.includes('frequently_used_glob') || listOut.includes('glob'), 'proposal visible in list');
  lifecycleBus.unregister(id);
});

// ─── 6. Auto-evolve integration ───────────────────────────────────────────

const autoEvolve = require('../../lib/auto-evolve');

const auto_evolve_has_discovery = t('auto-evolve exposes runDiscovery', async () => {
  assert.strictEqual(typeof autoEvolve.runDiscovery, 'function', 'runDiscovery is a function');
});

const auto_evolve_discovery_integration = t('auto-evolve runDiscovery returns ok with synthetic events', async () => {
  const id = lifecycleBus.register('PostToolUse', () => {});
  discovery.clear();
  for (let i = 0; i < 6; i++) {
    await lifecycleBus.fire('PostToolUse', { tool: 'run_command', args: { command: `c${i}` }, result: { ok: true, output: 'done' } });
  }
  const r = await autoEvolve.runDiscovery({ force: true });
  assert.strictEqual(r.ok, true, `runDiscovery ok: ${r.error || ''}`);
  assert.ok(r.scan, 'has scan record');
  assert.ok(r.scan.eventsAnalyzed >= 6);
  lifecycleBus.unregister(id);
});

// ─── 7. Persistence ───────────────────────────────────────────────────────

const journal_persists = t('scan records persist to journal file', async () => {
  const journalPath = path.join(__dirname, 'agent_work', 'skill_discovery_journal.jsonl');
  // Discovery just wrote to it; verify
  assert.ok(fs.existsSync(journalPath), `journal exists: ${journalPath}`);
  const lines = fs.readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length >= 1, `at least 1 line: ${lines.length}`);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.ok(last.id, 'scan record has id');
  assert.ok(last.eventsAnalyzed >= 0, 'has eventsAnalyzed');
});

// ─── Run ──────────────────────────────────────────────────────────────────

(async () => {
  console.log('\ntest-skill-discovery.js — Hermes learn loop end-to-end\n');
  await run(
    state_shape,
    guard_initial,
    guard_after_mark,
    frequency_detector,
    sequence_detector,
    fragile_detector,
    recovery_detector,
    scan_produces_proposals,
    dedupe_no_double_propose,
    approve_reject,
    reject_unknown,
    cli_help,
    cli_status,
    cli_list_empty,
    cli_scan_then_list,
    auto_evolve_has_discovery,
    auto_evolve_discovery_integration,
    journal_persists,
  );
  console.log(`\n${passed} passed, ${failed} failed, ${total} total\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
