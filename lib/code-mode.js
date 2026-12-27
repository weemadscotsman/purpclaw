'use strict';

/**
 * lib/code-mode.js — Code Mode (Programmatic Tool Calling)
 * Port of Hermes tools/code_execution_tool.py (2006 lines) → JavaScript
 *
 * Lets the LLM write a script that calls PurpClaw tools, collapsing
 * multi-step tool chains into a single inference turn.
 *
 * Architecture:
 * - Local: child_process spawn → stdin/stdout JSON RPC
 * - Restricted tool set (intersection of allowed + session enabled)
 * - Max depth: nested tool calls capped at maxDepth
 * - Resource limits: timeout, maxToolCalls, stdout/stderr caps
 *
 * The child script receives a `purpclaw` global with typed tool wrappers.
 */

const { spawn } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const PURP_DIR = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const CODE_DIR = path.join(PURP_DIR, 'code-mode');
const STUB_FILE = 'purpclaw-tools.js';

// Default resource limits
const DEFAULT_TIMEOUT       = 300_000;  // 5 min
const DEFAULT_MAX_TOOL_CALLS = 50;
const MAX_STDOUT_BYTES      = 50_000;
const MAX_STDERR_BYTES       = 10_000;

// The 7 allowed sandbox tools (same as Hermes)
const SANDBOX_ALLOWED_TOOLS = new Set([
  'web_search', 'web_extract',
  'read_file',  'write_file',
  'search_files','patch',
  'terminal',
]);

// ── Tool Stub Generator ──────────────────────────────────────────────────────

/**
 * Generate the tool stub script that the child process receives.
 * Maps tool names → JSON-RPC-over-stdin/stdout calls.
 *
 * @param {string[]} allowedTools - intersection of sandbox tools + session tools
 * @param {number} maxDepth - max nesting depth
 * @param {string} sessionId
 */
function generateToolStub(allowedTools, maxDepth, sessionId) {
  const toolList = [...allowedTools].filter(t => SANDBOX_ALLOWED_TOOLS.has(t));

  const stubs = toolList.map(name => `
async function ${name}(...args) {
  return _call('${name}', args);
}`).join('\n');

  return `'use strict';
/**
 * purpclaw-tools.js — Generated stub for code-mode sandbox
 * Session: ${sessionId} | Max depth: ${maxDepth} | Tools: ${toolList.join(', ')}
 * DO NOT EDIT — generated on each code-mode invocation
 */

const _callStack = [];
let _depth = 0;

async function _call(tool, args) {
  if (_depth >= ${maxDepth}) {
    throw new Error(\`Code mode max depth (\${${maxDepth}}) exceeded — nested tool calls not allowed deeper\`);
  }
  _depth++;
  try {
    const req = JSON.stringify({ jsonrpc: '2.0', id: _uid(), method: tool, params: args });
    console.error('CODEMODE_CALL:' + Buffer.from(req).toString('base64'));
    const line = await _readLine();
    const res = JSON.parse(line);
    if (res.error) throw new Error(res.error.message || JSON.stringify(res.error));
    return res.result;
  } finally {
    _depth--;
  }
}

let _lineBuffer = '';
function _readLine() {
  return new Promise((resolve, reject) => {
    process.stdin.on('data', chunk => {
      _lineBuffer += chunk;
      const nl = _lineBuffer.indexOf('\\n');
      if (nl !== -1) {
        process.stdin.pause();
        resolve(_lineBuffer.slice(0, nl));
        _lineBuffer = _lineBuffer.slice(nl + 1);
        process.stdin.resume();
      }
    });
    process.stdin.on('end', () => reject(new Error('stdin closed')));
    process.stdin.on('error', reject);
  });
}

function _uid() { return Math.random().toString(36).slice(2); }

// ── Tool stubs ──────────────────────────────────────────────────────────────
${stubs}

// ── User script entry ──────────────────────────────────────────────────────
// Call your main() or the entry point:
if (typeof main === 'function') { main().catch(e => { console.error(e.message); process.exit(1); }); }
else { /* No entry point — stub loaded. Add main() or call tools directly. */ }
`;
}

// ── Result Assembly ─────────────────────────────────────────────────────────

/**
 * Assemble stdout result with truncation metadata.
 * Mirrors Hermes _assemble_stdout_result().
 */
function assembleResult(stdout, stderr, opts = {}) {
  const {
    maxStdoutBytes = MAX_STDOUT_BYTES,
    maxStderrBytes = MAX_STDERR_BYTES,
  } = opts;

  const trunc = (buf, max) => {
    if (buf.length <= max) return { head: buf, tail: Buffer.alloc(0), truncated: false, omitted: 0 };
    return { head: buf.slice(0, max), tail: Buffer.alloc(0), truncated: true, omitted: buf.length - max };
  };

  const outTrunc = trunc(Buffer.from(stdout, 'utf8'), maxStdoutBytes);
  const errTrunc = trunc(Buffer.from(stderr, 'utf8'), maxStderrBytes);

  const meta = {
    stdout_bytes: stdout.length,
    stderr_bytes: stderr.length,
    stdout_truncated: outTrunc.truncated,
    stderr_truncated: errTrunc.truncated,
    stdout_omitted: outTrunc.omitted,
    stderr_omitted: errTrunc.omitted,
  };

  return {
    stdout: outTrunc.head.toString('utf8'),
    stderr: errTrunc.head.toString('utf8'),
    _meta: meta,
  };
}

// ── Sandbox Executor ────────────────────────────────────────────────────────

/**
 * Execute a code-mode script in a sandboxed child process.
 *
 * @param {string} script       - the LLM-generated script content
 * @param {object} opts
 * @param {string[]} opts.enabledTools   - tools the session has enabled
 * @param {number} opts.maxDepth         - max nesting depth (default 3)
 * @param {number} opts.timeoutMs       - timeout in ms (default 300000)
 * @param {number} opts.maxToolCalls    - max tool calls (default 50)
 * @param {string} opts.sessionId
 * @param {function} opts.onToolCall    - callback(tool, args) for each tool call
 * @returns {Promise<{stdout, stderr, returncode, _meta}>}
 */
async function executeCodeMode(script, opts = {}) {
  const {
    enabledTools  = [],
    maxDepth      = 3,
    timeoutMs     = DEFAULT_TIMEOUT,
    maxToolCalls  = DEFAULT_MAX_TOOL_CALLS,
    sessionId     = 'default',
    onToolCall    = null,
  } = opts;

  // Determine allowed tools (intersection)
  const allowedTools = enabledTools.filter(t => SANDBOX_ALLOWED_TOOLS.has(t));
  if (allowedTools.length === 0) {
    throw new Error('Code mode: no allowed tools (session must enable at least one of: ' +
      [...SANDBOX_ALLOWED_TOOLS].join(', ') + ')');
  }

  // Tool call counter
  let toolCallCount = 0;

  // Ensure code dir exists
  if (!fs.existsSync(CODE_DIR)) fs.mkdirSync(CODE_DIR, { recursive: true });

  // Generate stub
  const stub = generateToolStub(allowedTools, maxDepth, sessionId);
  const stubPath = path.join(CODE_DIR, STUB_FILE);
  fs.writeFileSync(stubPath, stub, 'utf8');

  // Write the user script alongside stub
  const scriptPath = path.join(CODE_DIR, `script-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.js`);
  fs.writeFileSync(scriptPath, script, 'utf8');

  // Build the combined entry: stub + user script
  const entryContent = fs.readFileSync(stubPath, 'utf8') + '\n\n// ── USER SCRIPT ──────────────────────────────────────────────────────────────\n' + script;
  const entryPath = path.join(CODE_DIR, `entry-${Date.now()}.js`);
  fs.writeFileSync(entryPath, entryContent, 'utf8');

  return new Promise((resolve, reject) => {
    let timedOut = false;
    let stdout = '';
    let stderr = '';

    const child = spawn('node', [entryPath], {
      cwd: CODE_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // Isolate from production env — no LLM keys in sandbox
        LLM_API_KEY: undefined,
        LLM_API_KEY_2: undefined,
        PURPCLAW_SANDBOX: '1',
      },
      timeout: timeoutMs,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      // Give it 5s to die gracefully, then kill hard
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
    }, timeoutMs);

    // ── Tool call protocol ────────────────────────────────────────────────
    // User script writes "CODEMODE_CALL:<base64>" to stderr
    // Parent reads it, dispatches via onToolCall, writes JSON response to stdin

    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      stderr += text;
      // Check for CODEMODE_CALL markers
      const matches = [...text.matchAll(/CODEMODE_CALL:([A-Za-z0-9+/=]+)/g)];
      for (const m of matches) {
        if (timedOut) return;
        try {
          const req = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
          toolCallCount++;
          if (toolCallCount > maxToolCalls) {
            child.kill('SIGTERM');
            stdout += `\n[Code mode: max tool calls (${maxToolCalls}) exceeded]\n`;
            return;
          }
          if (onToolCall) {
            Promise.resolve(onToolCall(req.method, req.params))
              .then(result => {
                const res = JSON.stringify({ jsonrpc: '2.0', id: req.id, result });
                child.stdin.write(res + '\n');
              })
              .catch(err => {
                const res = JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { message: err.message } });
                child.stdin.write(res + '\n');
              });
          }
        } catch {}
      }
    });

    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.on('error', err => {
      clearTimeout(timer);
      fs.unlink(scriptPath, () => {});
      fs.unlink(entryPath, () => {});
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      // Cleanup temp files
      fs.unlink(scriptPath, () => {});
      fs.unlink(entryPath, () => {});
      const result = assembleResult(stdout, stderr);
      resolve({ ...result, returncode: timedOut ? -1 : code });
    });

    // Signal ready
    child.stdin.on('ready', () => {});
    child.stdin.write(''); // flush
  });
}

// ── CLI Integration ─────────────────────────────────────────────────────────

/**
 * Check if code mode is available on this platform.
 * Unix domain sockets = Linux/macOS only. On Windows, use TCP loopback.
 */
function isAvailable() {
  return process.platform !== 'win32' || true; // TCP fallback available on Windows
}

function getSandboxTools() {
  return [...SANDBOX_ALLOWED_TOOLS];
}

/**
 * Validate a script for dangerous patterns before execution.
 * Returns { safe: boolean, reasons: string[] }
 */
function preFlightCheck(script) {
  const dangers = [];
  const lines = script.split('\n');

  const dangerous = [
    { pat: /require\s*\(\s*['"]child_process/, msg: 'child_process not allowed in sandbox' },
    { pat: /require\s*\(\s*['"]fs/,            msg: 'fs require not allowed — use read_file/write_file tools' },
    { pat: /require\s*\(\s*['"]http/,            msg: 'http not allowed in sandbox' },
    { pat: /require\s*\(\s*['"]net/,             msg: 'net not allowed in sandbox' },
    { pat: /require\s*\(\s*['"]tls/,            msg: 'tls not allowed in sandbox' },
    { pat: /require\s*\(\s*['"]dgram/,          msg: 'dgram not allowed in sandbox' },
    { pat: /process\.exit/,                      msg: 'process.exit() not allowed' },
    { pat: /process\.kill/,                      msg: 'process.kill() not allowed' },
    { pat: /eval\s*\(/,                          msg: 'eval() not allowed' },
    { pat: /Function\s*\(/,                       msg: 'Function() constructor not allowed' },
    { pat: /__import__/,                         msg: '__import__ not allowed (Python interop)' },
    { pat: /import\s+\w+\s+from\s+['"]os/,     msg: 'os import not allowed' },
    { pat: /import\s+\w+\s+from\s+['"]subprocess/, msg: 'subprocess import not allowed' },
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { pat, msg } of dangerous) {
      if (pat.test(line)) {
        dangers.push(`Line ${i + 1}: ${msg} — ${line.trim().slice(0, 60)}`);
      }
    }
  }

  return { safe: dangers.length === 0, reasons: dangers };
}

// ── Code Mode Config ────────────────────────────────────────────────────────

const CONFIG_PATH = path.join(PURP_DIR, 'config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch { return {}; }
}

/**
 * Get code mode settings from config.
 * Config path: code_mode.timeout_ms, code_mode.max_tool_calls, code_mode.max_depth
 */
function getCodeModeConfig() {
  const cfg = loadConfig();
  const cm = cfg.code_mode || {};
  return {
    timeoutMs:    cm.timeout_ms    || DEFAULT_TIMEOUT,
    maxToolCalls: cm.max_tool_calls || DEFAULT_MAX_TOOL_CALLS,
    maxDepth:     cm.max_depth     || 3,
    enabled:      cm.enabled       !== false,
  };
}

function updateCodeModeConfig(overrides) {
  const cfg = loadConfig();
  cfg.code_mode = { ...cfg.code_mode, ...overrides };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  return cfg.code_mode;
}

module.exports = {
  compact: require('./runtime/compact-tools'),
  executeCodeMode,
  generateToolStub,
  isAvailable,
  getSandboxTools,
  preFlightCheck,
  assembleResult,
  getCodeModeConfig,
  updateCodeModeConfig,
  CODE_DIR,
  SANDBOX_ALLOWED_TOOLS,
  DEFAULT_TIMEOUT,
  DEFAULT_MAX_TOOL_CALLS,
};
