'use strict';

/**
 * lib/control/agent-loop-bridge.js
 * ══════════════════════════════════════════════════════
 * Live-repo integration bridge — wires the Control Router into
 * the existing lib/agent-loop.js tool execution path.
 *
 * Per PURPCLAW_LIVE_REPO_INTEGRATION_AUDIT.md:
 *   - Native drivers get priority over MCP fallback
 *   - Transport selection is capability-first and deterministic
 *   - Existing TOOLS.invoke is the fallthrough for tools no driver claims
 *   - Events project into the existing EventBus (port 7782)
 *
 * Per the first acceptance test:
 *   same capability available through native + MCP
 *   → agent requests operation
 *   → Control Router selects native
 *   → native operation executes
 *   → behavioural verification passes
 *   → event recorded
 *   → MCP receives zero calls
 *
 * The bridge is a drop-in for the existing TOOLS.invoke call. It returns
 * the same { ok, content/error, ... } shape so the agent loop's downstream
 * logic is unchanged.
 */

const path = require('path');
const http = require('http');
const ControlRouter = require('./router');
const { FilesystemDriver } = require('./drivers/filesystem');
const { GitDriver } = require('./drivers/git');
const { NodeDriver } = require('./drivers/node');
const { PythonDriver } = require('./drivers/python');
const { WindowsPCDriver } = require('./drivers/windows-pc');
const { BrowserDriver } = require('./drivers/browser');
const { RepoJudgeDriver } = require('./drivers/repo_judge');
const { McpFallbackDriver } = require('./drivers/mcp');
const CAPABILITIES = require('../capability-registry');

const EVENTBUS_HOST = process.env.EVENTBUS_HOST || '127.0.0.1';
const EVENTBUS_PORT = parseInt(process.env.EVENTBUS_PORT || '7782', 10);
const EVENTBUS_ENABLED = process.env.PURPCLAW_EVENTBUS !== 'off';

let _router = null;
let _nativeCalls = 0;
let _mcpCalls = 0;
let _fallbackEvents = 0;

/**
 * Get or build the singleton router with the canonical driver set.
 * Native drivers first (filesystem, git, node, python), MCP last.
 */
function getRouter() {
  if (_router) return _router;

  const router = new ControlRouter();

  // Native drivers — priority order
  const fsDriver = new FilesystemDriver({ id: 'filesystem_native', application: 'filesystem', surface: 'NATIVE_CLI' });
  router.register(fsDriver);
  const gitDriver = new GitDriver({ id: 'git_native', application: 'git', surface: 'NATIVE_CLI' });
  router.register(gitDriver);
  const nodeDriver = new NodeDriver({ id: 'node_native', application: 'node', surface: 'NATIVE_CLI' });
  router.register(nodeDriver);
  const pythonDriver = new PythonDriver({ id: 'python_native', application: 'python', surface: 'NATIVE_CLI' });
  router.register(pythonDriver);

  // Windows PC driver — wraps mouse/keyboard/screen/window/process/clipboard/
  // audio/bluetooth/wifi/power/app capabilities via PowerShell+Win32.
  // NATIVE_CLI priority; PC control is the canonical machine-control layer.
  const pcDriver = new WindowsPCDriver({ id: 'windows_pc_native', application: 'pc', surface: 'NATIVE_CLI' });
  router.register(pcDriver);

  // Persistent Playwright context — native browser control and profile reuse.
  const browserDriver = new BrowserDriver({ id: 'browser_native', application: 'browser', surface: 'NATIVE_API' });
  router.register(browserDriver);

  // Repo Judge — READ_ONLY evidence-based completion verdicts over the repo.
  const repoJudgeDriver = new RepoJudgeDriver({ id: 'repo_judge_native', application: 'repo', surface: 'NATIVE_CLI' });
  router.register(repoJudgeDriver);

  // MCP fallback driver — lowest priority
  const mcpDriver = new McpFallbackDriver({ id: 'mcp_fallback', application: 'mcp', surface: 'MCP' });
  router.register(mcpDriver);

  _router = router;
  return router;
}

/**
 * Map a legacy tool name (e.g. "read", "mcp__omnicode__search_symbols")
 * to a capability that the router can dispatch.
 */
function toolNameToCapability(toolName) {
  // Map legacy "mcp__server__tool" → "mcp.server.tool" FIRST,
  // before the dot-includes check (which would otherwise let it fall through).
  if (toolName.startsWith('mcp__')) {
    return 'mcp.' + toolName.slice(5).replace(/__/g, '.');
  }
  // Already capability-shaped: "filesystem.read", "mcp.omnicode.search_symbols"
  if (toolName.includes('.')) {
    return toolName;
  }
  // Plain tool name → infer capability from name
  const map = {
    'read':         'filesystem.read',
    'write':        'filesystem.write',
    'list':         'filesystem.list',
    'stat':         'filesystem.stat',
    'mkdir':        'filesystem.mkdir',
    'unlink':       'filesystem.unlink',
    'exists':       'filesystem.exists',
    'git_status':   'git.status',
    'git_diff':     'git.diff',
    'git_log':      'git.log',
    'git_branch':   'git.branch',
    'node_run':     'node.run_script',
    'node_check':   'node.check_syntax',
    'python_run':   'python.run_script',
    'python_check': 'python.check_syntax',
  };
  return map[toolName] || toolName;
}

/**
 * Try to dispatch a tool call through the Control Router.
 * Returns null if no driver claims this capability (caller should fall through).
 */
async function tryRoutedDispatch(toolName, args, ctx = {}) {
  const capability = toolNameToCapability(toolName);
  const router = getRouter();
  const candidates = await router.candidates(capability, ctx);
  if (candidates.length === 0) return null;

  const record = CAPABILITIES.get(capability);
  const firstCandidate = candidates[0];
  const opId = `${capability}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const destructiveCapabilities = new Set([
    'filesystem.unlink', 'window.close_focused', 'process.kill_by_name',
    'process.kill_by_pid', 'power.shutdown', 'service.restart',
  ]);

  // Build the typed OperationRequest
  const operation = {
    id: opId,
    application: firstCandidate.application,
    capability,
    action: 'run',
    args: args || {},
    mutatesState: record ? !['read-only', 'review'].includes(record.permission_class) : false,
    destructive: destructiveCapabilities.has(capability),
    requiredPermission: record && record.permission_class || 'review',
    confirmRequired: destructiveCapabilities.has(capability),
    metadata: ctx.metadata || { goalId: 'unknown', workflowId: 'unknown', nodeId: 'unknown', forgeIteration: 0, soulId: 'agent-loop', providerId: 'unknown' },
  };

  // Emit operation-requested event
  emitEvent('control_operation_requested', { operationId: opId, capability, toolName });

  const runtimeLease = await require('../runtime-lifecycle').getRuntimeLifecycle().acquire(
    record ? capability : 'Native',
    { reason: 'control-operation', missionId: ctx.sessionId || null },
  );
  let result;
  try {
    result = await router.executeCapability(operation, ctx, {
      onFallback: ({ from, to, failureKind }) => {
        _fallbackEvents++;
        emitEvent('control_operation_fallback', { operationId: opId, capability, toolName, from, to, failureKind });
      },
    });
  } finally {
    runtimeLease.release();
  }
  const driverId = result.driverId || (result.driver && result.driver.id) || null;
  const surface = result.surface || (result.driver && result.driver.surface) || null;

  if (result.failureKind === 'VERIFICATION_FAILURE') {
    emitEvent('control_verification_failed', {
      operationId: opId,
      capability,
      failedChecks: result.verification && result.verification.failedChecks || [],
    });
  }

  // Track which surface was used
  if (surface === 'MCP') {
    _mcpCalls++;
  } else if (surface) {
    _nativeCalls++;
  }

  // Emit operation-completed event
  emitEvent('control_operation_completed', { operationId: opId, capability, toolName, driver: driverId, surface, status: result.status, durationMs: result.durationMs });

  if (result.status === 'SUCCESS' || result.status === 'PARTIAL') {
    return {
      ok: true,
      content: result.data ? (typeof result.data.content === 'string' ? result.data.content : JSON.stringify(result.data)) : '',
      tool: toolName,
      surface,
      driverId,
      operationId: opId,
      verification: result.verification,
      attempts: result.attempts,
      ...result.data,
    };
  }
  return {
    ok: false,
    error: result.error || 'operation failed',
    tool: toolName,
    surface,
    driverId,
    operationId: opId,
    failureKind: result.failureKind,
    verification: result.verification,
    attempts: result.attempts,
  };
}

/**
 * Lightweight HTTP publish to the unified EventBus.
 * Fire-and-forget; never blocks the agent loop.
 */
function emitEvent(type, payload) {
  if (!EVENTBUS_ENABLED) return;
  const body = JSON.stringify({ topic: type, payload, timestamp: new Date().toISOString() });
  const req = http.request({
    host: EVENTBUS_HOST,
    port: EVENTBUS_PORT,
    path: '/publish',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    timeout: 2000,
  });
  req.on('error', () => { /* silent — eventbus may be down; agent loop continues */ });
  req.on('timeout', () => { req.destroy(); });
  req.write(body);
  req.end();
}

/**
 * Reset statistics (used by integration tests).
 */
function _resetStats() {
  _nativeCalls = 0;
  _mcpCalls = 0;
  _fallbackEvents = 0;
}

function getStats() {
  return { nativeCalls: _nativeCalls, mcpCalls: _mcpCalls, fallbackEvents: _fallbackEvents };
}

module.exports = {
  tryRoutedDispatch,
  toolNameToCapability,
  getRouter,
  getStats,
  _resetStats,
  emitEvent,
};
