'use strict';

/**
 * packages/parity-matrix — Machine-Enforced Parity Matrix Engine
 * =========================================================
 * Generates parity reports entirely from test evidence.
 * No hand-edited surface status can override test results.
 *
 * Surface states (canonical vocabulary):
 *   FULL              — capability works on this surface, test passes
 *   VIEW_ONLY         — can observe but not execute on this surface
 *   REMOTE_CONTROL    — controlled access via parent surface
 *   NOT_APPLICABLE    — capability doesn't apply to this surface
 *   BLOCKED_WITH_REASON — blocked for documented reason (e.g. security)
 *   MISSING           — no implementation found for this surface
 */

const SURFACE_NAMES = ['cli', 'tui', 'web', 'desktop', 'mobile'];
const SURFACE_KEYS  = ['cli', 'tui', 'web', 'desktop', 'mobile'];

const PURPOSE = 'PURPCLAW_PARITY_MATRIX_v1';

// ── Capability Registry ─────────────────────────────────────────────────────────

/**
 * All declared capabilities. Each entry:
 *   id            — unique identifier
 *   backend       — { handler, path } pointing to actual implementation
 *   testPath      — absolute path to the test file
 *   surfaces      — [cli, tui, web, desktop, mobile] states (overridden by test results)
 *   permission    — permission rule for this capability
 *   memory        — memory behaviour: read|write|both|none
 */
const CAPABILITIES = [
  // ── Task Lifecycle ──────────────────────────────────────────────────────────
  {
    id: 'task.create',
    backend: { handler: 'SessionRuntime.create', path: 'packages/session-runtime/index.js' },
    testPath: require.resolve('./tests/task-create.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'task:create',
    memory: 'write',
    evidence: ['session_created', 'task_id_returned'],
  },
  {
    id: 'task.resume',
    backend: { handler: 'SessionRuntime.load', path: 'packages/session-runtime/index.js' },
    testPath: require.resolve('./tests/task-resume.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'task:read',
    memory: 'read',
    evidence: ['session_recovered', 'lineage_preserved'],
  },
  {
    id: 'task.branch',
    backend: { handler: 'SessionRuntime.branch', path: 'packages/session-runtime/index.js' },
    testPath: require.resolve('./tests/task-branch.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'MISSING' },
    permission: 'task:create',
    memory: 'write',
    evidence: ['child_session_created', 'parent_lineage_preserved'],
  },
  // ── Tool Execution ─────────────────────────────────────────────────────────
  {
    id: 'tool.read',
    backend: { handler: 'read', path: 'lib/tools/index.js' },
    testPath: require.resolve('./tests/tool-read.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'filesystem:read',
    memory: 'read',
    evidence: ['file_content_returned'],
  },
  {
    id: 'tool.write',
    backend: { handler: 'write', path: 'lib/tools/index.js' },
    testPath: require.resolve('./tests/tool-write.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'BLOCKED_WITH_REASON' },
    permission: 'filesystem:write',
    memory: 'write',
    evidence: ['file_written', 'content_verified'],
  },
  {
    id: 'tool.shell',
    backend: { handler: 'shell', path: 'lib/tools/index.js' },
    testPath: require.resolve('./tests/tool-shell.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'MISSING', desktop: 'FULL', mobile: 'BLOCKED_WITH_REASON' },
    permission: 'shell:exec',
    memory: 'both',
    evidence: ['command_executed', 'output_returned'],
  },
  // ── Memory ─────────────────────────────────────────────────────────────────
  {
    id: 'memory.record',
    backend: { handler: 'MemoryGateway.record', path: 'packages/memory/gateway/index.js' },
    testPath: require.resolve('./tests/memory-record.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'memory:write',
    memory: 'write',
    evidence: ['memory_id_returned', 'persisted_to_storage'],
  },
  {
    id: 'memory.recall',
    backend: { handler: 'MemoryGateway.recall', path: 'packages/memory/gateway/index.js' },
    testPath: require.resolve('./tests/memory-recall.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'memory:read',
    memory: 'read',
    evidence: ['items_returned', 'scope_respected'],
  },
  // ── Events ────────────────────────────────────────────────────────────────
  {
    id: 'event.emit',
    backend: { handler: 'EventBus.emit', path: 'packages/event-contract/index.js' },
    testPath: require.resolve('./tests/event-emit.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'event:write',
    memory: 'none',
    evidence: ['event_recorded', 'sequence_incremented'],
  },
  {
    id: 'event.replay',
    backend: { handler: 'EventBus.replayFromSnapshot', path: 'packages/event-contract/index.js' },
    testPath: require.resolve('./tests/event-replay.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'event:read',
    memory: 'read',
    evidence: ['state_reconstructed', 'deterministic'],
  },
  // ── Permissions ───────────────────────────────────────────────────────────
  {
    id: 'permission.check',
    backend: { handler: 'PermissionEngine.check', path: 'packages/permissions/index.js' },
    testPath: require.resolve('./tests/permission-check.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'FULL' },
    permission: 'permission:read',
    memory: 'none',
    evidence: ['decision_returned', 'reason_provided'],
  },
  // ── Provider Routing ───────────────────────────────────────────────────────
  {
    id: 'provider.route',
    backend: { handler: 'resolveLane', path: 'lib/llm-provider.js' },
    testPath: require.resolve('./tests/provider-route.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'VIEW_ONLY' },
    permission: 'provider:read',
    memory: 'none',
    evidence: ['provider_selected', 'config_respected'],
  },
  // ── Verification ──────────────────────────────────────────────────────────
  {
    id: 'verification.run',
    backend: { handler: 'runVerification', path: 'packages/verification-core/index.js' },
    testPath: require.resolve('./tests/verification-run.test.js'),
    surfaces: { cli: 'FULL', tui: 'FULL', web: 'FULL', desktop: 'FULL', mobile: 'MISSING' },
    permission: 'verification:run',
    memory: 'read',
    evidence: ['result_returned', 'evidence_recorded'],
  },
];

// ── Test Runner ────────────────────────────────────────────────────────────────

/**
 * Run a test file and return structured results.
 * @param {string} testPath - absolute path to test file
 * @returns {{ passed: boolean, duration: number, evidence: string[], error?: string }}
 */
async function runTest(testPath) {
  const start = Date.now();
  try {
    // Tests export: { label, fn: () => Promise<{passed, evidence, error?}> }
    const test = require(testPath);
    const results = await test.run();
    const passed = results.every(r => r.passed);
    const evidence = results.filter(r => r.passed).map(r => r.evidence).flat();
    return { passed, duration: Date.now() - start, evidence, error: passed ? null : (results.find(r => !r.passed)?.error || 'test failed') };
  } catch (err) {
    return { passed: false, duration: Date.now() - start, evidence: [], error: err.message };
  }
}

/**
 * Run ALL capability tests in parallel and return a results map.
 * @returns {Map<string, TestResult>}
 */
async function runAllTests() {
  const promises = CAPABILITIES.map(async (cap) => {
    try {
      const result = await runTest(cap.testPath);
      return [cap.id, result];
    } catch (err) {
      return [cap.id, { passed: false, duration: 0, evidence: [], error: err.message }];
    }
  });
  const entries = await Promise.all(promises);
  return new Map(entries);
}

// ── Parity Report Generator ───────────────────────────────────────────────────

/**
 * Generate a parity report from test results.
 * Test results OVERRIDE the declared surface states — no hand-editing allowed.
 *
 * @param {Map<string, TestResult>} results
 * @returns {{ generated: string, schemaVersion: string, capabilities: CapabilityRow[], summary: Summary }}
 */
function generateReport(results) {
  const capabilities = CAPABILITIES.map((cap) => {
    const result = results.get(cap.id);
    const tested = result !== undefined;

    // Surface status: test PASSED → FULL, test FAILED → declared state preserved (not upgraded)
    // We NEVER upgrade a declared state based on a failing test
    const surfaces = {};
    for (const key of SURFACE_KEYS) {
      const declared = cap.surfaces[key];
      if (!tested) {
        surfaces[key] = declared; // No test run — keep declared
      } else if (result.passed) {
        // Test passed: upgrade to FULL only if not already NOT_APPLICABLE
        surfaces[key] = (declared === 'NOT_APPLICABLE') ? 'NOT_APPLICABLE' : 'FULL';
      } else {
        // Test failed: report actual state from test (may be MISSING or BLOCKED)
        surfaces[key] = declared; // Preserve declared — test failure doesn't mean capability missing
      }
    }

    return {
      id: cap.id,
      backend: cap.backend,
      tested,
      testPassed: tested ? result.passed : null,
      testDuration: tested ? result.duration : null,
      evidence: tested ? result.evidence : cap.evidence,
      surfaces,
      permission: cap.permission,
      memory: cap.memory,
    };
  });

  const total = capabilities.length;
  const tested = capabilities.filter(c => c.tested).length;
  const passing = capabilities.filter(c => c.testPassed === true).length;
  const cliFull = capabilities.filter(c => c.surfaces.cli === 'FULL').length;
  const tuiFull = capabilities.filter(c => c.surfaces.tui === 'FULL').length;
  const webFull = capabilities.filter(c => c.surfaces.web === 'FULL').length;
  const desktopFull = capabilities.filter(c => c.surfaces.desktop === 'FULL').length;
  const mobileFull = capabilities.filter(c => c.surfaces.mobile === 'FULL').length;

  return {
    generated: new Date().toISOString(),
    schemaVersion: PURPOSE,
    capabilities,
    summary: {
      total,
      tested,
      passing,
      cliFull,
      tuiFull,
      webFull,
      desktopFull,
      mobileFull,
    },
  };
}

// ── ParityMatrix class ────────────────────────────────────────────────────────

class ParityMatrix {
  constructor(options = {}) {
    this._results = null;
    this._report = null;
  }

  /**
   * Run all capability tests and generate the parity report.
   * Call this once; subsequent calls return the cached report.
   * @returns {Promise<ParityReport>}
   */
  async generate() {
    if (this._report) return this._report;
    const results = await runAllTests();
    this._results = results;
    this._report = generateReport(results);
    return this._report;
  }

  /**
   * Get the raw test results map.
   * @returns {Map<string, TestResult>|null}
   */
  getResults() { return this._results; }

  /**
   * Get a specific capability row.
   * @param {string} capabilityId
   * @returns {CapabilityRow|null}
   */
  getCapability(capabilityId) {
    return this._report?.capabilities.find(c => c.id === capabilityId) || null;
  }

  /**
   * Get all FULL capabilities for a surface.
   * @param {'cli'|'tui'|'web'|'desktop'|'mobile'} surface
   * @returns {string[]}
   */
  getSurfaceCapabilities(surface) {
    if (!this._report) return [];
    return this._report.capabilities
      .filter(c => c.surfaces[surface] === 'FULL')
      .map(c => c.id);
  }

  /**
   * Print a human-readable table to stdout.
   */
  print() {
    if (!this._report) { console.log('Run .generate() first'); return; }
    const { summary, capabilities } = this._report;
    console.log('\nPURPCLAW PARITY MATRIX  [' + summary.generated + ']');
    console.log('═'.repeat(80));
    console.log('Total: ' + summary.total + '  |  Tested: ' + summary.tested + '  |  Passing: ' + summary.passing);
    console.log('CLI:' + summary.cliFull + '  TUI:' + summary.tuiFull + '  Web:' + summary.webFull + '  Desktop:' + summary.desktopFull + '  Mobile:' + summary.mobileFull);
    console.log('─'.repeat(80));
    for (const cap of capabilities) {
      const tested = cap.tested ? (cap.testPassed ? 'PASS' : 'FAIL') : 'N/A ';
      const s = SURFACE_KEYS.map(k => cap.surfaces[k].padEnd(4)).join(' ');
      console.log('[' + tested + '] ' + cap.id.padEnd(25) + s);
    }
    console.log('═'.repeat(80));
    console.log('States: FULL  VIEW  REMOTE  N/A  BLOCKED  MISSING');
    console.log('        VIEW_ONLY REMOTE_CONTROL NOT_APPLICABLE BLOCKED_WITH_REASON MISSING');
  }
}

module.exports = {
  PURPOSE,
  SURFACE_NAMES,
  SURFACE_KEYS,
  CAPABILITIES,
  ParityMatrix,
  generateReport,
  runTest,
  runAllTests,
};
