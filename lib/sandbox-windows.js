'use strict';

/**
 * lib/sandbox-windows.js — Windows-native code execution sandbox
 * =============================================================
 *
 * Isolation mechanism: Node.js child_process with locked cwd, stripped env,
 * and hard timeout. NOT a security boundary (Windows ACLs, Hyper-V, or
 * Docker are the only real boundaries on this OS) — but effective against
 * accidental file-system damage and runaway loops.
 *
 * Supported runtimes:
 *   node  — node -e "<code>"
 *   python — python -c "<code>"
 *   shell  — powershell -NoProfile -NonInteractive -Command "<code>"
 *
 * Security measures applied:
 *  - cwd locked to a freshly-created temp sandbox directory (no project access)
 *  - env vars stripped to a minimal safe allow-list (no keys, no paths to E:)
 *  - shell: false on Node/Python (no shell interpretation = no pipe/injection)
 *  - shell: true ONLY for the outer powershell wrapper (inner command is -Command)
 *  - NODE_OPTIONS / PYTHONSTARTUP / PYTHONY2K / PYTHONHASHSEED stripped
 *  - Hard timeout (default 30s) prevents runaway loops
 *  - Temp sandbox dir deleted after each run
 *
 * What this does NOT protect against (known gaps):
 *  - A malicious Python/Node script that intentionally escapes via os.system,
 *    subprocess with shell:true, or winreg/process injection.
 *  - A script that reads sensitive data from environment variables that WERE
 *    copied (only the safe-list is copied).
 *  - A script that makes network calls (not blocked here — add a Windows
 *    Firewall rule or use Hyper-V/Windows Sandbox for that).
 */

const { spawn } = require('child_process');
const path      = require('path');
const os        = require('os');
const fs        = require('fs');

const IS_WIN    = os.platform() === 'win32';
const SANDBOX_TIMEOUT_MS = 30_000;   // 30 seconds per execution
const SHELL_TIMEOUT_MS  = 20_000;    // 20 seconds for shell

// ── Environment allow-list ────────────────────────────────────────────────────
// Only these env vars (and standard auto-set ones like PATH, PATHEXT on Windows)
// are passed to sandboxed processes. Everything else is discarded.
// This prevents leaked API keys, secrets, or project paths from reaching the
// sandboxed code.
const ALLOW_LIST = new Set([
  // Windows-specific essentials
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'PATHEXT',
  'COMSPEC',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  // Unix-compatibility (present in some Git-Bash environments)
  'HOME',
  'USER',
  'SHELL',
  'TERM',
  // Locale
  'LANG',
  'LC_ALL',
  'LANGUAGE',
]);

// ── Env block-list ──────────────────────────────────────────────────────────
// These are always stripped regardless of platform.
const BLOCK_LIST = new Set([
  'NODE_OPTIONS',           // Could re-enable --experimental-vm-modules or inject code
  'PYTHONSTARTUP',          // Python init file — could inject arbitrary code
  'PYTHONY2KENCODING',
  'PYTHONHASHSEED',         // Predictable hash seed = hash-flooding attack vector
  'PYTHONHOME',             // Could redirect stdlib to a trojan stdlib
  'VIRTUAL_ENV',            // Could leak the project virtualenv
  // AWS / cloud credentials
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SECURITY_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_AUTH_TOKEN',
  'HF_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'API_KEY',
  'SECRET_KEY',
  'SECRET_TOKEN',
  'ACCESS_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
  'PURPCLAW_API_KEY',
  'PURPCLAW_SECRET',
]);

function buildSandboxEnv() {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (BLOCK_LIST.has(key)) continue;
    if (ALLOW_LIST.has(key) || key.startsWith('PURPCLAW_')) continue;
    // Copy anything else that looks like a safe system var
    if (/^(PATH|OS|COMSPEC|PATHEXT|TEMP|TMP|HOME|SYSTEMROOT|TERM|SHELL|USER|LANG|LC_|LANGUAGE|NUMBER_OF_|PROCESSOR_)/.test(key)) {
      env[key] = process.env[key];
    }
  }
  // PATH: limit to system32 + a few known-safe locations only
  // This prevents the sandboxed process from running project scripts
  const safePathParts = [];
  if (process.env.SystemRoot) {
    safePathParts.push(path.join(process.env.SystemRoot, 'System32'));
    safePathParts.push(process.env.SystemRoot);
  }
  if (process.env.TEMP)     safePathParts.push(process.env.TEMP);
  if (process.env.TMP)      safePathParts.push(process.env.TMP);
  // Restore System32 to PATH even if it was stripped (needed for powershell.exe)
  if (process.env.SystemRoot && !safePathParts.some(p => p.includes('System32'))) {
    safePathParts.unshift(path.join(process.env.SystemRoot, 'System32'));
  }
  if (process.env.PATHEXT)  env.PATHEXT = process.env.PATHEXT;
  if (safePathParts.length) env.PATH = safePathParts.join(path.delimiter);
  return env;
}

// ── Sandbox directory ───────────────────────────────────────────────────────
function createSandboxDir() {
  const base = os.tmpdir();
  // Random subdirectory so concurrent sandboxes don't collide
  const name = 'purpclaw-sandbox-' + Math.random().toString(36).slice(2, 10);
  const dir  = path.join(base, name);
  fs.mkdirSync(dir, { mode: 0o700 });  // owner-only rwx
  return dir;
}

function destroySandboxDir(dir) {
  try {
    // Recursive delete — use rimraf approach
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup. If this fails the temp dir is orphaned until
    // the machine is rebooted or the user runs disk cleanup.
  }
}

// ── Runtime detection ───────────────────────────────────────────────────────
function findNode() {
  // process.execPath gives the currently-running Node.exe as a Windows path.
  // This is the most reliable approach on Windows (works even when PATH is stripped).
  return process.execPath;
}

function findPython() {
  // Try the currently-running Node's path first (Python often lives alongside Node)
  const nodeDir = path.dirname(process.execPath);
  const pyCandidates = ['python.exe', 'python3.exe', 'python3.11.exe', 'python3.10.exe', 'py.exe'];
  for (const py of pyCandidates) {
    try {
      const pyPath = path.join(nodeDir, py);
      require('fs').accessSync(pyPath);
      return pyPath;
    } catch { /* try next */ }
  }

  // Try well-known Windows Python install locations
  const pyDirs = [
    'C:\\Python311', 'C:\\Python310', 'C:\\Python39',
    'C:\\Program Files\\Python311', 'C:\\Program Files\\Python310',
    'C:\\Users\\Operator\\AppData\\Local\\Programs\\Python\\Python311',
    'C:\\Users\\Operator\\AppData\\Local\\Programs\\Python\\Python310',
    'C:\\Users\\Operator\\AppData\\Local\\Programs\\Python\\Python39',
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python310'),
  ];
  for (const dir of pyDirs) {
    for (const py of pyCandidates) {
      const pyPath = path.join(dir, py);
      try { require('fs').accessSync(pyPath); return pyPath; } catch { /* try next */ }
    }
  }

  // Last resort: 'python' / 'py' via PATH (may be stripped to safe list)
  const candidates = ['python', 'python3', 'py'];
  for (const cand of candidates) {
    try {
      const out = require('child_process').execFileSync(cand, ['--version'], {
        encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
      });
      if (out.includes('Python')) return cand;
    } catch { /* try next */ }
  }
  return 'python';  // last resort
}

function findShell() {
  // Find powershell.exe using SystemRoot (always in safe env)
  const sysroot = process.env.SystemRoot || 'C:\\Windows';
  const psPath = path.join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    require('fs').accessSync(psPath);
    return psPath;
  } catch { /* fall through */ }
  // Fallback to raw name (relies on PATH being restored)
  return 'powershell.exe';
}

// ── Execution helpers ───────────────────────────────────────────────────────
function spawnSandbox(code, runtime, opts = {}) {
  const timeoutMs = opts.timeoutMs || SANDBOX_TIMEOUT_MS;
  const sandboxDir = createSandboxDir();
  const safeEnv    = buildSandboxEnv();

  let command, args, shell;

  if (runtime === 'node') {
    // --no-experimental-vm-modules: disables some advanced Node features
    // that could theoretically be used for escapes
    command = findNode();
    args    = ['--no-experimental-vm-modules', '-e', code];
    shell   = false;
  } else if (runtime === 'python') {
    command = findPython();
    // -u: unbuffered output (good for streaming results)
    // -c: run the following command string
    args    = ['-u', '-c', code];
    shell   = false;
  } else if (runtime === 'shell') {
    command = findShell();
    args    = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command', code,
    ];
    shell   = true;  // shell:true needed for powershell.exe wrapper
  } else {
    destroySandboxDir(sandboxDir);
    throw new Error(`Unknown runtime: ${runtime}. Supported: node, python, shell`);
  }

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let killed = false;

    const child = spawn(command, args, {
      cwd    : sandboxDir,
      env    : safeEnv,
      shell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],  // no stdin
    });

    const timer = setTimeout(() => {
      killed = true;
      try { child.kill('SIGTERM'); } catch { /* already dead */ }
      // Force kill after 3s grace
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
      }, 3000);
    }, timeoutMs);

    child.stdout?.on('data', d => stdout += d.toString());
    child.stderr?.on('data', d => stderr += d.toString());

    child.on('error', (e) => {
      clearTimeout(timer);
      destroySandboxDir(sandboxDir);
      resolve({ ok: false, stdout, stderr: stderr + e.message, exitCode: -1, sandboxDir, killed });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      destroySandboxDir(sandboxDir);
      resolve({
        ok      : code === 0 && !killed,
        stdout,
        stderr,
        exitCode: killed ? -1 : (code ?? -1),
        sandboxDir,
        killed,
      });
    });
  });
}

// ── Public API ─────────────────────────────────────────────────────────────
/**
 * Check if the Windows sandbox backend is available (always true on Windows,
 * since it only needs Node.js built-ins).
 * @returns {{ available: boolean, method: string, note?: string }}
 */
async function windowsSandboxAvailable() {
  return {
    available: true,
    method   : 'child_process isolation (cwd-locked, env-stripped, timeout)',
    note     : 'Not a security boundary — effective against accidental damage. For ' +
               'stronger isolation use Windows Sandbox (requires Hyper-V) or Docker.',
  };
}

/**
 * Execute code in the sandbox. Supports node, python, and shell runtimes.
 *
 * @param {string} code       — the code to execute
 * @param {object} opts
 * @param {'node'|'python'|'shell'} [opts.runtime='node']
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, exitCode: number, killed: boolean, sandboxDir: string}>}
 */
async function runInSandbox(code, opts = {}) {
  const runtime = opts.runtime || 'node';
  return spawnSandbox(code, runtime, opts);
}

/**
 * Execute node code in sandbox.
 * @param {string} code
 * @param {object} opts
 */
async function runNode(code, opts = {}) {
  return runInSandbox(code, { ...opts, runtime: 'node' });
}

/**
 * Execute python code in sandbox.
 * @param {string} code
 * @param {object} opts
 */
async function runPython(code, opts = {}) {
  return runInSandbox(code, { ...opts, runtime: 'python' });
}

/**
 * Execute shell (powershell) code in sandbox.
 * @param {string} code
 * @param {object} opts
 */
async function runShell(code, opts = {}) {
  return runInSandbox(code, { ...opts, runtime: 'shell' });
}

/**
 * Escape-check: verify that a given code string cannot escape the sandbox
 * by attempting path traversal or env-expansion attacks. Returns a list of
 * issues found (empty = passed).
 *
 * @param {string} code
 * @param {'node'|'python'|'shell'} runtime
 * @returns {{ ok: boolean, issues: string[] }}
 */
function auditCode(code, runtime) {
  const issues = [];

  // Block path traversal in code strings
  if (/(\.\.\/|\.\.\\|%HOME%|%APPDATA%|%USERPROFILE%|%TEMP%|%\w+%)/i.test(code)) {
    issues.push('Path-escape pattern detected (../ or env var expansion)');
  }

  // Block obvious command-injection attempts
  if (/;\s*(del|rmdir|rm|cat|type|more|curl|wget|icacls|cacls|net|reg)/i.test(code)) {
    issues.push('Potential command injection detected');
  }

  // Block subprocess with shell:true equivalent in Node
  if (runtime === 'node' && /require\s*\(\s*['"]child_process['"]\s*\)/.test(code)) {
    issues.push('child_process require() blocked in sandboxed Node code');
  }

  // Block os.system / subprocess in Python
  if (runtime === 'python' && /(os\.system|subprocess|open\(|exec|eval|compile|__import__)/.test(code)) {
    issues.push('Potentially-escaping Python builtin blocked');
  }

  return { ok: issues.length === 0, issues };
}

module.exports = {
  windowsSandboxAvailable,
  runInSandbox,
  runNode,
  runPython,
  runShell,
  auditCode,
  buildSandboxEnv,      // exported for unit testing
  createSandboxDir,     // exported for unit testing
  destroySandboxDir,   // exported for unit testing
  ALLOW_LIST,
  BLOCK_LIST,
};
