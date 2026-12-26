/**
 * lib/routes/registry.js — PURPCLAW Canonical Route Registry
 * ===========================================================
 * Single source of truth for all 121 routes in unified_api.js.
 * Each entry: { method, path, line, type, handler, comment }
 *   type: 'inline'   — single `return sendJson(...)` statement
 *   type: 'block'    — multi-line handler block
 *   type: 'stream'   — SSE / streaming handler
 *
 * Generated 2026-07-07 — run `node scripts/audit-routes.js` to re-extract.
 *
 * Usage:
 *   const { registry, routes, lookup } = require('./lib/routes/registry');
 *   const entry = lookup('GET', '/api/health'); // → { method, path, line, type, ... }
 */
'use strict';

const registry = module.exports;

// ── Route map ────────────────────────────────────────────────────────────────
// Format:  'METHOD /path': { line, type, comment }
// line = first line of the `if (pathname === ...)` statement (1-indexed)

const _map = {
  // ── SSE / Streaming ───────────────────────────────────────────────────────
  'GET /api/stream':         { line: 2849, type: 'stream',  comment: 'SSE event stream' },

  // ── Health / Status ───────────────────────────────────────────────────────
  'GET /api/health':         { line: 2982, type: 'inline',  comment: 'Health check' },
  'GET /api/status':         { line: 3165, type: 'block',   comment: 'Sammy status + uptime' },
  'GET /api/version':        { line: 3054, type: 'inline',  comment: 'Version info (PURPCLAW 7.0 / The Purple King)' },
  'GET /api/whoami':        { line: 3177, type: 'block',   comment: 'Identity + version info' },
  'GET /api/spine/health':   { line: 3188, type: 'block',   comment: 'Cognitive spine health via spine-shim' },
  'GET /api/llm/status':     { line: 3132, type: 'block',   comment: 'LLM provider status' },
  'GET /api/research/status':{ line: 3139, type: 'inline',  comment: 'Research subsystem status' },
  'GET /api/delegation/status':{ line: 3142, type: 'block', comment: 'Delegation subsystem status' },
  'GET /api/omnicode/status':{ line: 3148, type: 'block',   comment: 'OmniCode subsystem status' },
  'GET /api/evolution/status':{ line: 3153, type: 'block',  comment: 'Evolution subsystem status' },
  'GET /api/pipeline/health': { line: 3461, type: 'inline',  comment: 'Pipeline health (inline return sendJson)' },
  'GET /api/pipeline':       { line: 3706, type: 'block',   comment: 'Pipeline status' },
  'GET /api/benchmark/odysseus':{ line: 3158, type: 'block', comment: 'Benchmark status' },

  // ── Cognitive / Events ─────────────────────────────────────────────────────
  'GET /api/cognitive/events':{ line: 3747, type: 'block',   comment: 'Cognitive event stream' },
  'GET /api/pulse':           { line: 3170, type: 'block',   comment: 'Pulse heartbeat' },
  'GET /api/pulse/notifications':{ line: 3193, type: 'block', comment: 'Pulse notifications' },
  'POST /api/pulse/tick':     { line: 3203, type: 'block',   comment: 'Pulse tick' },
  'GET /api/mood':            { line: 3864, type: 'block',   comment: 'Mood state' },
  'POST /api/mood':           { line: 3872, type: 'block',   comment: 'Set mood state' },

  // ── Security ──────────────────────────────────────────────────────────────
  'POST /api/security/scan/full':         { line: 3778, type: 'block', comment: 'Full security scan' },
  'POST /api/security/scan/secrets':      { line: 3788, type: 'block', comment: 'Secret detection scan' },
  'POST /api/security/scan/dependencies': { line: 3798, type: 'block', comment: 'Dependency vulnerability scan' },
  'POST /api/security/scan/emergency':   { line: 3808, type: 'block', comment: 'Emergency security scan' },
  'GET /api/security/status':             { line: 3818, type: 'block', comment: 'Security subsystem status' },
  'GET /api/security/recommendations':   { line: 3825, type: 'block', comment: 'Security recommendations' },
  'POST /api/security/voice/start':      { line: 3833, type: 'block', comment: 'Start voice security mode' },
  'POST /api/security/voice/stop':       { line: 3844, type: 'inline', comment: 'Stop voice security mode' },
  'GET /api/security/info':               { line: 3852, type: 'block', comment: 'Security info' },

  // ── Voice / STT ──────────────────────────────────────────────────────────
  'POST /api/voice/speak':  { line: 3859, type: 'block', comment: 'Text-to-speech via voice coordinator' },
  'POST /api/voice/stop':   { line: 3860, type: 'block', comment: 'Stop speech' },

  // ── Narrator ──────────────────────────────────────────────────────────────
  'GET /api/narrator/types': { line: 2992, type: 'block', comment: 'NARRATOR_EVENT_TYPES catalog' },

  // ── Harvest ────────────────────────────────────────────────────────────────
  'GET /api/harvest/status':  { line: 3000, type: 'block',   comment: 'Harvester subsystem status' },
  'GET /api/harvest/search':  { line: 3007, type: 'block',   comment: 'Harvester search (GET, URL param q)' },
  'POST /api/harvest/scan':   { line: 3085, type: 'block',   comment: 'Harvester scan (POST body)' },
  'POST /api/harvest/extract':{ line: 3094, type: 'block',   comment: 'Harvester extract' },
  'POST /api/harvest/index':  { line: 3103, type: 'block',   comment: 'Harvester index' },
  'POST /api/harvest/search': { line: 3116, type: 'block',   comment: 'Harvester search (POST body)' },
  'GET /api/harvest/stats':   { line: 3124, type: 'block',   comment: 'Harvester stats' },

  // ── Sessions / Memory ──────────────────────────────────────────────────────
  'GET /api/sessions':   { line: 3017, type: 'block', comment: 'List sessions (session-store)' },
  'POST /api/sessions':  { line: 3025, type: 'block', comment: 'Create session' },
  'GET /api/memory':     { line: 3560, type: 'block', comment: 'Memory store read' },
  'POST /api/memory':    { line: 3571, type: 'block', comment: 'Memory store write' },

  // ── Skills / Tasks ────────────────────────────────────────────────────────
  'GET /api/skills':     { line: 3595, type: 'block', comment: 'Skills registry' },
  'GET /api/tasks':      { line: 3603, type: 'inline', comment: 'Task list (inline return sendJson)' },
  'DELETE /api/tasks':   { line: 3612, type: 'block', comment: 'Delete task' },

  // ── Swarm / Orchestration ─────────────────────────────────────────────────
  'GET /api/swarm':           { line: 3620, type: 'block', comment: 'Swarm status' },
  'POST /api/swarm/spawn':    { line: 3629, type: 'block', comment: 'Spawn swarm agent' },
  'POST /api/swarm/events':    { line: 3638, type: 'block', comment: 'Swarm events' },
  'GET /api/divisions':       { line: 3493, type: 'block', comment: 'List all divisions' },
  'POST /api/division/control':{ line: 3481, type: 'block', comment: 'Division control signal' },
  'POST /api/reallocate':      { line: 3501, type: 'block', comment: 'Reallocate division resources' },

  // ── Tower ─────────────────────────────────────────────────────────────────
  'GET /api/tower/status':    { line: 3710, type: 'block', comment: 'Agent tower status' },
  'GET /api/tower/divisions':{ line: 3719, type: 'block', comment: 'Tower divisions' },
  'GET /api/tower/agents':   { line: 3728, type: 'block', comment: 'Tower agent roster' },
  'GET /api/tower/teams':    { line: 3756, type: 'block', comment: 'Tower teams' },
  'POST /api/tower/spawn':   { line: 3757, type: 'block', comment: 'Spawn agent via tower' },
  'POST /api/tower/team':    { line: 3765, type: 'block', comment: 'Create team' },
  'POST /api/tower/connect': { line: 4101, type: 'block', comment: 'Connect to tower' },

  // ── Chat ──────────────────────────────────────────────────────────────────
  'POST /api/chat':      { line: 3790, type: 'block', comment: 'Main chat endpoint (envelope + contract + session-store + events)' },
  'POST /api/chat/swarm':{ line: 3780, type: 'block', comment: 'Swarm chat (llm-provider)' },

  // ── Output / Proof ────────────────────────────────────────────────────────
  'GET /api/output/list':     { line: 3388, type: 'block', comment: 'Output vault list' },
  'POST /api/output/register':{ line: 3397, type: 'inline', comment: 'Register output' },
  'POST /api/output/approve': { line: 3404, type: 'block', comment: 'Approve output' },
  'POST /api/output/archive': { line: 3414, type: 'block', comment: 'Archive output' },
  'GET /api/proof':           { line: 3374, type: 'block', comment: 'Proof ledger read' },
  'POST /api/proof':          { line: 3381, type: 'block', comment: 'Proof ledger write' },

  // ── Pipeline ──────────────────────────────────────────────────────────────
  'GET /api/pipeline/jobs': { line: 3453, type: 'block', comment: 'Pipeline job list' },
  'POST /api/pipeline/start':{ line: 3469, type: 'block', comment: 'Start pipeline' },
  'POST /api/pipeline/stop': { line: 3476, type: 'block', comment: 'Stop pipeline' },

  // ── System / Processes / Disk / Network ────────────────────────────────────
  'GET /api/processes': { line: 3663, type: 'block', comment: 'Process list' },
  'GET /api/disk':      { line: 3671, type: 'block', comment: 'Disk usage' },
  'GET /api/network':   { line: 3679, type: 'block', comment: 'Network status' },
  'GET /api/system':    { line: 3687, type: 'block', comment: 'System info' },
  'GET /api/manifest':  { line: 3696, type: 'block', comment: 'System manifest' },
  'GET /api/stats':     { line: 3710, type: 'block', comment: 'Stats' },   // note: same line as tower/status (duplicate key)
  'GET /api/backends':  { line: 3630, type: 'block', comment: 'List backends' },
  'POST /api/backends': { line: 3640, type: 'block', comment: 'Add backend' },

  // ── Settings / Mood ────────────────────────────────────────────────────────
  'GET /api/settings':  { line: 3609, type: 'inline', comment: 'Get settings' },
  'POST /api/settings': { line: 3618, type: 'block',   comment: 'Update settings' },

  // ── Logs ──────────────────────────────────────────────────────────────────
  'GET /api/logs':    { line: 3214, type: 'inline', comment: 'Get logs' },
  'DELETE /api/logs': { line: 3230, type: 'block',   comment: 'Delete logs' },

  // ── Command / Bridge ──────────────────────────────────────────────────────
  'POST /api/command':  { line: 3248, type: 'block', comment: 'Command endpoint' },
  'POST /api/response': { line: 3265, type: 'block', comment: 'Response endpoint' },
  'GET /api/responses': { line: 3283, type: 'block', comment: 'Responses stream' },
  'POST /api/llm/raw':  { line: 3297, type: 'block', comment: 'Raw LLM call' },
  'GET /api/agents/registry': { line: 3879, type: 'block', comment: 'Agent registry' },
  'POST /api/bridge-event':  { line: 3231, type: 'block', comment: 'Bridge event ingestion' },
  'POST /api/composer/context': { line: 3848, type: 'block', comment: 'Composer context endpoint' },

  // ── Governance / Governor ──────────────────────────────────────────────────
  'GET /api/internal/governor/status': { line: 2983, type: 'block', comment: 'Usage governor status' },

  // ── Ball / Gesture / Interrupt ────────────────────────────────────────────
  'POST /api/gesture':      { line: 3513, type: 'block', comment: 'Gesture signal' },
  'POST /api/ball/broadcast':{ line: 3520, type: 'block', comment: 'Ball broadcast' },
  'POST /api/lcd/monitor':  { line: 3528, type: 'block', comment: 'LCD monitor' },
  'POST /api/interrupt':    { line: 3544, type: 'block', comment: 'Interrupt signal' },

  // ── Mochi ─────────────────────────────────────────────────────────────────
  'GET /api/mochi':   { line: 3056, type: 'block', comment: 'Mochi GET' },
  'POST /api/mochi':  { line: 3065, type: 'block', comment: 'Mochi POST' },

  // ── Obliteratus ────────────────────────────────────────────────────────────
  'GET /api/obliteratus/status':    { line: 2862, type: 'inline', comment: 'Obliteratus status' },
  'POST /api/obliteratus/scan':    { line: 2873, type: 'block',   comment: 'Obliteratus scan' },
  'POST /api/obliteratus/abliterate':{ line: 2898, type: 'block',  comment: 'Obliteratus abiliterate' },
  'POST /api/obliteratus/chat':    { line: 2936, type: 'block',   comment: 'Obliteratus chat' },

  // ── LLM / Plan ─────────────────────────────────────────────────────────────
  'POST /api/llm/plan': { line: 4203, type: 'block', comment: 'LLM planning (llm-provider + code command)' },

  // ── Kimi ──────────────────────────────────────────────────────────────────
  'GET /api/kimi/status':   { line: 4112, type: 'inline', comment: 'Kimi status' },
  'POST /api/kimi/parse':   { line: 4121, type: 'inline', comment: 'Kimi parse' },
  'POST /api/kimi/plan':    { line: 4132, type: 'inline', comment: 'Kimi plan' },
  'POST /api/kimi/spawn':   { line: 4144, type: 'inline', comment: 'Kimi spawn' },
  'POST /api/kimi/team':    { line: 4161, type: 'inline', comment: 'Kimi team' },
  'GET /api/kimi/memory':   { line: 4177, type: 'inline', comment: 'Kimi memory read' },
  'POST /api/kimi/memory':  { line: 4182, type: 'inline', comment: 'Kimi memory write' },

  // ── Shaman ─────────────────────────────────────────────────────────────────
  'GET /api/shaman/status':  { line: 4379, type: 'inline', comment: 'Digital shaman status' },
  'POST /api/shaman/start':  { line: 4385, type: 'inline', comment: 'Start shaman session' },
  'POST /api/shaman/cycle':  { line: 4401, type: 'inline', comment: 'Shaman cycle' },
  'POST /api/shaman/nudge':  { line: 4420, type: 'inline', comment: 'Shaman nudge' },
  'POST /api/shaman/phase':  { line: 4433, type: 'inline', comment: 'Shaman phase' },
  'POST /api/shaman/integrate':{ line: 4446, type: 'inline', comment: 'Shaman integrate' },
  'POST /api/shaman/pause':  { line: 4456, type: 'inline', comment: 'Pause shaman' },
  'POST /api/shaman/resume': { line: 4462, type: 'inline', comment: 'Resume shaman' },
  'POST /api/shaman/end':    { line: 4468, type: 'inline', comment: 'End shaman' },
  'GET /api/shaman/logs':    { line: 4474, type: 'inline', comment: 'Shaman logs' },
  'POST /api/shaman/parallel':{ line: 4489, type: 'inline', comment: 'Shaman parallel (digital_shaman.js + shaman_prompts.js)' },

  // ── Backend management ─────────────────────────────────────────────────────
  'POST /api/backends/switch': { line: 3648, type: 'block', comment: 'Switch active backend' },
  'POST /api/backends/test':   { line: 3656, type: 'block', comment: 'Test backend' },
};

// ── Flat route list ─────────────────────────────────────────────────────────
registry.routes = Object.entries(_map).map(([key, val]) => {
  const [method, path] = key.split(' ');
  return { method, path, ...val };
});

// ── Lookup helper ───────────────────────────────────────────────────────────
/**
 * lookup(method, pathname) → route entry or undefined
 */
registry.lookup = function(method, pathname) {
  return _map[method + ' ' + pathname];
};

// ── Route table (for docs / introspection) ────────────────────────────────────
/**
 * table() → sorted array of all routes with metadata
 */
registry.table = function() {
  return registry.routes.map(r => ({
    method: r.method.padEnd(8),
    path:   r.path,
    type:   r.type,
    line:   r.line,
    comment: r.comment
  }));
};

// ── Count summary ────────────────────────────────────────────────────────────
registry.summary = (() => {
  const byType = {};
  registry.routes.forEach(r => { byType[r.type] = (byType[r.type] || 0) + 1; });
  return {
    total:  registry.routes.length,
    uniquePaths: new Set(registry.routes.map(r => r.path)).size,
    byType,
  };
})();

console.log('[routes] Registry loaded: ' + registry.summary.total + ' routes, ' +
  registry.summary.uniquePaths + ' unique paths, ' +
  JSON.stringify(registry.summary.byType));
