'use strict';
/**
 * lib/child-registry.js — single source of truth for all spawned child
 * processes. Replaces the scattered `spawn()`, `exec()`, and
 * `spawnSync()` calls that were leaking detached cmd.exe windows
 * and orphaned node workers on Eddie's machine.
 *
 * Rules:
 *  - Every spawn goes through this module. No raw `spawn`/`exec` in
 *    other code unless the caller is a short-lived CLI one-shot.
 *  - All children are tracked. On `SIGINT`/`SIGTERM`/`beforeExit`/
 *    `uncaughtException`/`unhandledRejection`, every tracked child gets
 *    `kill('SIGTERM')` with a 2-second grace period, then `kill('SIGKILL')`.
 *    Then a crash file is written with PID, type, timestamp, message, stack.
 *  - No child is `detached: true`. The whole point of detached
 *    processes is to outlive the parent, and that's the leak.
 *  - Every spawn has a default hard timeout (60s for shells, 5min
 *    for training). The timeout kills the child if it overruns.
 *  - All spawns go through `windowsHide: true` so no new
 *    console windows pop up. We never use `cmd /c start`.
 *
 * If you need a child that survives the parent (e.g. a long-lived
 * daemon), write it to pm2 instead. Don't detach from this registry.
 */

const { spawn, exec } = require('child_process');
const path = require('path');

const DEFAULT_SHELL_TIMEOUT_MS  = 60_000;   // 60s for normal shell
const DEFAULT_TRAIN_TIMEOUT_MS  = 300_000;  // 5min for training jobs
const KILL_GRACE_MS             = 2_000;    // 2s between SIGTERM and SIGKILL

const children = new Set();
let cleanupInstalled = false;
let killInProgress = false;

/**
 * Wrap a `spawn()` result so it's tracked, time-bounded, and
 * auto-cleaned. Returns the ChildProcess with extra properties.
 */
function trackedSpawn(command, args = [], opts = {}) {
  const tag       = opts.tag || `${command} ${args.slice(0, 2).join(' ')}`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const safeOpts  = {
    ...opts,
    detached: false,            // NEVER detached
    windowsHide: opts.windowsHide !== false,  // default true
    shell: opts.shell ?? false, // NEVER shell: true (DEP0190 security)
  };
  delete safeOpts.tag;
  delete safeOpts.timeoutMs;

  const child = spawn(command, args, safeOpts);
  return trackChild(child, { tag, command, args, timeoutMs });
}

/**
 * Adopt a child created by a library that owns its own spawn call (for
 * example MCP's StdioClientTransport). This keeps one real process under the
 * same teardown/timeout ledger instead of starting a duplicate just to track
 * it. The library remains responsible for its normal graceful close.
 */
function trackChild(child, opts = {}) {
  if (!child || typeof child.on !== 'function') throw new TypeError('trackChild requires a ChildProcess');
  const tag = opts.tag || 'external child';
  const command = opts.command || null;
  const args = Array.isArray(opts.args) ? opts.args : [];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const entry = {
    pid: child.pid,
    tag,
    command,
    args,
    startedAt: Date.now(),
    child,
    timeoutHandle: null,
    killed: false,
  };
  children.add(entry);

  // Hard timeout
  if (timeoutMs > 0) {
    entry.timeoutHandle = setTimeout(() => {
      if (entry.killed) return;
      entry.killed = true;
      try { process.stderr.write(`[child-registry] timeout ${tag} (${timeoutMs}ms), killing pid=${child.pid}\n`); } catch {}
      killChild(entry, 'SIGTERM');
    }, timeoutMs);
  }

  // Auto-cleanup on exit
  const onExit = () => untrack(entry);
  child.on('exit', () => {
    if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
    onExit();
  });
  child.on('error', (e) => {
    try { process.stderr.write(`[child-registry] error in ${tag}: ${e.message}\n`); } catch {}
    if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
    onExit();
  });

  return child;
}

function untrack(entry) {
  children.delete(entry);
  if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
}

function killChild(entry, signal) {
  if (!entry.child || entry.child.killed || entry.child.exitCode !== null) return;
  try { entry.child.kill(signal); } catch { /* already dead */ }
}

function killAll(signal = 'SIGTERM') {
  if (killInProgress) return;
  killInProgress = true;
  for (const entry of children) {
    entry.killed = true;
    if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
    killChild(entry, signal);
  }
  // Wait KILL_GRACE_MS, then SIGKILL anything still alive
  setTimeout(() => {
    for (const entry of children) killChild(entry, 'SIGKILL');
    children.clear();
  }, KILL_GRACE_MS);
}

// Crash dumps — written before exit so the evidence survives even if
// the process manager restarts the service immediately.
const fsCR = require('fs');
const pathCR = require('path');
const CRASH_DIR = pathCR.join(__dirname, '..', 'var', 'crashes');
function ensureCrashDir() {
  try { if (!fsCR.existsSync(CRASH_DIR)) fsCR.mkdirSync(CRASH_DIR, { recursive: true }); } catch {}
}
function writeCrash(type, err) {
  ensureCrashDir();
  const entry = {
    type,                                        // 'uncaughtException' | 'unhandledRejection'
    pid: process.pid,                            // process id — critical for post-mortem
    timestamp: new Date().toISOString(),
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack ? err.stack : null,
  };
  const crashFile = pathCR.join(CRASH_DIR, `crash-${Date.now()}.json`);
  try {
    fsCR.writeFileSync(crashFile, JSON.stringify(entry, null, 2));
    process.stderr.write(`[crash-registry] wrote ${crashFile}\n`);
  } catch {}
}

function installCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on('SIGINT',  () => { killAll('SIGTERM'); process.exit(130); });
  process.on('SIGTERM', () => { killAll('SIGTERM'); process.exit(143); });
  process.on('beforeExit',     () => killAll('SIGTERM'));
  process.on('uncaughtException', (e) => {
    writeCrash('uncaughtException', e);
    try { process.stderr.write(`[child-registry] uncaught: ${e?.stack || e}\n`); } catch {}
    killAll('SIGTERM');
    process.exit(1);
  });
  // unhandledRejection is a separate event — it also needs crash evidence.
  // This was completely missing before; Promise rejections with no handler
  // were vanishing without any persisted trace.
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    writeCrash('unhandledRejection', err);
    try { process.stderr.write(`[child-registry] unhandledRejection: ${err?.stack || err}\n`); } catch {}
    killAll('SIGTERM');
    process.exit(1);
  });
}

/**
 * Run a command and wait for stdout/stderr. Resolves with the result.
 * This is the SAFE replacement for `exec()` — no shell, bounded, tracked.
 */
function execSafe(command, args, opts = {}) {
  return new Promise((resolve) => {
    const child = trackedSpawn(command, args, { ...opts, tag: opts.tag || `${command} ${args.join(' ')}` });
    let stdout = '', stderr = '';
    child.stdout?.on('data', d => stdout += d.toString());
    child.stderr?.on('data', d => stderr += d.toString());
    child.on('error', e => resolve({ ok: false, code: -1, stdout, stderr: stderr + e.message }));
    child.on('close', code => resolve({ ok: code === 0, code, stdout, stderr }));
  });
}

/**
 * Diagnostic: list tracked children (for debugging).
 */
function list() {
  return [...children].map(e => ({
    pid: e.pid, tag: e.tag, startedAt: e.startedAt,
    ageMs: Date.now() - e.startedAt, killed: e.killed,
  }));
}

module.exports = {
  trackedSpawn,
  trackChild,
  execSafe,
  killAll,
  installCleanup,
  list,
  // Constants exported for tests
  DEFAULT_SHELL_TIMEOUT_MS,
  DEFAULT_TRAIN_TIMEOUT_MS,
};
