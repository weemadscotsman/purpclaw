'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'cockpit.html'), 'utf8');
const api = fs.readFileSync(path.join(ROOT, 'unified_api.js'), 'utf8');

for (const page of ['Missions', 'Agents', 'Tools', 'Skills', 'Projects', 'Memory', 'Settings']) {
  assert(html.includes(`'${page.toLowerCase()}'`) || html.includes(`'${page}'`), `${page} navigation missing`);
}

for (const endpoint of [
  '/api/missions', '/api/agents/registry', '/api/tools', '/api/capabilities',
  '/api/skills/registry', '/api/projects', '/api/memory/vault',
  '/api/memory/dejavu', '/api/settings', '/api/sessions',
]) {
  assert(html.includes(endpoint), `cockpit does not consume ${endpoint}`);
}

assert(html.includes('function missionDetail('), 'mission detail is missing');
assert(html.includes('function agentDetail('), 'agent detail is missing');
assert(html.includes('TIMELINE'), 'memory timeline is missing');
assert(html.includes('SEVEN-LAYER SPINE'), 'seven-layer memory view is missing');
assert(html.includes('MACHINE & NATIVE CONTROL'), 'Settings lacks live machine discovery truth');
assert(html.includes('PORTABLE STATE & RECOVERY'), 'Settings lacks portable-state/recovery truth');
assert(html.includes('PERMISSIONS & SOULS'), 'Settings lacks approval and canonical-Soul truth');
assert(html.includes('CREDENTIAL PRIVACY'), 'Settings lacks credential-redaction truth');
assert(html.includes('CONVERSATIONS · CORE'), 'conversation history is not labelled as Core-owned');
assert(html.includes("ev==='provider-failover'"), 'cockpit does not render live provider failover events');
assert(html.includes("ev==='completion-gate'"), 'cockpit does not show withheld completion claims');
assert(html.includes("ev==='completion-ready'"), 'cockpit does not show verified finalization state');
assert(html.includes("d.ok===false||d.status==='partial'"), 'cockpit paints partial missions as complete');
assert(html.includes("ev==='completion-gate'"), 'cockpit does not show withheld completion claims');
assert(html.includes('PROVIDER ROUTE'), 'mission detail does not expose the provider attempt chain');
assert(html.includes('COMPLETION EVIDENCE'), 'mission detail does not expose execution-claim certification');
assert(html.includes("'provider requested'"), 'mission detail does not distinguish requested provider');
assert(html.includes("'provider served'"), 'mission detail does not distinguish serving provider');
assert(!html.includes('THIS BROWSER'), 'browser-local history is still presented as canonical');
assert(!html.includes('localStorage.setItem(K,JSON.stringify(sess))'), 'conversation rows still persist in localStorage');
assert(!html.includes('no wired handler'), 'reachable decorative launcher controls remain');
assert(!html.includes('upload wiring is pending'), 'unwired upload control remains visible');
assert(html.includes('id="jumpLatest"'), 'jump-to-latest control is missing');
assert(html.includes("$('#stage').addEventListener('scroll'"), 'jump-to-latest does not follow the real scroll owner');
assert(html.includes('function messageBubble('), 'copy/edit/quote message actions are missing');
assert(html.includes('function stopGeneration('), 'running responses cannot be stopped');
assert(html.includes('function toggleVoice('), 'voice input control is missing');
assert(html.includes('sessionEpoch'), 'session hydration cannot be cancelled by a newer operator choice');
assert(html.includes('if(epoch!==sessionEpoch)return'), 'startup hydration can overwrite a newly-created mission');
assert(html.includes('c.scrollWidth<=c.clientWidth+2'), 'composer controls collapse even when the rail has room');
assert(!html.includes("$('#log').scrollTop"), 'chat still scrolls the message list instead of the stage');

assert(api.includes("const SESSION_REPOSITORY = require('./lib/session-repository')"));
assert(api.includes("pathname === '/api/sessions'"));
assert(!api.includes('const CHAT_SESSIONS = new Map()'), 'API conversation truth still lives in process memory');
assert(api.includes("pathname === '/api/instance/state'"));
assert(api.includes("pathname === '/api/runtime/lifecycle'"));
assert(api.includes("sseEvent(res, 'completion-gate'"), 'API drops completion-gate events before they reach the cockpit');
assert(api.includes("sseEvent(res, 'completion-held'"), 'API drops fail-closed completion events before they reach the cockpit');
assert(api.includes("sseEvent(res, 'completion-ready'"), 'API drops completion finalization events before they reach the cockpit');
assert(api.includes('status: runStatus'), 'API drops the terminal mission status before it reaches the cockpit');

// ── execution shell: one state source around the composer ──────────────
// The strip, particle heartbeat, steer/queue card, working bubble and sidebar
// pill must all render from the run's SSE stream — and the API must actually
// deliver the events they render from.
assert(html.includes('id="strip"'), 'live activity strip is missing');
assert(html.includes('Keep typing to queue follow-up changes'), 'busy composer does not offer follow-up queuing');
assert(html.includes('CURRENT QUEUED INSTRUCTION'), 'steer/queue card is missing');
assert(html.includes('function heldRowUpdate('), 'gate retries append tombstones instead of one evolving held row');
assert(html.includes("ev==='steer'"), 'cockpit does not render live steer injections');
assert(html.includes("ev==='interrupted'"), 'cockpit does not render graceful pause events');
assert(html.includes("ev==='turn'"), 'cockpit does not track mission-loop turn boundaries');
assert(html.includes('function pauseRun('), 'pause/hold control is missing');
assert(html.includes('function drainQueue('), 'queued follow-ups never run');
assert(html.includes('runAddRow'), 'run activity trail is missing');
assert(html.includes('paintActivePill'), 'sidebar live mission state is missing');
assert(html.includes("fetch(API+'/api/steer'"), 'steer card does not use the canonical /api/steer surface');
assert(html.includes('prefers-reduced-motion'), 'particle heartbeat ignores reduced-motion users');
for (const state of [
  'IDLE', 'QUEUED', 'THINKING', 'PLANNING', 'EXPLORING', 'ROUTING',
  'AGENT_SELECTED', 'PROVIDER_SELECTED', 'TOOL_CALL', 'TOOL_RUNNING',
  'OBSERVING', 'VERIFYING', 'WAITING_APPROVAL', 'STEERED', 'PAUSED',
  'FAILOVER', 'COMPLETION_HELD', 'COMPLETE', 'FAILED', 'CANCELLED',
]) {
  assert(html.includes(`${state}:`), `execution shell state ${state} is missing`);
}
assert(html.includes("ev==='agent-selected'"), 'cockpit drops canonical agent selection');
assert(html.includes("ev==='provider-selected'"), 'cockpit drops resolved provider selection');
assert(html.includes("ev==='plan'"), 'cockpit drops real planning events');
assert(html.includes("ev==='memory'"), 'cockpit drops real memory exploration events');
assert(!html.includes('RUN.thinkText'), 'cockpit exposes a raw hidden-reasoning text surface');
assert(api.includes("pathname === '/api/steer'"), 'priority-steer has no HTTP control surface');
assert(api.includes("sseEvent(res, 'steer'"), 'API drops priority-steer injections before they reach the cockpit');
assert(api.includes("sseEvent(res, 'interrupted'"), 'API drops graceful-pause events before they reach the cockpit');
assert(api.includes("sseEvent(res, 'turn'"), 'API drops turn-boundary events before they reach the cockpit');
assert(api.includes("sseEvent(res, 'agent-selected'"), 'API drops canonical agent selection');
assert(api.includes("sseEvent(res, 'provider-selected'"), 'API drops resolved provider selection');
assert(api.includes("sseEvent(res, 'plan'"), 'API drops plan lifecycle events');
assert(api.includes("sseEvent(res, 'memory'"), 'API drops memory recall lifecycle events');
assert(!api.includes("'reasoning', { delta: rawReasoning"), 'API sends raw hidden reasoning to the cockpit');
assert(api.includes('priority-steer'), 'steer surface bypasses the canonical SPEC-004 channel');
assert(api.includes('PSTEER_SSE.pollInterrupt().pending'), 'a stale pause can assassinate the next mission');
assert(api.includes("'resume'"), 'a set pause can never be released once no run consumes it');

// ── attach surface: every ＋ option does a real thing ───────────────────
assert(html.includes("['file','File'") && html.includes("['screenshot','Screenshot'") &&
  html.includes("['window','Current Window'"), 'composer attach menu lacks file/folder/screenshot/window');
assert(html.includes('function pickLocal(') && html.includes('webkitdirectory'),
  'file/folder attach is decorative — no real picker');
assert(html.includes("'/api/machine/screenshot'") && html.includes("'/api/machine/windows'"),
  'screenshot/window attach call endpoints that do not exist');
assert(html.includes('function attachScreenshot(') && html.includes('function attachWindow('),
  'machine attach handlers are missing');
assert(api.includes("pathname === '/api/machine/screenshot'"), 'no HTTP surface for screen capture');
assert(api.includes("pathname === '/api/machine/windows'"), 'no HTTP surface for the window list');
assert(html.includes('ROLE_SOUL'), 'composer hides which canonical Soul each role resolves to');

// Parse the inline JavaScript so a template-string edit cannot silently ship a
// blank cockpit. Compile EACH inline (src-less) <script> block — cockpit.html
// legitimately has several, and src= tags between them must not poison the span.
const inlineBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
assert(inlineBlocks.length >= 1, 'cockpit.html has no inline scripts to parse');
for (const [i, block] of inlineBlocks.entries()) {
  assert.doesNotThrow(() => new Function(block), `inline script block #${i + 1} fails to parse`);
}

console.log('cockpit runtime truth: OK (7 canonical pages, Core sessions, real details/actions/history, execution shell, script parses)');
