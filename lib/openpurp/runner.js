// OpenPurp Runner — Phase B minimal implementation.
// Law (docs/OPENPURP_EXECUTION_MODE_SPEC.md): wraps the real installed
// `openclaude` CLI headlessly. OpenPurp is a UI mode name only; this module
// never renames the executable. Requested ≠ served receipt truth is mandatory.
'use strict';
const { spawn, execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Windows: `openclaude` is an npm shim (openclaude.cmd). Node's spawn/execFile
// won't resolve .cmd without shell — resolve the real entrypoint once.
let RESOLVED_EXE = null;
let RESOLVED_ENV_PATH = null;
function exe(forceCheck) {
  // Fail-closed law: an EXPLICITLY configured path that does not exist is an
  // error, never a silent fallback to PATH lookup. Checked on every call when
  // the env override changes (cache is only valid for identical config).
  const envPath = process.env.OPENPURP_OPENCLAUDE_PATH;
  if (envPath && envPath !== 'undefined' && envPath.trim() !== '') {
    if (!fs.existsSync(envPath)) throw new Error('OPENPURP_OPENCLAUDE_PATH set but missing: ' + envPath);
    if (RESOLVED_ENV_PATH !== envPath) RESOLVED_EXE = null; // override changed
    RESOLVED_ENV_PATH = envPath;
    RESOLVED_EXE = envPath;
    return RESOLVED_EXE;
  }
  // An override used by one run must never leak into later default-path runs.
  if (RESOLVED_ENV_PATH !== null) {
    RESOLVED_EXE = null;
    RESOLVED_ENV_PATH = null;
  }
  if (!forceCheck && RESOLVED_EXE) return RESOLVED_EXE;
  const candidates = [
    'C:/Users/Operator/AppData/Roaming/npm/openclaude.cmd',
  ];
  for (const c of candidates) { if (fs.existsSync(c)) { RESOLVED_EXE = c; return RESOLVED_EXE; } }
  return 'openclaude';
}

const FAILURE = {
  NOT_INSTALLED: 'RUNNER_NOT_INSTALLED',
  START_FAILED: 'RUNNER_START_FAILED',
  EXITED: 'RUNNER_EXITED',
  TIMEOUT: 'RUNNER_TIMEOUT',
  OOM: 'RUNNER_OOM',
  KILLED: 'RUNNER_KILLED',
  ROUTE_UNSUPPORTED: 'ROUTE_UNSUPPORTED',
  WORKSPACE_INVALID: 'WORKSPACE_INVALID',
};

const OOM_PATTERN = /Ineffective mark-compacts near heap limit|JavaScript heap out of memory/i;

// §F resource supervision tiers (MB of RSS). Enforced by a per-run sampler;
// KILL tier triggers cancelHard (taskkill /T /F) and classifies RUNNER_OOM_RSS.
const MEMORY_WARNING_MB = Number(process.env.OPENPURP_MEM_WARNING_MB || 2048);
const MEMORY_CRITICAL_MB = Number(process.env.OPENPURP_MEM_CRITICAL_MB || 4096);
const MEMORY_KILL_MB = Number(process.env.OPENPURP_MEM_KILL_MB || 6144);
const RSS_SAMPLE_MS = 2000;

function readRssMb(pid) {
  try {
    // tasklist CSV: "name","pid","...","mem usage" — last column like "123,456 K"
    const out = require('child_process').execSync(
      `tasklist /FI "PID eq ${Number(pid)}" /FO CSV /NH`, { stdio: ['ignore','pipe','ignore'], timeout: 5000 }).toString();
    // tasklist reports KiB ("123,456 K") — convert to MB before tier compare.
    const m = out.match(/"([\d.,\s]+)\s*K"/i);
    if (!m) return null; // not listed → process gone
    return Math.round(parseFloat(m[1].replace(/[,\s]/g, '')) / 1024);
  } catch { return null; }
}

function discover(cb) {
  execFile('where', ['openclaude'], (err, stdout) => {
    if (err) return cb({ available: false, reason: FAILURE.NOT_INSTALLED });
    const exePath = String(stdout).trim().split(/\r?\n/)[0];
    const resolved = exe();
    execFile(resolved, ['--version'], { timeout: 20000, shell: /\.cmd$/.test(resolved) }, (verr, vout) => {
      const version = verr ? null : String(vout).trim().split(/\r?\n/)[0];
      cb({ available: !!version, path: exePath, version });
    });
  });
}

// jobEnvelope: { runId?, goal, workspace, model?, provider?, maxTurns?, maxBudgetUsd?,
//                sessionPolicy?: 'isolated'|'resumable', allowedTools?, disallowedTools?,
//                outputFormat?: 'json'|'stream-json' }
function start(jobEnvelope) {
  const ws = String(jobEnvelope.workspace || '');
  if (!ws || !fs.existsSync(ws)) {
    return { ok: false, failure: { code: FAILURE.WORKSPACE_INVALID, message: 'workspace missing: ' + ws } };
  }
  // Fail-closed exe resolution BEFORE any spawn (matrix #3): an explicitly
  // configured-but-missing CLI path is a synchronous RUNNER_NOT_INSTALLED.
  try { exe(); } catch (e) {
    return { ok: false, failure: { code: FAILURE.NOT_INSTALLED, message: e.message } };
  }
  const runId = jobEnvelope.runId || crypto.randomUUID();
  const traceDir = path.join(process.cwd(), 'var', 'openpurp', runId);
  fs.mkdirSync(traceDir, { recursive: true });

  // Session law: explicit --session-id per run; isolated policy suppresses persistence.
  const sessionId = crypto.randomUUID();
  const args = [
    '-p',
    '--output-format', jobEnvelope.outputFormat === 'stream-json' ? 'stream-json' : 'json',
    '--verbose',
    '--session-id', sessionId,
  ];
  if (jobEnvelope.sessionPolicy !== 'resumable') args.push('--no-session-persistence');
  // §16 steering channel: stream input keeps stdin live for mid-run messages.
  // Proven: sequential stdin NDJSON user messages = sequential turns.
  const steerable = jobEnvelope.inputFormat === 'stream-json';
  if (steerable) args.push('--input-format', 'stream-json');
  if (jobEnvelope.provider) args.push('--provider', String(jobEnvelope.provider));
  if (jobEnvelope.model) args.push('--model', String(jobEnvelope.model));
  if (jobEnvelope.maxTurns) args.push('--max-turns', String(jobEnvelope.maxTurns));
  if (jobEnvelope.maxBudgetUsd) args.push('--max-budget-usd', String(jobEnvelope.maxBudgetUsd));
  if (Array.isArray(jobEnvelope.allowedTools)) args.push('--allowedTools', jobEnvelope.allowedTools.join(','));
  if (jobEnvelope.disallowedTools) args.push('--disallowedTools', jobEnvelope.disallowedTools);
  // §20/contract p9: --json-schema is BROKEN in CLI v0.18.0 (StructuredOutput
  // delivery interrupted every call). NEVER pass it; structured FINAL uses the
  // json output envelope + prompt-level format instruction instead.
  if (jobEnvelope.jsonSchema) {
    return { ok: false, failure: { code: FAILURE.ROUTE_UNSUPPORTED,
      message: '--json-schema unsupported on detected CLI version (contract p9); use json envelope' } };
  }
  // §15 TVG: exactly ONE permission-mode flag. Proven: default denies writes
  // headlessly; acceptEdits allows cwd writes. Explicit grant only.
  const PERM_MODES = new Set(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk']);
  const perm = PERM_MODES.has(jobEnvelope.permissionMode) ? jobEnvelope.permissionMode : 'acceptEdits';
  args.push('--permission-mode', perm);
  // SECURITY LAW (spec §34): goal travels via STDIN, never as a shell-concatenated
  // argv element — with shell:true cmd.exe mangles quoting (proven: long goals
  // truncated to their first word).
  const goalText = String(jobEnvelope.goal || '');

  const resolvedExe = exe();
  const child = spawn(resolvedExe, args, {
    cwd: ws,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: /\.cmd$/.test(resolvedExe), // npm shim on Windows needs shell
  });
  // Steerable mode (--input-format stream-json) requires EVERY stdin byte to
  // be an NDJSON user message — proven: raw text there → SyntaxError, exit.
  // So the goal is wrapped as NDJSON; non-steerable keeps plain-text stdin.
  child.stdin.write(steerable
    ? JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: goalText }] } }) + '\n'
    : goalText);
  // Steerable runs hold stdin OPEN (proven: sequential messages = sequential
  // turns). Non-steerable runs close it so -p reads EOF and exits when done.
  if (!steerable) child.stdin.end();

  let timeoutTimer = null; // optional per-run watchdog; seal() must not crash when unset
  const state = {
    runId, sessionId, pid: child.pid,
    status: 'STARTING',
    requested: { runner: 'openclaude', provider: jobEnvelope.provider || null, model: jobEnvelope.model || null },
    served: { provider: 'UNKNOWN', model: 'UNKNOWN' },
    startedAt: Date.now(),
    stdoutBytes: 0, stderrTail: '',
    events: [],            // bounded in-memory ring
    result: null, failure: null, exitCode: null,
    _trace: fs.createWriteStream(path.join(traceDir, 'stdout.jsonl')),
    _errTrace: fs.createWriteStream(path.join(traceDir, 'stderr.log')),
    _child: child,
    waiters: [],
    _streams: new Set(),
  };

  const emit = (ev) => {
    state.events.push(ev);
    if (state.events.length > 500) state.events.splice(0, state.events.length - 500); // bounded buffer §18
    for (const cb of state._streams) { try { cb(ev); } catch {} }
    // NOTE: waiters are resolved ONLY by seal() — emitting events must never
    // wake run.wait(), or RUN_STARTED would end the wait 50ms after start.
  };

  // Event extraction shared by both output shapes:
  // - direct node spawn → newline-delimited JSONL events
  // - .cmd shim w/ shell:true → single JSON ARRAY envelope emitted at close
  const handleEvent = (j) => {
    if (!j || typeof j !== 'object') return;
    // .cmd shim may emit the whole run as one JSON array envelope
    if (Array.isArray(j)) { j.forEach(handleEvent); return; }
    if (j.type === 'assistant') {
      for (const c of (j.message && j.message.content) || []) {
        if (c.type === 'tool_use') emit({ kind: 'TOOL_CALL', tool: c.name, input: c.input });
        else if (c.type === 'text' && c.text) emit({ kind: 'TEXT', text: c.text.slice(0, 2000) });
      }
    } else if (j.type === 'user') {
      for (const c of (j.message && j.message.content) || []) {
        if (c && c.type === 'tool_result') emit({ kind: 'TOOL_RESULT', toolUseId: c.tool_use_id, is_error: !!c.is_error });
      }
    } else if (j.type === 'result') {
      state.result = j;
      // ROUTING TRUTH: served model comes from modelUsage keys — never from requested flags.
      const muKeys = j.modelUsage ? Object.keys(j.modelUsage) : [];
      state.served.model = muKeys[0] || 'UNKNOWN';
      // §20: with --json-schema the validated object lands in structured_output
      // (proven 2026-08-26); result text is conversational filler in that mode.
      state.structuredOutput = j.structured_output ?? null;
      emit({ kind: 'FINAL', subtype: j.subtype, is_error: j.is_error, servedModel: state.served.model });
    }
  };

  let jsonBuf = '';
  let errBuf = '';
  child.stdout.on('data', (d) => {
    state.stdoutBytes += d.length;
    state._trace.write(d);
    jsonBuf += d.toString('utf8');
    let nl;
    while ((nl = jsonBuf.indexOf('\n')) >= 0) {
      const line = jsonBuf.slice(0, nl); jsonBuf = jsonBuf.slice(nl + 1);
      if (!line.trim()) continue;
      try { handleEvent(JSON.parse(line)); } catch { /* non-JSON line stays in raw trace only */ }
    }
  });

  // PROVEN (probe 6): in the .cmd shim path, stream-json events can arrive on
  // STDERR. Parse stderr for NDJSON events too — raw bytes still go to trace
  // and the OOM/ROUTE tail classification below.
  child.stderr.on('data', (d) => {
    state._errTrace.write(d);
    const s = d.toString('utf8');
    state.stderrTail = (state.stderrTail + s).slice(-4000);
    errBuf += s;
    let nl2;
    while ((nl2 = errBuf.indexOf('\n')) >= 0) {
      const line = errBuf.slice(0, nl2); errBuf = errBuf.slice(nl2 + 1);
      if (!line.trim()) continue;
      try { handleEvent(JSON.parse(line)); } catch { /* plain diagnostics stay raw */ }
    }
  });

  child.on('error', (e) => {
    state.status = 'FAILED';
    state.failure = { code: FAILURE.START_FAILED, message: e.message };
    seal(state);
  });

  child.on('close', (code) => {
    state.exitCode = code;
    // .cmd shim path: flush any buffered non-newline-terminated JSON (array
    // envelope or single object) that the JSONL loop above couldn't split.
    const tail = jsonBuf.trim();
    if (tail) {
      try {
        const parsed = JSON.parse(tail);
        if (Array.isArray(parsed)) parsed.forEach(handleEvent);
        else handleEvent(parsed);
      } catch { /* stays raw in trace */ }
    }
    jsonBuf = '';
    if (state.status === 'CANCELLED') { seal(state); return; }
    if (OOM_PATTERN.test(state.stderrTail)) {
      state.status = 'FAILED';
      state.failure = { code: FAILURE.OOM, message: 'JavaScript heap out of memory (stderr pattern match)', exitCode: code };
    } else if (state.timedOut) {
      state.status = 'FAILED';
      state.failure = { code: FAILURE.TIMEOUT, exitCode: code };
    } else if (state.result && !state.result.is_error) {
      // A definitive CLI result event (subtype success, is_error false) is the
      // source of truth — Windows .cmd shims can propagate nonzero exit codes
      // even when node exits cleanly, so never demote a proven-good run.
      state.status = 'COMPLETE';
    } else if (code === 0 && state.result) {
      state.status = 'FAILED';
      state.failure = { code: FAILURE.ROUTE_UNSUPPORTED, message: state.stderrTail.split('\n')[0] };
    } else {
      state.status = 'FAILED';
      state.failure = { code: FAILURE.EXITED, exitCode: code, stderrHead: state.stderrTail.split('\n')[0] };
    }
    seal(state);
  });

  function seal(s) {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    s._trace.end(); s._errTrace.end();
    if (s._superviseTimer) clearInterval(s._superviseTimer);
    for (const w of s.waiters.splice(0)) w();
  }

  state.cancel = (graceMs = 8000) => new Promise((resolve) => {
    if (state.status === 'COMPLETE' || state.status === 'FAILED') return resolve(false);
    state.status = 'CANCELLED';
    try { child.kill(); } catch {}
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, graceMs);
    child.on('close', () => { clearTimeout(t); resolve(true); }); // owned-tree cleanup: Windows kills the direct child; deeper tree handled by taskkill /T in cancelHard
  });
  state.cancelHard = () => new Promise((resolve) => {
    // With shell:true the direct PID is the cmd wrapper — taskkill /T still
    // reaches the node tree as its child.
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      .on('close', () => resolve(true)).on('error', () => resolve(false));
  });
  state.wait = () => new Promise((r) => {
    if (['COMPLETE', 'FAILED', 'CANCELLED'].includes(state.status)) r();
    else state.waiters.push(r);
  });

  // §16 steering: write a user message into a RUNNING stream-input process.
  // Proven (contract probe 6): sequential stdin messages = sequential turns.
  // Only valid when the run was started with inputFormat 'stream-json'.
  state.steer = (text) => {
    if (state.status !== 'RUNNING') return { ok: false, reason: 'NOT_RUNNING' };
    if (!jobEnvelope.inputFormat || jobEnvelope.inputFormat !== 'stream-json') {
      return { ok: false, reason: 'STEER_UNSUPPORTED_INPUT_FORMAT' }; // §16: never pretend
    }
    const msg = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: String(text || '') }] } }) + '\n';
    emit({ kind: 'STEER_SENT', bytes: Buffer.byteLength(msg), at: Date.now() });
    try { child.stdin.write(msg); } catch (e) { return { ok: false, reason: e.message }; }
    return { ok: true };
  };
  // §16 truth rule: STEER availability is decided by how the run STARTED.
  state.steerSupported = !!(jobEnvelope.inputFormat === 'stream-json');

  // Live subscription API: stream(cb) → unsubscribe. Callback receives every
  // event as it is emitted ({kind,...}), same objects stored in the bounded
  // ring — no replay of history, live-only.
  state.stream = (cb) => {
    if (typeof cb !== 'function') return () => {};
    state._streams.add(cb);
    return () => state._streams.delete(cb);
  };

  // Optional per-run watchdog (§35 item 7): expiry = hard kill of the owned
  // tree; the close handler classifies state.timedOut as RUNNER_TIMEOUT.
  if (jobEnvelope.timeoutMs) {
    timeoutTimer = setTimeout(() => {
      if (['COMPLETE', 'FAILED', 'CANCELLED'].includes(state.status)) return;
      state.timedOut = true;
      emit({ kind: 'RUN_TIMEOUT', timeoutMs: Number(jobEnvelope.timeoutMs) });
      state.cancelHard();
    }, Number(jobEnvelope.timeoutMs));
  }

  setTimeout(() => { state.status = 'RUNNING'; emit({ kind: 'RUN_STARTED', runId, pid: child.pid }); }, 50);

  // --- RSS supervision tiers (§F): sample child RSS every 2s; enforce thresholds.
  state.memory = { rssMb: null, peakRssMb: 0, tier: 'NORMAL', samples: 0 };
  const supervise = async () => {
    if (['COMPLETE', 'FAILED', 'CANCELLED'].includes(state.status)) return;
    const rss = readRssMb(child.pid);
    if (rss == null) return; // process gone; close handler classifies
    state.memory.rssMb = rss;
    state.memory.peakRssMb = Math.max(state.memory.peakRssMb, rss);
    state.memory.samples++;
    let tier = 'NORMAL';
    if (rss >= MEMORY_KILL_MB) tier = 'KILL';
    else if (rss >= MEMORY_CRITICAL_MB) tier = 'CRITICAL';
    else if (rss >= MEMORY_WARNING_MB) tier = 'WARNING';
    if (tier !== state.memory.tier) {
      state.memory.tier = tier;
      emit({ kind: 'MEMORY_TIER', tier, rssMb: rss });
      if (tier === 'KILL') {
        emit({ kind: 'MEMORY_KILL', rssMb: rss });
        await state.cancelHard();
        state.status = 'FAILED';
        state.failure = { code: 'RUNNER_OOM_RSS', message: `RSS ${rss}MB exceeded KILL threshold ${MEMORY_KILL_MB}MB`, exitCode: null };
        seal(state);
      }
    }
  };
  state._superviseTimer = setInterval(supervise, RSS_SAMPLE_MS);
  supervise();

  return { ok: true, run: state };
}

function receipt(run) {
  return {
    executionMode: 'openpurp',
    // Matrix items 22–24: mobile surfaces render THIS record remotely — the
    // host is always the machine that ran the CLI, never the viewing device.
    host: os.hostname(),
    requestedRunner: 'openclaude',
    servedRunner: 'openclaude',
    runnerPid: run.pid,
    runId: run.runId,
    sessionId: run.sessionId,
    requestedProvider: run.requested.provider,
    requestedModel: run.requested.model,
    servedProvider: run.served.model && run.served.model.includes('/') ? run.served.model.split('/')[0] : 'UNKNOWN',
    servedModel: run.served.model || 'UNKNOWN',
    status: run.status,
    failureCode: run.failure ? run.failure.code : null,
    durationMs: run.startedAt ? Date.now() - run.startedAt : null,
    stdoutBytes: run.stdoutBytes,
    resultSubtype: run.result ? run.result.subtype : null,
    structuredOutput: run.structuredOutput !== undefined ? run.structuredOutput : null,
    totalCostUsd: run.result ? run.result.total_cost_usd : null,
    numTurns: run.result ? run.result.num_turns : null,
  };
}

module.exports = { discover, start, receipt, FAILURE, OOM_PATTERN, MEMORY_WARNING_MB, MEMORY_CRITICAL_MB, MEMORY_KILL_MB };
