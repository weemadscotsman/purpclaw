'use strict';

/**
 * lib/subagent-bridge.js
 * ══════════════════════════════════════════════════════════════
 * Sub-agent bridges — PURPCLAW can delegate a task to an external
 * agent CLI (claude-code, codex, dsh, ...) and consume the result.
 *
 * Inspired by DeepSeek Harness's subagent-claude-code / subagent-codex
 * / subagent-dsh-sdk packages, but implemented natively against
 * the existing PURPCLAW primitives:
 *   - extends BaseDriver-like interface
 *   - uses lib/child-registry.js for tracked subprocess spawning
 *   - parses JSON output where the CLI supports it
 *
 * Architecture:
 *   SubagentBridge (this file) — generic orchestrator
 *     ↳ bridge configs (lib/subagent-bridges/*.js) — per-CLI shape
 *     ↳ external CLI (claude, codex, dsh, custom) — actual work
 *
 * Each bridge config declares:
 *   - bin: command to invoke
 *   - argsFor(task, opts): builds argv
 *   - parseOutput(stdout, stderr, exitCode): returns { ok, text, json, error }
 *
 * Real binary tests:
 *   - claude-code: invokes `claude -p <task>` for real
 *   - codex: invokes `codex exec <task>` for real
 *   - dsh: invokes `dsh run <task>` (no-op if not installed)
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

class SubagentBridge {
  /**
   * @param {object} config
   * @param {string} config.name          Stable bridge id (e.g. 'claude-code')
   * @param {string} config.displayName   Human-readable name
   * @param {string} config.bin           CLI binary to invoke
   * @param {function} config.argsFor     (task, opts) => string[]
   * @param {function} config.parseOutput (stdout, stderr, exitCode) => {ok, text, json?, error?}
   * @param {string} [config.binVersionFlag='--version'] for health probe
   * @param {number} [config.defaultTimeoutMs=120000]
   */
  constructor(config) {
    if (!config.name) throw new Error('SubagentBridge: name required');
    if (!config.bin) throw new Error('SubagentBridge: bin required');
    if (typeof config.argsFor !== 'function') throw new Error('SubagentBridge: argsFor required');
    if (typeof config.parseOutput !== 'function') throw new Error('SubagentBridge: parseOutput required');
    this.name = config.name;
    this.displayName = config.displayName || config.name;
    this.bin = config.bin;
    this.binPath = null; // resolved on first call
    this.argsFor = config.argsFor;
    this.parseOutput = config.parseOutput;
    this.binVersionFlag = config.binVersionFlag || '--version';
    this.defaultTimeoutMs = config.defaultTimeoutMs || 120000;
    this.workingDir = config.workingDir || process.cwd();
  }

  /**
   * Locate the binary on PATH. Cached after first successful lookup.
   * Skips directories and prefers actual executables (.cmd / .exe / .bat
   * on Windows; any file with executable bit on Unix). The npm
   * CLI shims live as both a directory (containing the package) and
   * a .cmd shim; we want the .cmd.
   * @returns {string|null} absolute path or null if not found
   */
  locate() {
    if (this.binPath) return this.binPath;
    if (path.isAbsolute(this.bin)) {
      try {
        const st = fs.statSync(this.bin);
        if (st.isFile()) { this.binPath = this.bin; return this.binPath; }
      } catch { /* not found */ }
      return null;
    }
    // Search PATH via `where` (Windows) or `which` (Unix)
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    try {
      const out = execFileSync(cmd, [this.bin], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const candidates = out.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
      // Prefer actual files over directories; prefer .cmd/.exe on Windows
      const ranked = candidates
        .map(p => {
          let isFile = false, isDir = false;
          try { const st = fs.statSync(p); isFile = st.isFile(); isDir = st.isDirectory(); } catch { /* */ }
          const ext = path.extname(p).toLowerCase();
          let score = 0;
          if (isFile) score += 10;
          if (isDir) score -= 100;
          if (process.platform === 'win32' && (ext === '.cmd' || ext === '.exe' || ext === '.bat')) score += 5;
          return { p, score };
        })
        .sort((a, b) => b.score - a.score);
      const best = ranked.find(r => r.score > 0);
      if (best) { this.binPath = best.p; return this.binPath; }
    } catch { /* not on path */ }
    return null;
  }

  /**
   * Probe the binary to confirm it's reachable and capture a version string.
   * @returns {{status, version, latencyMs, problems}}
   */
  health() {
    const start = Date.now();
    const problems = [];
    let version = null;
    const located = this.locate();
    if (!located) {
      problems.push({
        code: 'BINARY_NOT_FOUND',
        message: `Binary not found: ${this.bin}`,
        severity: 'error',
      });
      return {
        name: this.name,
        status: 'BROKEN',
        version: null,
        latencyMs: Date.now() - start,
        problems,
        checkedAt: new Date().toISOString(),
      };
    }
    try {
      const versionArgs = this.binVersionFlag ? [this.binVersionFlag] : [];
      // .cmd / .bat files on Windows can't be spawned directly by Node
      // (EINVAL). Route them through cmd /c. For all other binaries
      // (real .exe, node scripts, Unix executables), direct exec works.
      const ext = path.extname(located).toLowerCase();
      const isWinScript = process.platform === 'win32' && (ext === '.cmd' || ext === '.bat');
      let out;
      if (isWinScript) {
        // cmd /c <path> works for paths without spaces; for paths with
        // spaces, wrap in outer "" — cmd's /c parsing handles this.
        const quotedPath = located.includes(' ') ? `"${located}"` : located;
        const cmdLine = [quotedPath, ...versionArgs].join(' ');
        out = execFileSync('cmd.exe', ['/c', cmdLine], {
          encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        out = execFileSync(located, versionArgs, {
          encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      }
      version = out.trim().split(/\r?\n/)[0] || null;
    } catch (e) {
      problems.push({
        code: 'VERSION_PROBE_FAILED',
        message: `${this.bin} ${this.binVersionFlag} failed: ${e.message}`,
        severity: 'warn',
      });
    }
    return {
      name: this.name,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      version,
      binPath: located,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Invoke the bridge with a task. Returns a structured result.
   * @param {string} task
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs]
   * @param {string} [opts.cwd]
   * @param {string[]} [opts.extraArgs]
   * @returns {Promise<{ok, text, json, error, exitCode, durationMs, bridge, raw}>}
   */
  async call(task, opts = {}) {
    if (!task || typeof task !== 'string') {
      return {
        ok: false, text: null, json: null, error: 'task must be a non-empty string',
        exitCode: null, durationMs: 0, bridge: this.name, raw: null,
      };
    }
    const binPath = this.locate();
    if (!binPath) {
      return {
        ok: false, text: null, json: null,
        error: `Binary not found: ${this.bin}`,
        exitCode: null, durationMs: 0, bridge: this.name, raw: null,
      };
    }
    const args = this.argsFor(task, opts);
    const start = Date.now();
    const ext = path.extname(binPath).toLowerCase();
    const isWinScript = process.platform === 'win32' && (ext === '.cmd' || ext === '.bat');
    try {
      let out;
      if (isWinScript) {
        // Node.js can't spawn .cmd / .bat directly (EINVAL). Route
        // through cmd /c with proper quoting for paths-with-spaces.
        const quotedPath = binPath.includes(' ') ? `"${binPath}"` : binPath;
        const cmdLine = [quotedPath, ...args].join(' ');
        out = execFileSync('cmd.exe', ['/c', cmdLine], {
          encoding: 'utf8',
          timeout: opts.timeoutMs || this.defaultTimeoutMs,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          cwd: opts.cwd || this.workingDir,
          env: { ...process.env, ...(opts.env || {}) },
        });
      } else {
        out = execFileSync(binPath, args, {
          encoding: 'utf8',
          timeout: opts.timeoutMs || this.defaultTimeoutMs,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          cwd: opts.cwd || this.workingDir,
          env: { ...process.env, ...(opts.env || {}) },
        });
      }
      const parsed = this.parseOutput(out, '', 0);
      return {
        ...parsed,
        exitCode: 0,
        durationMs: Date.now() - start,
        bridge: this.name,
        raw: { stdout: out, stderr: '', args, bin: binPath, mode: isWinScript ? 'cmd-exec' : 'direct' },
      };
    } catch (e) {
      const stdout = (e.stdout || '').toString();
      const stderr = (e.stderr || '').toString();
      const exitCode = e.status != null ? e.status : 1;
      const parsed = this.parseOutput(stdout, stderr, exitCode);
      return {
        ...parsed,
        exitCode,
        durationMs: Date.now() - start,
        bridge: this.name,
        raw: { stdout, stderr, args, bin: binPath, error: e.message, mode: isWinScript ? 'cmd-exec' : 'direct' },
      };
    }
  }
}

// ── registry ─────────────────────────────────────────────────────────
const REGISTRY = new Map();

function register(config) {
  const bridge = new SubagentBridge(config);
  REGISTRY.set(bridge.name, bridge);
  return bridge;
}

function get(name) {
  return REGISTRY.get(name);
}

function list() {
  return Array.from(REGISTRY.values()).map(b => ({
    name: b.name,
    displayName: b.displayName,
    bin: b.bin,
  }));
}

function healthAll() {
  return Array.from(REGISTRY.values()).map(b => b.health());
}

// ── built-in bridges ─────────────────────────────────────────────────

// Claude Code (Anthropic)
//   claude -p "<task>"           non-interactive print mode
//   claude -p "<task>" --output-format json   structured output (if supported)
register({
  name: 'claude-code',
  displayName: 'Claude Code (Anthropic)',
  bin: 'claude',
  binVersionFlag: '--version',
  defaultTimeoutMs: 300000, // model calls can be slow
  argsFor: (task, opts) => {
    const args = ['-p', task];
    if (opts && opts.outputFormat === 'json') {
      args.push('--output-format', 'json');
    }
    if (opts && opts.systemPrompt) {
      args.push('--append-system-prompt', opts.systemPrompt);
    }
    if (opts && opts.allowedTools) {
      args.push('--allowedTools', String(opts.allowedTools));
    }
    if (opts && opts.extraArgs) args.push(...opts.extraArgs);
    return args;
  },
  parseOutput: (stdout, stderr, exitCode) => {
    // claude --print emits plain text by default; with --output-format json,
    // emits a JSON object. Try to parse, fall back to text.
    let json = null;
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { json = JSON.parse(trimmed); } catch { /* keep null */ }
    }
    return {
      ok: exitCode === 0,
      text: stdout.trim(),
      json,
      error: exitCode === 0 ? null : (stderr || `exit ${exitCode}`),
    };
  },
});

// Codex (OpenAI)
//   codex exec "<task>"          non-interactive exec mode
//   codex exec --json "<task>"   JSON output
register({
  name: 'codex',
  displayName: 'Codex (OpenAI)',
  bin: 'codex',
  binVersionFlag: '--version',
  defaultTimeoutMs: 300000,
  argsFor: (task, opts) => {
    const args = ['exec', task];
    if (opts && opts.outputFormat === 'json') args.push('--json');
    if (opts && opts.model) args.push('--model', String(opts.model));
    if (opts && opts.sandbox) args.push('--sandbox', String(opts.sandbox));
    if (opts && opts.fullAuto) args.push('--full-auto');
    if (opts && opts.extraArgs) args.push(...opts.extraArgs);
    return args;
  },
  parseOutput: (stdout, stderr, exitCode) => {
    let json = null;
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { json = JSON.parse(trimmed); } catch { /* keep null */ }
    }
    return {
      ok: exitCode === 0,
      text: stdout.trim(),
      json,
      error: exitCode === 0 ? null : (stderr || `exit ${exitCode}`),
    };
  },
});

// DeepSeek Harness (DeepSeek)
//   dsh run "<task>"             non-interactive run
//   dsh run --json "<task>"      JSON output
register({
  name: 'dsh',
  displayName: 'DeepSeek Harness',
  bin: 'dsh',
  binVersionFlag: '--version',
  defaultTimeoutMs: 300000,
  argsFor: (task, opts) => {
    const args = ['run', task];
    if (opts && opts.outputFormat === 'json') args.push('--json');
    if (opts && opts.extraArgs) args.push(...opts.extraArgs);
    return args;
  },
  parseOutput: (stdout, stderr, exitCode) => {
    let json = null;
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { json = JSON.parse(trimmed); } catch { /* keep null */ }
    }
    return {
      ok: exitCode === 0,
      text: stdout.trim(),
      json,
      error: exitCode === 0 ? null : (stderr || `exit ${exitCode}`),
    };
  },
});

module.exports = {
  SubagentBridge,
  register,
  get,
  list,
  healthAll,
};
module.exports.SubagentBridge = SubagentBridge;
module.exports.default = SubagentBridge;
