'use strict';
/**
 * lib/hooks/execution-envelope.js — S0: Trusted Execution Envelope
 *
 * Wraps every tool invocation with a full structured envelope.
 * Without this, probes are measuring a blind system.
 *
 * Envelope fields:
 *   tool           — tool name
 *   args          — arguments passed
 *   resolvedCwd   — resolved working directory
 *   startedAt     — ISO timestamp when execution started
 *   durationMs    — wall-clock milliseconds
 *   ok            — boolean success
 *   stdout        — captured stdout (string)
 *   stderr        — captured stderr (string)
 *   exitCode      — numeric exit code (0 = success)
 *   timedOut      — boolean
 *   cancelled     — boolean
 *   truncated     — boolean
 *   originalLength — number (if truncated)
 *   error         — error message string (if ok === false)
 *   result        — structured payload (always present)
 *   signal        — 'none' | 'timeout' | 'abort'
 */

const path = require('path');
const { spawn } = require('child_process');

// ── Shell command execution with full envelope ───────────────────────────────

/**
 * Execute a shell command and return a full execution envelope.
 * Used by the envelope probe. ToolRuntime.invoke() uses this internally.
 *
 * @param {string} command
 * @param {object} opts
 *   cwd:        working directory
 *   timeoutMs:   kill after N ms (default 30000)
 *   shell:      'cmd' | 'powershell' | 'node' (default 'cmd')
 *   env:        extra env vars
 * @returns {Promise<object>} full envelope
 */
async function executeShell(command, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const timeoutMs = opts.timeoutMs || 30_000;
  const shell = opts.shell || 'cmd';
  const start = Date.now();

  const resolvedCwd = path.resolve(cwd);

  // Build shell spawn args
  let shExe, shArgs;
  if (shell === 'powershell') {
    shExe = 'powershell.exe';
    shArgs = ['-NoProfile', '-NonInteractive', '-Command', command];
  } else if (shell === 'node') {
    shExe = 'node';
    shArgs = ['-e', command];
  } else {
    shExe = 'cmd.exe';
    shArgs = ['/c', command];
  }

  const env = { ...process.env, ...(opts.env || {}) };
  const innerSignal = opts.signal || null;
  let proc;
  let timedOut = false;
  let cancelled = false;
  let signal = 'none'; // set immediately when abort/timeout fires

  // ── Helper: kill a Windows process tree ───────────────────────────────────
  function killWindowsProcTree(pid) {
    try {
      const k = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
      k.on('error', () => {});
    } catch {}
  }

  // ── Helper: destroy streams and force-kill ────────────────────────────────
  function destroyStreams() {
    try { proc.stdout.destroy(); } catch {}
    try { proc.stderr.destroy(); } catch {}
    try { proc.kill(); } catch {}
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    signal = 'timeout';
    if (proc && !proc.killed) {
      if (process.platform === 'win32') {
        killWindowsProcTree(proc.pid);
        setTimeout(destroyStreams, 1000);
      } else {
        proc.kill('SIGTERM');
        setTimeout(() => { if (proc && !proc.killed) { try { proc.kill('SIGKILL'); } catch {} } }, 5000);
      }
    }
  }, timeoutMs);

  try {
    proc = spawn(shExe, shArgs, {
      cwd: resolvedCwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    clearTimeout(timeoutHandle);
    return makeEnvelope({
      tool: 'shell',
      args: { command, cwd: resolvedCwd },
      startedAt: new Date(start).toISOString(),
      durationMs: Date.now() - start,
      ok: false,
      stdout: '',
      stderr: err.message,
      exitCode: -1,
      timedOut: false,
      cancelled: false,
      truncated: false,
      error: `spawn error: ${err.message}`,
      result: { ok: false, error: err.message },
      signal: 'none',
    });
  }

  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  // ── Abort handler: kill the process on abort ─────────────────────────────
  if (innerSignal) {
    innerSignal.addEventListener('abort', () => {
      if (cancelled) return;
      cancelled = true;
      signal = 'abort';
      if (proc && !proc.killed) {
        if (process.platform === 'win32') {
          killWindowsProcTree(proc.pid);
          setTimeout(destroyStreams, 1000);
        } else {
          try { proc.kill('SIGTERM'); } catch {}
        }
      }
    }, { once: true });
  }

  const exitCode = await new Promise((resolve) => {
    proc.on('close', (code) => {
      clearTimeout(timeoutHandle);
      resolve(code ?? -1);
    });
    proc.on('error', (err) => {
      clearTimeout(timeoutHandle);
      resolve(-1);
    });
  });

  const durationMs = Date.now() - start;

  return makeEnvelope({
    tool: 'shell',
    args: { command, cwd: resolvedCwd, shell },
    startedAt: new Date(start).toISOString(),
    durationMs,
    ok: exitCode === 0 && !timedOut,
    stdout,
    stderr,
    exitCode,
    timedOut,
    cancelled,
    truncated: false,
    error: timedOut ? `timeout after ${timeoutMs}ms` : null,
    result: { ok: exitCode === 0 && !timedOut, exitCode, stdout, stderr },
    signal, // set immediately by timeout/abort handlers
  });
}

// ── Envelope constructor ────────────────────────────────────────────────────

function makeEnvelope(fields) {
  return {
    tool: fields.tool || 'unknown',
    args: fields.args || {},
    resolvedCwd: fields.resolvedCwd || process.cwd(),
    startedAt: fields.startedAt || new Date().toISOString(),
    durationMs: fields.durationMs || 0,
    ok: fields.ok ?? false,
    stdout: fields.stdout || '',
    stderr: fields.stderr || '',
    exitCode: fields.exitCode ?? -1,
    timedOut: fields.timedOut ?? false,
    cancelled: fields.cancelled ?? false,
    truncated: fields.truncated ?? false,
    originalLength: fields.originalLength || null,
    error: fields.error || null,
    result: fields.result || { ok: fields.ok ?? false },
    signal: fields.signal || 'none',
  };
}

// ── Wrapper for ToolRuntime.invoke() ────────────────────────────────────────

/**
 * Wraps tool-runtime invoke() with full envelope capture.
 * Import this and call wrapInvoke(toolRuntime) to get a wrapped invoke
 * that returns envelopes instead of raw results.
 */
function wrapInvoke(toolRuntime) {
  return async function envelopeInvoke(name, args, context = {}) {
    const start = Date.now();
    const resolvedCwd = path.resolve(context.cwd || process.cwd());
    const startedAt = new Date(start).toISOString();

    let cancelled = false;
    let signal = 'none';

    // Inject abort tracking into the signal
    const innerSignal = context.signal;
    const trackAbort = () => {
      if (!cancelled) {
        cancelled = true;
        signal = 'abort';
      }
    };
    if (innerSignal) {
      innerSignal.addEventListener('abort', trackAbort, { once: true });
    }

    const result = await toolRuntime.invoke(name, args, context);

    const durationMs = Date.now() - start;
    const { ok, error, content, stdout, stderr, exitCode, ...rest } = result;

    return makeEnvelope({
      tool: name,
      args,
      resolvedCwd,
      startedAt,
      durationMs,
      ok,
      stdout: typeof stdout === 'string' ? stdout : (typeof content === 'string' ? content : ''),
      stderr: typeof stderr === 'string' ? stderr : '',
      exitCode: typeof exitCode === 'number' ? exitCode : (ok ? 0 : -1),
      timedOut: rest.timedOut || false,
      cancelled,
      truncated: rest.truncated || false,
      originalLength: rest.originalLength || null,
      error: error || null,
      result,
      signal,
    });
  };
}

// ── Truncation helper ───────────────────────────────────────────────────────

const MAX_OUTPUT = 100_000; // 100 KB per stream

function truncateOutput(output) {
  if (!output || output.length <= MAX_OUTPUT) {
    return { value: output || '', truncated: false, originalLength: null };
  }
  return {
    value: output.slice(0, MAX_OUTPUT),
    truncated: true,
    originalLength: output.length,
  };
}

// ── Probe test helper ──────────────────────────────────────────────────────

/**
 * probeExecuteShell(command, opts) — test any shell command returns a full envelope.
 * Fails fast on missing fields.
 */
async function probeExecuteShell(command, opts = {}) {
  const env = await executeShell(command, opts);
  const required = ['tool', 'args', 'resolvedCwd', 'startedAt', 'durationMs',
    'ok', 'stdout', 'stderr', 'exitCode', 'timedOut', 'cancelled', 'truncated', 'signal'];
  const missing = required.filter(f => env[f] === undefined);
  if (missing.length) {
    throw new Error(`S0 envelope missing fields: ${missing.join(', ')}`);
  }
  if (typeof env.durationMs !== 'number') {
    throw new Error(`S0 envelope durationMs not a number: ${typeof env.durationMs}`);
  }
  if (env.durationMs < 0) {
    throw new Error(`S0 envelope durationMs negative: ${env.durationMs}`);
  }
  return env;
}

module.exports = { executeShell, makeEnvelope, wrapInvoke, truncateOutput, probeExecuteShell };
