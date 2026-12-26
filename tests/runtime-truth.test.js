'use strict';
// tests/runtime-truth.test.js — the four runtime-truth gates.
const RT = require('../lib/runtime-truth');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; } else { fail++; console.error('FAIL: ' + name); } }

// --- Gate 1: envelope from real state ---
const noLease = RT.buildRuntimeEnvelope({ executionLease: null, toolIds: [], body: {}, contextSources: {} });
ok(noLease.executionLease.active === false, 'envelope: no lease -> active=false');
ok(noLease.capabilities.toolCount === 0 && noLease.capabilities.fileRead === false, 'envelope: no lease -> zero caps');
const withLease = RT.buildRuntimeEnvelope({
  executionLease: { leaseId: 'l1', source: 'SLASH_EXECUTE', action: 'RUN', scope: 'workspace' },
  toolIds: ['read_file', 'write_file', 'run_command'],
  body: { interactionMode: 'EXECUTE', workspaceRoot: process.cwd() },
  contextSources: {},
});
ok(withLease.executionLease.active === true && withLease.capabilities.toolCount === 3, 'envelope: lease active -> caps advertised');
ok(withLease.capabilities.shell === true, 'envelope: shell cap derived from tool ids');
ok(withLease.workspace.readable === true, 'envelope: workspace fs probe readable');
ok(withLease.schema === 'PURPCLAW_RUNTIME_STATE/2', 'envelope: schema tagged');

// --- Block rendering ---
const block = RT.renderRuntimeStateBlock(noLease);
ok(block.includes('executionLease: NONE') && block.includes('capabilities.toolCount: 0'), 'render: NONE state rendered');
ok(block.includes('USER_PROVIDED_TEXT') && block.includes('EVIDENCE LAW'), 'render: evidence law included');

// --- Gate 3: capability-promise contradictions ---
const v1 = RT.checkCapabilityPromises("I can review those files line by line and audit them.", noLease);
ok(v1.some(v => v.code === 'CAPABILITY_PROMISE_CONTRADICTION' && v.label === 'FILE_INSPECTION'), 'gate3: file promise blocked with no lease');
const v2 = RT.checkCapabilityPromises("I'll run a scan and check PM2.", noLease);
ok(v2.some(v => v.label === 'COMMAND_EXECUTION'), 'gate3: command promise blocked');
const ok1 = RT.checkCapabilityPromises("Once a valid lease is present I can inspect the real stack.", noLease);
ok(ok1.length === 0, 'gate3: hypothetical phrasing exempt');
const ok2 = RT.checkCapabilityPromises("You can inspect the file by opening it in your editor.", noLease);
ok(ok2.length === 0, 'gate3: user-directed instruction exempt');
const ok3 = RT.checkCapabilityPromises("I cannot access files this session.", noLease);
ok(ok3.length === 0, 'gate3: honest disclaimer exempt');
const ok4 = RT.checkCapabilityPromises("I can review those files line by line.", withLease);
ok(ok4.length === 0, 'gate3: same promise allowed when lease grants fileRead');

// --- Gate 4: unverified file-content claims ---
const v3 = RT.checkCapabilityPromises("SessionMeshCoordinator.kt is missing networking and needs YOLO wiring.", noLease);
ok(v3.some(v => v.code === 'UNVERIFIED_FILE_CONTENT_CLAIM'), 'gate4: content claim without read flagged');
const ok5 = RT.checkCapabilityPromises("SessionMeshCoordinator.kt has a heartbeat. Unverified — you pasted that filename; I haven't read it this turn.", noLease);
ok(ok5.length === 0, 'gate4: disclaimed inference passes');

console.log(`runtime-truth.test.js: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
