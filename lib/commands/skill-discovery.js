'use strict';
/**
 * lib/commands/skill-discovery.js — CLI for the Hermes learn loop
 *
 * Subcommands:
 *   help                     : usage
 *   status                   : discovery state + threshold config
 *   scan [--force]           : one discovery scan over the hooks bus audit log
 *   list [--status <s>]      : list proposals (default: all)
 *   approve <id>             : mark a proposal as approved
 *   reject <id> [reason]     : mark a proposal as rejected
 *   log [N]                  : last N scan records
 */
const discovery = require('../skill-discovery');

function help() {
  return [
    'purpclaw skill-discovery — Hermes learn loop (skill discovery from observed patterns)',
    '',
    'Usage:',
    '  purpclaw skill-discovery help',
    '  purpclaw skill-discovery status',
    '  purpclaw skill-discovery scan [--force]',
    '  purpclaw skill-discovery list [--status pending|approved|rejected]',
    '  purpclaw skill-discovery approve <id>',
    '  purpclaw skill-discovery reject <id> [reason]',
    '  purpclaw skill-discovery log [N]',
    '',
    'Sources watched:',
    '  - Hooks bus audit log (PostToolUse events from Forge Loop)',
    '  - Auto-evolve ledger (passes, proposals)',
    '  - Skill-forge forged skills (lifecycle state)',
    '',
    'Pattern detectors (configurable via lib/skill-discovery.js THRESHOLDS):',
    '  FREQUENCY: tool called N+ times → frequently-used skill',
    '  SEQUENCE:  2-3 tool sequence repeated N+ times → macro skill',
    '  FRAGILE:   tool with >50% failure rate over 5+ → warning skill',
    '  RECOVERY:  fail-tool + recover-tool sequence repeated → resilience skill',
  ].join('\n');
}

function status(json) {
  const s = discovery.getState();
  const out = json ? JSON.stringify(s, null, 2) : [
    `SKILL DISCOVERY STATE`,
    `  bus available:        ${s.busAvailable}`,
    `  hook topics:          ${s.hookTopics}`,
    `  proposals:            ${s.proposalCount} (${s.pendingCount} pending, ${s.approvedCount} approved, ${s.rejectedCount} rejected)`,
    `  scans:                ${s.scanCount} (last: ${s.lastScanAt || 'never'})`,
    `  thresholds:           freq>=${s.thresholds.FREQUENCY_MIN} seq>=${s.thresholds.SEQUENCE_MIN} frag>=${s.thresholds.FRAGILE_MIN} rec>=${s.thresholds.RECOVERY_MIN}`,
    `  active guard ms:      ${s.activeGuardMs}`,
  ].join('\n');
  console.log(out);
}

async function scan(args) {
  const force = args.includes('--force');
  const r = await discovery.scan({ force });
  if (r.skipped) {
    console.log(`scan skipped: ${r.reason}`);
    return;
  }
  const s = r.scan;
  console.log(`scan #${s.id}  events=${s.eventsAnalyzed}  proposals=${s.proposalsFound} new=${s.proposalsNew}`);
  console.log(`  frequency=${s.summary.frequency}  sequence=${s.summary.sequence}  fragile=${s.summary.fragile}  recovery=${s.summary.recovery}`);
  if (r.newProposals.length) {
    console.log('  new proposals:');
    for (const p of r.newProposals) {
      console.log(`    [${p.kind}] ${p.id}  ${p.name}  risk=${p.risk}`);
      console.log(`      reason: ${p.reason}`);
    }
  }
}

function list(args) {
  let filter = 'all';
  const i = args.indexOf('--status');
  if (i !== -1 && args[i + 1]) filter = args[i + 1];
  const props = discovery.listProposals(filter);
  if (!props.length) {
    console.log(`No proposals (filter=${filter}). Run 'purpclaw skill-discovery scan' to discover.`);
    return;
  }
  console.log(`SKILL DISCOVERY PROPOSALS  (${props.length}, filter=${filter})`);
  for (const p of props) {
    console.log(`  [${p.status.toUpperCase()}] ${p.kind}  ${p.id}`);
    console.log(`    name:   ${p.name}`);
    console.log(`    risk:   ${p.risk}`);
    console.log(`    steps:  ${p.steps.map(s => s.tool).join(' → ')}`);
    console.log(`    reason: ${p.reason.slice(0, 140)}${p.reason.length > 140 ? '...' : ''}`);
  }
}

function approve(args) {
  const id = args[0];
  if (!id) { console.log('usage: purpclaw skill-discovery approve <id>'); return; }
  console.log(JSON.stringify(discovery.approveProposal(id), null, 2));
}

function reject(args) {
  const id = args[0];
  if (!id) { console.log('usage: purpclaw skill-discovery reject <id> [reason]'); return; }
  const reason = args.slice(1).join(' ') || 'no reason given';
  console.log(JSON.stringify(discovery.rejectProposal(id, reason), null, 2));
}

function log(args) {
  const n = parseInt(args[0] || '5', 10);
  const scans = discovery.listScans(n);
  if (!scans.length) { console.log('No scans yet. Run "purpclaw skill-discovery scan" first.'); return; }
  for (const s of scans) {
    console.log(`${s.ts}  scan=${s.id}  events=${s.eventsAnalyzed}  proposals=${s.proposalsFound} new=${s.proposalsNew}`);
    console.log(`  freq=${s.summary.frequency} seq=${s.summary.sequence} frag=${s.summary.fragile} rec=${s.summary.recovery}`);
  }
}

async function run(args, ctx = {}) {
  const sub = (args[0] || 'status').toLowerCase();
  try {
    if (sub === 'help' || sub === '--help' || sub === '-h') return console.log(help());
    if (sub === 'status') return status(args.includes('--json'));
    if (sub === 'scan') return await scan(args.slice(1));
    if (sub === 'list' || sub === 'ls') return list(args.slice(1));
    if (sub === 'approve') return approve(args.slice(1));
    if (sub === 'reject') return reject(args.slice(1));
    if (sub === 'log') return log(args.slice(1));
    console.log(`unknown subcommand: ${sub}\n\n${help()}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    return 1;
  }
}

module.exports = { run, help };
