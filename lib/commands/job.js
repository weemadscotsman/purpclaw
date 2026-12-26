'use strict';
/**
 * lib/commands/job.js — `purp job` verb.
 *
 * Mobile CLI parity adapter (Eddie 2026-08-28). Surfaces the canonical
 * child-jobs coordinator (lib/child-jobs.js) — the SAME module the API
 * uses for async child supervision. The CLI does not mint jobs; it
 * observes + cancels via canonical APIs only.
 *
 *   purp job list                  — active jobs (from .purpclaw/child-jobs.jsonl)
 *   purp job watch <jobId>         — tail until completion/cancel
 *   purp job cancel <jobId>        — mark cancelled (canonical state file)
 *   purp job show <jobId>          — current state of one job
 *
 * Canonical source of truth: lib/child-jobs.js (FILE = var/child-jobs.jsonl).
 */

const path = require('path');

function safeRequire(modPath) {
  try { return { mod: require(modPath) }; }
  catch (e) { return { error: e && e.message ? e.message : String(e) }; }
}

const JOBS = safeRequire('../child-jobs');

function fail(msg, code = 1) {
  console.error('purp job: ' + msg);
  process.exitCode = code;
  return { ok: false, error: msg };
}

function help() {
  console.log('');
  console.log('  purp job — child-jobs supervisor surface');
  console.log('');
  console.log('  USAGE');
  console.log('    purp job list              recent jobs (newest first)');
  console.log('    purp job show <jobId>      current state of one job');
  console.log('    purp job watch <jobId>     tail until terminal status');
  console.log('    purp job cancel <jobId>    mark cancelled (canonical file)');
  console.log('');
}

function renderJob(job, ctx) {
  const C = (ctx && ctx.C) || {};
  const col = (ctx && ctx.col) || ((c, s) => s);
  const status = (job.status || 'unknown');
  const sym = status === 'complete' ? '✓' : status === 'error' ? '✗' : status === 'cancelled' ? '⊘' : '◐';
  console.log(`  ${col(C.cyan, job.job_id)} ${col(C.gray, pad(status, 10))} ${col(C.gray, pad(job.purpose || '', 22))} ${col(C.gray, job.started_at || '')}`);
  if (job.error) console.log(`    ${col(C.red, 'error: ' + job.error)}`);
}

function pad(s, w) { s = String(s); if (s.length >= w) return s; return s + ' '.repeat(w - s.length); }

async function run(args = [], ctx = {}) {
  if (JOBS.error) return fail('child-jobs unavailable: ' + JOBS.error);
  const j = JOBS.mod;

  const jsonMode = args.includes('--json');
  const sub = (args.find(a => !a.startsWith('--')) || 'list').toLowerCase();
  const rest = args.filter(a => !a.startsWith('--'));

  if (sub === 'help' || sub === '--help') { help(); return; }

  if (sub === 'list') {
    const items = j.latest ? j.latest() : [];
    if (jsonMode) { console.log(JSON.stringify(items, null, 2)); return items; }
    console.log('');
    console.log(`  CHILD JOBS  (${items.length} latest)`);
    console.log('');
    for (const it of items.slice(0, 50)) renderJob(it, ctx);
    console.log('');
    return items;
  }

  if (sub === 'show') {
    const id = rest[1];
    if (!id) return fail('usage: purp job show <jobId>');
    const job = j.get ? j.get(id) : null;
    if (!job) { console.log('  (not found: ' + id + ')'); return null; }
    if (jsonMode) { console.log(JSON.stringify(job, null, 2)); return job; }
    renderJob(job, ctx);
    return job;
  }

  if (sub === 'watch') {
    const id = rest[1];
    if (!id) return fail('usage: purp job watch <jobId>');
    const tick = async () => {
      const job = j.get ? j.get(id) : null;
      if (!job) { console.log('  (no longer in active log: ' + id + ')'); return false; }
      process.stdout.write('\r  ' + (job.status || '...') + '  ' + (job.last_event || job.started_at || '').padEnd(40));
      const terminal = ['complete', 'error', 'cancelled'].includes(job.status);
      return terminal;
    };
    while (true) {
      const done = await tick();
      if (done) { console.log(''); return j.get(id); }
      await new Promise(r => setTimeout(r, 1500));
    }
  }

  if (sub === 'cancel') {
    const id = rest[1];
    if (!id) return fail('usage: purp job cancel <jobId>');
    if (typeof j.cancel === 'function') {
      const out = j.cancel(id, { source: 'cli.job' });
      if (jsonMode) { console.log(JSON.stringify(out, null, 2)); return out; }
      console.log('  cancel requested: ' + id);
      return out;
    }
    return fail('child-jobs module does not expose cancel(); please file a parity gap');
  }

  return fail('unknown subcommand: ' + sub + ' (try `purp job help`)');
}

module.exports = { run };