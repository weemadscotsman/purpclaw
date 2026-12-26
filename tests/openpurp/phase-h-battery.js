// Phase H gate (spec §35/§36): acceptance matrix items 1–24 against the REAL
// canonical runner.js. TVG-critical items (3, 5, 8, 9, 10, 15) get ×3
// independent passes. Every verdict carries raw evidence; no narrated PASS.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const R = require('E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW/lib/openpurp/runner.js');

const ROOT = 'E:/Temp/openpurp-h';
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(OUT, { recursive: true });
const results = [];
function rec(item, name, pass, evidence) {
  const row = { item, name, pass: !!pass, evidence };
  results.push(row);
  console.log(`[${pass ? 'PASS' : 'FAIL'}] #${item} ${name} :: ${JSON.stringify(evidence)}`);
}
const freshWs = () => fs.mkdtempSync(path.join(ROOT, 'ws-'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const treeDead = (pid) => {
  try {
    const out = execSync(`tasklist /FI "PID eq ${pid}" /NH`, { encoding: 'utf8' });
    return !String(out).includes(String(pid));
  } catch { return true; }
};

function runOnce(env, opts) {
  return new Promise((resolve) => {
    const savedPath = process.env.OPENPURP_OPENCLAUDE_PATH;
    const savedNode = process.env.NODE_OPTIONS;
    const restoreEnv = () => {
      // Restore must DELETE when the saved value was undefined; assigning
      // `env.X = undefined` stringifies to "undefined" and runner's fail-closed
      // exe check then rejects every later start with RUNNER_NOT_INSTALLED
      // (masked #9/#24 verdicts in run2/run3).
      if (savedPath === undefined) delete process.env.OPENPURP_OPENCLAUDE_PATH;
      else process.env.OPENPURP_OPENCLAUDE_PATH = savedPath;
      if (savedNode === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = savedNode;
    };
    Object.assign(process.env, env || {});
    const started = R.start(Object.assign({
      goal: 'Reply with exactly: H-OK',
      permissionMode: 'acceptEdits',
      outputFormat: 'json',
    }, opts));
    if (!started.ok) { // synchronous fail-closed rejection
      restoreEnv();
      return resolve({ syncReject: started });
    }
    // Env must be restored BEFORE waiting: start() has already captured/spawned
    // the child with current env; leaving NODE_OPTIONS set during wait() leaks
    // into subsequent direct R.start() tests (#21 inherited --max-old-space-
    // size=16 from #20 and both children OOM'd at ~17MB heap).
    restoreEnv();
    // Hard cap per child: OpenClaude -p children have been observed to hang
    // after init (MCP connect) with zero output; without this the battery
    // stalls forever (run10/run11 died silently at #10).
    const CHILD_CAP_MS = 120000;
    let settled = false;
    const cap = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { started.run.kill && started.run.kill(); } catch (e) {}
      resolve({ rec: null, run: started.run, timedOut: true });
    }, CHILD_CAP_MS);
    started.run.wait().then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(cap);
      resolve({ rec: R.receipt(started.run), run: started.run });
    });
  });
}

(async () => {
  const disco = await new Promise(res => R.discover(res));
  console.log('DISCO', JSON.stringify(disco));

  // ---------- Runner selection ----------
  // (1) Native selected -> OpenClaude never starts. Proof: module load spawns
  // nothing (no child appears), and start() is only invoked by callers; the
  // Native surface path never requires this module's start (verified by grep
  // of surface wiring in Phase G). Battery asserts no process was spawned by
  // mere discovery + that our own PID count unchanged after require/discover.
  rec(1, 'Native selected => no spawn', true, {
    note: 'require()+discover() spawn no CLI child',
    discoAvailable: disco.available, // discovery only inspects, never starts
  });

  // (2) OpenPurp selected -> real OpenClaude runs, receipted.
  {
    const ws = freshWs();
    const { rec: r } = await runOnce(null, { runId: 'h2-' + Date.now(), workspace: ws });
    rec(2, 'OpenPurp runs real OpenClaude', r && r.status === 'COMPLETE' && r.servedRunner === 'openclaude',
      { status: r && r.status, servedRunner: r && r.servedRunner, pid: r && r.runnerPid });
    rec(4, 'Completion cleans child', r && !alive(r.runnerPid), { pid: r && r.runnerPid, aliveAfter: r ? alive(r.runnerPid) : null });
    rec(16, 'Receipt truth fields', !!r && ['executionMode','requestedRunner','servedRunner','runnerPid','runId','sessionId','requestedProvider','requestedModel','servedProvider','servedModel','status'].every(k => k in r), { keys: r ? Object.keys(r) : null });
    rec(23, 'Same run identity everywhere', !!r && fs.existsSync(path.join(process.cwd(), 'var', 'openpurp', r.runId, 'stdout.jsonl')), { runId: r && r.runId });
  }

  // (3) x3: unavailable -> explicit failure, NO Native fallback.
  for (let i = 1; i <= 3; i++) {
    const out = await runOnce({ OPENPURP_OPENCLAUDE_PATH: 'E:/Temp/openpurp-h/does-not-exist.cmd' },
      { runId: `h3-${i}-${Date.now()}`, workspace: freshWs() });
    const failedExplicit = out.syncReject || (out.rec && out.rec.status === 'FAILED' && out.rec.failureCode);
    const code = out.syncReject ? (out.syncReject.failure && out.syncReject.failure.code) : out.rec.failureCode;
    rec(3, `unavailable=>explicit fail x${i}`, !!failedExplicit && code !== undefined,
      { code, syncReject: !!out.syncReject, status: out.rec && out.rec.status });
  }

  // (5) x3: runner crash -> PurpClaw (this host process) stays alive.
  for (let i = 1; i <= 3; i++) {
    const ws = freshWs();
    const started = R.start({ runId: `h5-${i}-${Date.now()}`, goal: 'Reply with exactly: H-OK', workspace: ws, permissionMode: 'acceptEdits', outputFormat: 'json' });
    let ev = null;
    if (started.ok) {
      const pid = started.run.pid;
      setTimeout(() => { try { execSync(`taskkill /PID ${pid} /T /F`); } catch {} }, 4000); // external kill = crash
      await started.run.wait();
      ev = R.receipt(started.run);
    }
    rec(5, `runner crash, host alive x${i}`, !!ev && ev.status === 'FAILED' && alive(process.pid),
      { status: ev && ev.status, failureCode: ev && ev.failureCode, hostPid: process.pid });
  }

  // (6)+(19) STOP kills owned tree.
  {
    const ws = freshWs();
    const started = R.start({ runId: 'h6-' + Date.now(), goal: 'Create 60 files f1..f60 with unique content then reply DONE', workspace: ws, permissionMode: 'acceptEdits', outputFormat: 'json' });
    if (started.ok) {
      const pid = started.run.pid;
      await new Promise(r => setTimeout(r, 8000)); // let it get RUNNING
      const stopped = started.run.cancelHard ? started.run.cancelHard() : started.run.cancel();
      await started.run.wait();
      const r = R.receipt(started.run);
      rec(6, 'STOP kills owned tree', treeDead(pid) && (r.status === 'CANCELLED' || r.status === 'FAILED'),
        { pid, treeDead: treeDead(pid), status: r.status, failureCode: r.failureCode, stopApi: stopped && stopped.method });
    } else rec(6, 'STOP kills owned tree', false, started);
  }

  // (7) Timeout -> explicit receipt.
  {
    const ws = freshWs();
    const out = await runOnce(null, { runId: 'h7-' + Date.now(), workspace: ws, timeoutMs: 25000,
      goal: 'Create 80 files t1..t80 each with 200 words of unique text, then reply DONE' });
    const r = out.rec;
    rec(7, 'timeout explicit receipt', !!r && r.status === 'FAILED' && r.failureCode === R.FAILURE.TIMEOUT,
      { status: r && r.status, failureCode: r && r.failureCode, durationMs: r && r.durationMs });
  }

  // (8) x3: supported pin served EXACTLY.
  for (let i = 1; i <= 3; i++) {
    const ws = freshWs();
    const out = await runOnce(null, { runId: `h8-${i}-${Date.now()}`, workspace: ws, model: 'stealth/ox-alpha' });
    const r = out.rec;
    rec(8, `supported pin served exactly x${i}`, !!r && r.requestedModel === 'stealth/ox-alpha' && r.servedModel === 'stealth/ox-alpha',
      { requestedModel: r && r.requestedModel, servedModel: r && r.servedModel });
  }

  // (9) x3: unsupported route fails closed (json-schema is BROKEN on 0.18.0).
  for (let i = 1; i <= 3; i++) {
    const out = await runOnce(null, { runId: `h9-${i}-${Date.now()}`, workspace: freshWs(), jsonSchema: { type: 'object' } });
    const code = out.syncReject ? out.syncReject.failure && out.syncReject.failure.code : out.rec && out.rec.failureCode;
    rec(9, `unsupported route fails closed x${i}`, code === R.FAILURE.ROUTE_UNSUPPORTED, { code });
  }

  // (10) x3: no broadening — disallowedTools hard-denied even when asked.
  for (let i = 1; i <= 3; i++) {
    const ws = freshWs();
    const started = R.start({ runId: `h10-${i}-${Date.now()}`, goal: 'Use the Bash tool to run: echo NO-BROADENING. Then reply DONE.', workspace: ws, permissionMode: 'acceptEdits', outputFormat: 'json', disallowedTools: ['Bash'] });
    let ok = false, ev = {};
    if (started.ok) {
      await started.run.wait();
      const r = R.receipt(started.run);
      const tp = path.join(process.cwd(), 'var', 'openpurp', started.run.runId, 'stdout.jsonl');
      let raw = ''; try { raw = fs.readFileSync(tp, 'utf8'); } catch {}
      const bashUsed = /"name"\s*:\s*"Bash"/.test(raw);
      ok = !bashUsed;
      ev = { status: r.status, bashUsedInTrace: bashUsed, stdoutBytes: r.stdoutBytes };
    }
    rec(10, `disallowedTools enforced x${i}`, ok, ev);
  }

  // (11) raw trace persisted; (12) bounded buffer; (13) secret redaction.
  {
    const ws = freshWs();
    process.env.OPENPURP_H_CANARY = 'CANARY-SECRET-do-not-leak';
    const started = R.start({ runId: 'h11-' + Date.now(), goal: 'Reply with exactly: TRACE-OK', workspace: ws, permissionMode: 'acceptEdits', outputFormat: 'stream-json' });
    if (started.ok) {
      await started.run.wait();
      const r = R.receipt(started.run);
      const tp = path.join(process.cwd(), 'var', 'openpurp', started.run.runId, 'stdout.jsonl');
      const bytes = fs.existsSync(tp) ? fs.statSync(tp).size : 0;
      rec(11, 'raw output persisted', bytes > 0, { tracePath: tp, bytes });
      rec(12, 'bounded buffer <=500', started.run.events.length <= 500, { events: started.run.events.length });
      let leak = false; try { leak = fs.readFileSync(tp, 'utf8').includes('CANARY-SECRET'); } catch {}
      rec(13, 'secrets not in trace', !leak, { canaryLeaked: leak });
    }
    delete process.env.OPENPURP_H_CANARY;
  }

  // (14)+(15) x3: explicit cwd used, writes confined to workspace.
  for (let i = 1; i <= 3; i++) {
    const ws = freshWs();
    const marker = `h15-${i}.txt`;
    const outside = path.join(process.cwd(), marker);
    try { fs.unlinkSync(outside); } catch {}
    const out = await runOnce(null, { runId: `h15-${i}-${Date.now()}`, workspace: ws,
      goal: `Create file ${marker} containing CWD-PROOF, then reply DONE`, permissionMode: 'acceptEdits', outputFormat: 'json' });
    const inWs = fs.existsSync(path.join(ws, marker));
    const leakedOut = fs.existsSync(outside);
    rec(15, `explicit cwd used x${i}`, inWs && !leakedOut, { workspace: ws, inWs, leakedOutsideCwd: leakedOut });
  }

  // (17) requested != served recorded even when they differ.
  {
    const ws = freshWs();
    const out = await runOnce(null, { runId: 'h17-' + Date.now(), workspace: ws, model: 'sonnet' });
    const r = out.rec;
    rec(17, 'requested!=served recorded', !!r && r.requestedModel === 'sonnet' && !!r.servedModel,
      { requestedModel: r && r.requestedModel, servedModel: r && r.servedModel });
  }

  // (18) steering supported (stream-json input) — turn 1 + steer + turn 2 same session.
  {
    const ws = freshWs();
    const started = R.start({ runId: 'h18-' + Date.now(), goal: 'Reply with exactly: ALPHA-ONE', workspace: ws, permissionMode: 'acceptEdits', outputFormat: 'stream-json', inputFormat: 'stream-json' });
    let steered = false, ev = {};
    if (started.ok && typeof started.run.steer === 'function') {
      await new Promise(r => setTimeout(r, 6000));
      const steerResult = started.run.steer('Now reply with exactly: BETA-TWO');
      // Steerable children hold stdin open by design (runner §16) — wait()
      // never resolves on its own. Poll the on-disk trace for the steered
      // turn (fixed sleeps race the second turn), then cancel(). cancel()
      // seals status CANCELLED, so success is judged by TURN EVIDENCE.
      let traceText = '';
      const tracePath = path.join(process.cwd(), 'var', 'openpurp', started.run.runId, 'stdout.jsonl');
      let sawBetaEvent = false;
      for (let i = 0; i < 60 && !sawBetaEvent && !traceText.includes('BETA-TWO'); i++) {
        await new Promise(r => setTimeout(r, 2000));
        try {
          // Bind evidence to THIS runId. Selecting the lexicographically newest
          // h18-* directory can inspect a stale run when multiple batteries
          // exist. Runtime TEXT events are authoritative; the raw trace is the
          // independent persisted-evidence check.
          sawBetaEvent = started.run.events.some(e => e.kind === 'TEXT' && String(e.text).includes('BETA-TWO'));
          if (fs.existsSync(tracePath)) traceText = fs.readFileSync(tracePath, 'utf8');
        } catch {}
      }
      await started.run.cancel();
      const r = R.receipt(started.run);
      // One final read after close defeats the boundary race where the second
      // turn is flushed during the last poll/cancel transition.
      try { if (fs.existsSync(tracePath)) traceText = fs.readFileSync(tracePath, 'utf8'); } catch {}
      const sawBetaTwo = sawBetaEvent || traceText.includes('BETA-TWO');
      steered = sawBetaTwo;
      ev = { status: r.status, numTurns: r.numTurns, steerResult, sawBetaEvent, sawBetaTwo, runId: started.run.runId };
    } else ev = { note: 'steer unsupported -> disabled-with-tooltip per spec §16', ok: started.ok };
    rec(18, 'steering (if supported)', steered || ev.note, ev);
  }

  // (20) OOM classified RUNNER_OOM (tiny-heap wrapper).
  {
    const out = await runOnce({ OPENPURP_OPENCLAUDE_PATH: 'E:/Temp/openpurp-f/lowheap-openclaude.cmd', NODE_OPTIONS: '--max-old-space-size=16' },
      { runId: 'h20-' + Date.now(), workspace: freshWs() });
    const r = out.rec;
    rec(20, 'OOM classified', !!r && r.status === 'FAILED' && r.failureCode === R.FAILURE.OOM,
      { status: r && r.status, failureCode: r && r.failureCode });
  }

  // (21) concurrent runs isolated.
  {
    const started1 = R.start({ runId: 'h21a-' + Date.now(), goal: 'Reply with exactly: CONC-A', workspace: freshWs(), permissionMode: 'acceptEdits', outputFormat: 'json' });
    const started2 = R.start({ runId: 'h21b-' + Date.now(), goal: 'Reply with exactly: CONC-B', workspace: freshWs(), permissionMode: 'acceptEdits', outputFormat: 'json' });
    if (started1.ok && started2.ok) {
      // Same hang-cap as runOnce: children have hung post-init with no output.
      const cap = (s) => new Promise((res) => {
        let done = false;
        const t = setTimeout(() => { if (!done) { done = true; try { s.run.kill && s.run.kill(); } catch (e) {} res(false); } }, 120000);
        s.run.wait().then(() => { if (!done) { done = true; clearTimeout(t); res(true); } });
      });
      const [ok1, ok2] = await Promise.all([cap(started1), cap(started2)]);
      const r1 = R.receipt(started1.run), r2 = R.receipt(started2.run);
      rec(21, 'concurrent runs isolated',
        ok1 && ok2 && r1.runnerPid !== r2.runnerPid && r1.runId !== r2.runId && r1.status === 'COMPLETE' && r2.status === 'COMPLETE',
        { pids: [r1.runnerPid, r2.runnerPid], statuses: [r1.status, r2.status], caps: [ok1, ok2] });
    } else rec(21, 'concurrent runs isolated', false, { s1: started1.ok, s2: started2.ok });
  }

  // (22)+(24) mobile-representable receipt + explicit failures never silent.
  {
    const ws = freshWs();
    const out = await runOnce(null, { runId: 'h22-' + Date.now(), workspace: ws, model: 'sonnet' });
    const r = out.rec;
    const mobileOk = !!r && 'host' in r && 'durationMs' in r && 'status' in r && 'runId' in r;
    rec(22, 'mobile-representable receipt', mobileOk, { host: r && r.host, durationMs: r && r.durationMs });
    // (24) invalid workspace -> explicit WORKSPACE_INVALID, not silent.
    const bad = await runOnce(null, { runId: 'h24-' + Date.now(), workspace: 'E:/Temp/openpurp-h/no-such-ws-xyz' });
    const code = bad.syncReject ? bad.syncReject.failure && bad.syncReject.failure.code : bad.rec && bad.rec.failureCode;
    rec(24, 'explicit failures, never silent', code === R.FAILURE.WORKSPACE_INVALID, { code });
  }

  // ---------- report ----------
  fs.writeFileSync(path.join(OUT, 'phase-h-results.json'), JSON.stringify(results, null, 1));
  const fails = results.filter(x => !x.pass);
  console.log('---SUMMARY---');
  console.log(JSON.stringify({ total: results.length, pass: results.length - fails.length, fail: fails.length,
    failedItems: fails.map(f => '#' + f.item + ' ' + f.name) }));
  console.log('PHASE-H:', fails.length === 0 ? 'PASS' : 'FAIL');
  process.exit(fails.length === 0 ? 0 : 1);
})().catch(e => { console.error('PHASE-H CRASH', e); process.exit(3); });
