'use strict';
/**
 * lib/commands/ask.js — the open-source coding-agent CLI surface.
 *
 *   purpclaw ask "explain the auth flow"
 *   purpclaw ask --provider ollama --model qwen2.5:3b "write tests"
 *   echo "explain this" | purpclaw ask
 *   purpclaw ask --tui "let's refactor"
 *
 * This is the Claude Code-style entry point. It runs the agent loop,
 * streams tokens, renders tool calls, and exits when done.
 *
 * Slash commands (typed in interactive mode):
 *   /model <name>      — switch model
 *   /provider <name>   — switch provider
 *   /tools             — list available tools
 *   /mcp               — list MCP servers
 *   /clear             — clear conversation history
 *   /help              — show slash commands
 *   /quit              — exit
 */

const fs   = require('fs');
const path = require('path');
const { runAgent, buildSystemPrompt, getAgentTools } = require('../agent-loop');
const TOOLS = require('../tools');
const { renderChunk, renderToolResult, renderDone } = require('../cli/renderer');
const { createStream } = require('../surfaces/cli');
const { unsuccessfulDone } = require('../completion-receipt');

// MCP integration: load servers on startup, wire their tools into
// the ToolRegistry, expose a single mcp() call function.
let _mcp = null;
async function ensureMcp() {
  if (_mcp) return _mcp;
  _mcp = require('../mcp');
  await _mcp.loadServers();
  TOOLS.__registerMcpTools(_mcp.listTools(), (server, tool, args) => _mcp.callMcpTool(server, tool, args));
  return _mcp;
}

// ── Live provider state for /model and /provider (fed from llm-provider + provider_health) ──
function llp() { try { return require('../llm-provider'); } catch { return null; } }
function healthMod() { try { return require('../provider_health'); } catch { return null; } }

function eligibleProvidersSafe() {
  const m = llp();
  if (!m || !m.eligibleProviders) return [];
  try { return m.eligibleProviders(); } catch { return []; }
}

function listProvidersSafe() {
  const m = llp();
  if (!m || !m.listProviders) return [];
  try { return m.listProviders().map(p => p && (p.name || p.id)).filter(Boolean); } catch { return []; }
}

function healthEntry(name) {
  const h = healthMod();
  if (!h || !h.getRegistryStatus) return null;
  try { return h.getRegistryStatus()[name] || null; } catch { return null; }
}

function modelStatus(ctx) {
  const lines = [`current model: ${ctx.model || process.env.LLM_MODEL || 'auto'}`];
  const eligible = eligibleProvidersSafe();
  if (eligible.length) {
    lines.push(`eligible now (${eligible.length}): ${eligible.join(', ')}`);
  } else {
    lines.push('eligible: none detected (no credentials found)');
  }
  const h = healthMod();
  const status = h && h.getRegistryStatus ? h.getRegistryStatus() : {};
  const cooled = Object.entries(status).filter(([, p]) => p.onCooldown);
  if (cooled.length) {
    lines.push('');
    lines.push('on cooldown:');
    for (const [id, p] of cooled) {
      lines.push(`  ${id}: ${p.state} — ${Math.ceil(p.cooldownRemainingMs / 1000)}s left${p.lastError ? ` (${p.lastError})` : ''}`);
    }
  }
  return lines.join('\n');
}

const SLASH_COMMANDS = {
  // ── Orchestrator (WorkflowGraph + GoalMode) — spec §14 ──────────────
  '/workflow': { description: 'orchestrator workflows. usage: /workflow run <id> | resume <runId> [key=value] | list', run: async (args, ctx) => {
    const orch = require('../orchestrator/runtime').getOrchestrator();
    const lease = require('../execution-lease').createExecutionLease({ source: 'SLASH_COMMAND', command: '/workflow ' + args, sessionId: ctx.sessionId || null, action: args.trim().startsWith('resume') ? 'RESUME_WORKFLOW' : 'RUN_WORKFLOW' });
    require('../orchestrator/runtime').registerLease(lease);
    const [sub, ...rest] = args.trim().split(/\s+/);
    if (sub === 'list') return JSON.stringify(orch.listWorkflowRuns(20), null, 2);
    if (sub === 'resume') {
      const [runId, ...kv] = rest;
      const humanInput = Object.fromEntries(kv.map(p => p.split('=')));
      const wf = require('./workflows').get(humanInput._wf || ''); // registry lands later; explicit workflow required
      const res = await orch.resumeWorkflow(wf, runId, humanInput, lease);
      return `workflow ${res.status} — run ${res.runId}`;
    }
    if (sub === 'run') {
      const id = rest[0];
      const wf = require('./workflows').get(id);
      if (!wf) return `unknown workflow "${id}"`;
      const res = await orch.runWorkflow(wf, lease);
      return `workflow ${res.status} — run ${res.runId}\ncontext: ${JSON.stringify(res.context).slice(0, 500)}`;
    }
    return 'usage: /workflow run <id> | resume <runId> key=value... | list';
  } },
  '/goal': { description: 'goal mode. usage: /goal <objective> | /goal cancel <goalId> | /goal status [goalId]', run: async (args, ctx) => {
    const runtime = require('../orchestrator/runtime');
    const orch = runtime.getOrchestrator();
    const trimmed = args.trim();
    if (!trimmed || trimmed.startsWith('status')) {
      const id = trimmed.replace(/^status\s*/, '');
      return id ? JSON.stringify(orch.getGoal(id), null, 2) : JSON.stringify(orch.listGoals(10).map(g => ({ goalId: g.goalId, status: g.status, goal: g.goal })), null, 2);
    }
    if (trimmed.startsWith('cancel')) {
      const goalId = trimmed.slice(6).trim();
      const lease = require('../execution-lease').createExecutionLease({ source: 'SLASH_COMMAND', command: '/goal cancel ' + goalId, sessionId: ctx.sessionId || null, action: 'CANCEL_GOAL' });
      runtime.registerLease(lease);
      const rec = await orch.cancelGoal(goalId, lease);
      return `goal ${goalId} → ${rec.status}`;
    }
    const lease = require('../execution-lease').createExecutionLease({ source: 'SLASH_COMMAND', command: '/goal ' + trimmed, sessionId: ctx.sessionId || null, action: 'START_GOAL' });
    runtime.registerLease(lease);
    const res = await orch.startGoal(trimmed, lease);
    const v = res.verdict || {};
    return `goal ${res.status} (${res.goalId})\n${v.summary || ''}`;
  } },
  '/bigboss':  { description: 'Big Boss meta-commands. usage: /bigboss <cmd> [args]',  run: async (args, ctx) => {
    const bb = require('../commands/bigboss');
    const [cmd, ...rest] = args.trim().split(/\s+/);
    const out = await bb.run(cmd || 'help', rest.join(' '));
    ctx.lastSlashResult = out;
    return out;
  } },
  '/audit':    { description: 'Run-on audit + self-repair. usage: /audit [--report-only|--repair|--continuous] [--scope <sub>]', run: async (args) => {
    const cli = require('../audit/cli/audit-command');
    await cli.run(args.split(/\s+/));
    return `audit done — see agent_work/audit/AUDIT_REPORT.md and CHANGE_REPORT.md`;
  } },
  '/model':    { description: 'switch model. usage: /model <name>  |  /model (shows live provider state)',
    run: (args, ctx) => {
      const name = args.trim();
      if (!name) return modelStatus(ctx);
      ctx.model = name;
      return `model → ${name}`;
    }
  },
  '/provider': { description: 'switch provider. usage: /provider <name>  |  /provider (lists eligible)',
    run: (args, ctx) => {
      const name = args.trim().toLowerCase();
      if (!name) {
        const eligible = eligibleProvidersSafe();
        return `current provider: ${ctx.provider || process.env.LLM_PROVIDER || 'auto'}\neligible now: ${eligible.join(', ')}`;
      }
      const eligible = eligibleProvidersSafe();
      const known = [...new Set([...eligible, ...listProvidersSafe()])];
      if (!known.includes(name)) return `unknown provider: ${name}\n  available: ${known.join(', ')}`;
      const health = healthEntry(name);
      if (health && health.onCooldown) {
        return `provider → ${name} (warning: on cooldown ${Math.ceil(health.cooldownRemainingMs / 1000)}s — ${health.state}; AUTO will glide past it until it recovers)`;
      }
      ctx.provider = name;
      if (!ctx.model) ctx.model = null; // let provider pick default
      return `provider → ${name}`;
    }
  },
  '/tools':    { description: 'list available tools (built-in + MCP)',  run: () => {
    const all = TOOLS.list();
    const builtin = all.filter(t => !t.name.startsWith('mcp__') && !['parseltongue','autotune','stm','godmode'].includes(t.name));
    const mcp = all.filter(t => t.name.startsWith('mcp__'));
    const g0d = all.filter(t => ['parseltongue','autotune','stm','godmode'].includes(t.name));
    const C = (s) => `\x1b[36m${s}\x1b[0m`; const M = (s) => `\x1b[35m${s}\x1b[0m`; const G = (s) => `\x1b[32m${s}\x1b[0m`; const D = (s) => `\x1b[90m${s}\x1b[0m`;
    let out = `${all.length} tools total\n`;
    out += `\n${C('built-in')} (${builtin.length}): ` + builtin.map(t => t.name).join(', ') + '\n';
    if (g0d.length) out += `\n${M('G0DM0D3')} (${g0d.length}): ` + g0d.map(t => t.name).join(', ') + '\n';
    if (mcp.length) out += `\n${G('MCP')} (${mcp.length}): ` + mcp.slice(0, 10).map(t => t.name.replace('mcp__omnicode__', '')).join(', ') + (mcp.length > 10 ? ` ${D('+' + (mcp.length - 10) + ' more')}` : '') + '\n';
    return out;
  } },
  '/mcp':      { description: 'list MCP servers and their tools',       run: async () => {
    try {
      const mcp = require('../mcp');
      await mcp.loadServers();
      const servers = mcp.listServers();
      if (!servers.length) return '  no MCP servers configured.\n  config: .purpclaw/mcp.json or ~/.config/purpclaw/mcp.json\n  format: { "servers": { "<name>": { "command": "...", "args": [...], "env": {...} } } }';
      return servers.map(s => `  \x1b[32m${s.name}\x1b[0m: ${s.toolCount} tools\n    cmd: ${s.command} ${(s.args || []).join(' ')}\n    tools: ${s.tools.join(', ')}`).join('\n');
    } catch { return '  MCP server not available'; }
  } },
  '/agents':   { description: 'list available swarm agents',          run: async () => {
    try {
      const fs = require('fs');
      const path = require('path');
      const dir = path.join(require('path').resolve(__dirname, '..', '..'), 'skills');
      const dirs = fs.readdirSync(dir).filter(d => { try { return fs.statSync(path.join(dir, d)).isDirectory(); } catch { return false; } });
      const divisions = {};
      for (const d of dirs) {
        const am = path.join(dir, d, 'AGENT.md');
        let div = 'UNKNOWN';
        if (fs.existsSync(am)) {
          const c = fs.readFileSync(am, 'utf-8');
          const m = c.match(/division:\s*(\S+)/i);
          if (m) div = m[1].toUpperCase();
        }
        if (!divisions[div]) divisions[div] = [];
        divisions[div].push(d);
      }
      return Object.entries(divisions).map(([div, agents]) =>
        `  \x1b[35m${div}\x1b[0m (${agents.length}): ${agents.slice(0, 8).join(', ')}${agents.length > 8 ? ' +' + (agents.length - 8) : ''}`
      ).join('\n') + `\n  \x1b[90mtotal: ${dirs.length} agents\x1b[0m`;
    } catch { return '  could not read agent index'; }
  } },
  '/clear':    { description: 'clear conversation history',           run: (args, ctx) => { ctx.history.length = 0; return '\x1b[33mhistory cleared\x1b[0m'; } },
  '/quiet':    { description: 'quiet mode — only final answers + tool ticks (default)', run: (args, ctx) => {
    ctx.renderMode = 'quiet';
    return '\x1b[32mrender mode: quiet\x1b[0m  (final answer + tool ticks only)';
  } },
  '/verbose':  { description: 'verbose mode — show compact tool summaries', run: (args, ctx) => {
    ctx.renderMode = 'verbose';
    return '\x1b[32mrender mode: verbose\x1b[0m  (compact tool summaries visible)';
  } },
  '/debug':    { description: 'debug mode — full structured tool events (secrets redacted)', run: (args, ctx) => {
    ctx.renderMode = 'debug';
    return '\x1b[32mrender mode: debug\x1b[0m  (secrets + reasoning still redacted)';
  } },
  '/act':      { description: 'per-bubble action rail. usage: /act <bubbleId> [<n>|<action>]', run: async (args, ctx) => {
    const actCmd = require('./act');
    return await actCmd.run(args, ctx);
  } },
  '/activity': { description: 'toggle foreground activity stream. usage: /activity on|off', run: (args, ctx) => {
    const arg = (args || '').trim().toLowerCase();
    if (arg === 'on') { ctx.activityStream = true; return '\x1b[32mactivity stream: on\x1b[0m'; }
    if (arg === 'off') { ctx.activityStream = false; return '\x1b[33mactivity stream: off\x1b[0m'; }
    return `activity stream: ${ctx.activityStream ? 'on' : 'off'}`;
  } },
  '/logs':     { description: 'show recent background log files', run: () => {
    const fs = require('fs');
    const path = require('path');
    const candidates = [
      path.join(process.cwd(), 'agent_work', 'idle_scheduler.log'),
      path.join(process.cwd(), 'agent_work', 'idle_engine.log'),
      path.join(process.cwd(), 'agent_work', 'agent-loop.log'),
    ];
    const lines = [];
    for (const f of candidates) {
      if (fs.existsSync(f)) {
        const stat = fs.statSync(f);
        const content = fs.readFileSync(f, 'utf-8').split('\n').filter(Boolean).slice(-8).join('\n');
        lines.push(`\x1b[36m${path.basename(f)}\x1b[0m (${stat.size} bytes):\n${content}`);
      }
    }
    return lines.length ? lines.join('\n\n') : '\x1b[33mno log files found\x1b[0m';
  } },
  '/trace':    { description: 'tail logs for a process. usage: /trace <process-id>', run: (args) => {
    const fs = require('fs');
    const path = require('path');
    const pid = (args || '').trim();
    if (!pid) return '\x1b[33musage: /trace <process-id>\x1b[0m';
    // try a few naming conventions
    const candidates = [
      path.join(process.cwd(), 'agent_work', `${pid}.log`),
      path.join(process.cwd(), 'agent_work', 'logs', `${pid}.log`),
    ];
    for (const f of candidates) {
      if (fs.existsSync(f)) {
        const content = fs.readFileSync(f, 'utf-8').split('\n').filter(Boolean).slice(-15).join('\n');
        return `\x1b[36m${path.basename(f)}\x1b[0m (last 15 lines):\n${content}`;
      }
    }
    return `\x1b[33mno log file for "${pid}"\x1b[0m  (tried ${candidates.length} locations)`;
  } },
  '/status':   { description: 'show live status. usage: /status --full', run: (args) => {
    const fs = require('fs');
    const path = require('path');
    const full = /--full/.test(args || '');
    if (!full) {
      return `\x1b[36mpurpclaw status\x1b[0m  use --full for detailed diagnostics\n  default view is quiet. details behind /status --full, /tools, /agents.`;
    }
    const lines = [];
    try {
      const { execSync } = require('child_process');
      const pm2 = execSync('npx pm2 jlist 2>nul', { encoding: 'utf-8', timeout: 5000 });
      const procs = JSON.parse(pm2);
      const online = procs.filter(p => p.pm2_env.status === 'online').length;
      lines.push(`\x1b[36mpm2 services\x1b[0m: ${online}/${procs.length} online`);
      procs.forEach(p => {
        const name = p.name; const st = p.pm2_env.status; const r = p.pm2_env.restart_time || 0;
        const col = st === 'online' ? '\x1b[32m' : '\x1b[31m';
        lines.push(`  ${col}${st.padEnd(8)}\x1b[0m ${name.padEnd(28)} restarts=${r}`);
      });
    } catch (e) { lines.push(`\x1b[33mpm2 unavailable: ${e.message.slice(0,80)}\x1b[0m`); }
    const TOOLS_LIST = TOOLS.list();
    lines.push(`\n\x1b[36mtools\x1b[0m: ${TOOLS_LIST.length} registered`);
    return lines.join('\n');
  } },
  '/save':     { description: 'save session to file. usage: /save <name>  (default: last-session)', run: (args, ctx) => {
    try {
      const name = args.trim() || 'last-session';
      const fs = require('fs');
      const path = require('path');
      const sessionsDir = path.join(require('os').homedir(), '.purpclaw', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const data = JSON.stringify({ history: ctx.history, provider: ctx.provider, model: ctx.model, savedAt: new Date().toISOString() });
      fs.writeFileSync(path.join(sessionsDir, `${name}.json`), data);
      return `session saved as "${name}" (${data.length} bytes)`;
    } catch (e) { return `save failed: ${e.message}`; }
  } },
  '/load':     { description: 'load session from file. usage: /load <name>  (default: last-session)', run: (args, ctx) => {
    try {
      const name = args.trim() || 'last-session';
      const fs = require('fs');
      const path = require('path');
      const file = path.join(require('os').homedir(), '.purpclaw', 'sessions', `${name}.json`);
      if (!fs.existsSync(file)) return `no saved session "${name}"`;
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      ctx.history = data.history || [];
      if (data.provider) ctx.provider = data.provider;
      if (data.model) ctx.model = data.model;
      return `session "${name}" loaded (${(data.history || []).length} messages)`;
    } catch (e) { return `load failed: ${e.message}`; }
  } },
  '/cost':     { description: 'show token / cost usage',              run: (args, ctx) => {
    // Track tokens per session — basic counter
    const t = ctx._tokens || { prompt: 0, completion: 0, calls: 0 };
    return `\x1b[33mtoken usage (this session)\x1b[0m\n  prompt tokens: ${t.prompt}\n  completion: ${t.completion}\n  total: ${t.prompt + t.completion}\n  API calls: ${t.calls}`;
  } },
  '/help':     { description: 'show slash commands',                  run: () => {
    const C = (s) => `\x1b[36m${s}\x1b[0m`; const D = (s) => `\x1b[90m${s}\x1b[0m`;
    const lines = Object.entries(SLASH_COMMANDS).map(([k, v]) => `  ${C(k.padEnd(12))} ${v.description}`);
    const aliases = Object.entries(SLASH_ALIASES).map(([alias, cmd]) => `  ${D(alias.padEnd(12))} (alias for ${cmd})`);
    return `slash commands:\n${lines.join('\n')}\n\nno-slash aliases:\n${aliases.join('\n')}`;
  } },
  '/update':   { description: 'live update: status|check|apply|rollback|auto|channel|reload', run: async (args = []) => {
    const sub = String((Array.isArray(args) ? args[0] : args) || 'status').toLowerCase();
    if (sub === 'reload') {
      // Re-exec THIS REPL into the newest on-disk code (working-tree edits).
      const { spawn } = require('child_process');
      const path = require('path');
      let ver = '?'; try { ver = require(path.resolve(__dirname, '..', '..', 'package.json')).version; } catch {}
      process.stdout.write(`\x1b[36m  reloading REPL into newest code (v${ver})...\x1b[0m\n`);
      const child = spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', cwd: process.cwd() });
      child.on('exit', code => process.exit(code || 0));
      return '';
    }
    // Managed release subcommands → shared UpdateManager (same as CLI `purpclaw update`).
    const { createManager, makeUpdateSlashHandler } = require('../update');
    const lines = [];
    const mgr = createManager({ print: l => lines.push(l) });
    await mgr.init();
    const handler = makeUpdateSlashHandler(mgr, { print: l => lines.push(l) });
    const rest = Array.isArray(args) ? args.join(' ') : String(args || '');
    try { await handler('/update ' + rest); }
    catch (e) { lines.push(`[update] ${e.message}`); }
    return lines.join('\n');
  } },
  '/quit':     { description: 'exit',                                 run: () => { process.exit(0); } },
  '/exit':     { description: 'exit',                                 run: () => { process.exit(0); } },
};
const SLASH_ALIASES = {
  'model': '/model', 'provider': '/provider', 'tools': '/tools',
  'mcp': '/mcp', 'clear': '/clear', 'help': '/help',
  'quit': '/quit', 'exit': '/exit', 'cost': '/cost',
  'save': '/save', 'load': '/load', 'agents': '/agents',
  'update': '/update',
};

function resolveSlashCommand(prompt) {
  if (prompt.startsWith('/')) {
    const [cmd] = prompt.split(/\s+/);
    return SLASH_COMMANDS[cmd] ? cmd : null;
  }
  const [cmd] = prompt.split(/\s+/);
  return SLASH_ALIASES[cmd] || null;
}

/**
 * Print clean startup banner — no API key fragments, no mojibake risk.
 * Full detail available via /status --full or /debug.
 */
function printBanner(opts) {
  const c = (s, color) => `\x1b[${color}m${s}\x1b[0m`;
  const omniCodeStatus = formatOmniCodeStatus();
  // UTF-8 safe: only print ASCII-art box and known-safe text
  console.log('');
  console.log(c('  ╔════════════════════════════════════════════════════════╗', '35'));
  console.log(c('  ║  PurpClaw  ·  AI Workstation                      ║', '35'));
  console.log(c('  ╚════════════════════════════════════════════════════════╝', '35'));
  console.log(`  ${c('provider', '90')}: ${c(opts.provider || 'auto', '36')}`);
  console.log(`  ${c('tools', '90')}:   ${c('ready', '32')}`);
  console.log(`  ${c('OmniCode', '90')}:  ${c(omniCodeStatus, omniCodeStatus.startsWith('connected') ? '32' : '90')}`);
  console.log(`  type ${c('/help', '36')} for commands, ${c('/status --full', '90')} for detail`);
  console.log('');
}

function formatOmniCodeStatus(servers = (() => {
  try { return _mcp && typeof _mcp.listServers === 'function' ? _mcp.listServers() : []; }
  catch { return []; }
})()) {
  const omniCode = servers.find(server => /omnicode/i.test(String(server.name || '')));
  if (omniCode) return `connected (${Number(omniCode.toolCount || 0)} tools)`;
  if (servers.length) return `not connected (${servers.length} other MCP server${servers.length === 1 ? '' : 's'} loaded)`;
  return 'not connected (configure .purpclaw/mcp.json for code tools)';
}

async function runAsk(opts) {
  // Load MCP servers at startup so the tool list reflects them.
  try { await ensureMcp(); } catch (e) { /* MCP unavailable, continue without */ }

  // Only use the env LLM_MODEL when the user didn't explicitly pass
  // --provider. If they did pass --provider, assume they want that
  // provider's default model unless they also pass --model.
  const provider = opts.provider || process.env.LLM_PROVIDER;
  const model    = opts.model    || (opts.provider ? null : process.env.LLM_MODEL);
  const ctx = { provider, model, history: [], maxTurns: opts.maxTurns, turnNumber: 1 };
  printBanner(ctx);

  if (!opts.prompt) {
    // Interactive mode
    try { return await runInteractive(ctx); }
    finally { await shutdownMcpForCommand(); }
  }
  // One-shot mode
  try { return await runOneShot(opts.prompt, ctx); }
  finally { await shutdownMcpForCommand(); }
}

async function shutdownMcpForCommand() {
  const mcp = _mcp;
  _mcp = null;
  try { if (mcp && typeof mcp.shutdown === 'function') await mcp.shutdown(); }
  finally { TOOLS.__registerMcpTools([], null); }
}

async function runOneShot(prompt, ctx, { updateHistory = true } = {}) {
  // Slash commands short-circuit the agent loop. They're fast, local,
  // don't need an LLM. Accept both `/foo` and `foo` (the latter for
  // shells like git-bash that mung a leading slash into a file path).
  const slash = resolveSlashCommand(prompt);
  if (slash) {
    const args = prompt.split(/\s+/).slice(1).join(' ');
    const out = SLASH_COMMANDS[slash].run(args, ctx);
    if (out) console.log(out);
    return 0;
  }
  const debugPath = process.env.PURPCLAW_DEBUG_STREAM
    ? path.join(process.env.PURPCLAW_DEBUG_STREAM, `ask-${Date.now()}.jsonl`)
    : null;

  const stream = createStream({
    mode:      ctx.renderMode || 'quiet',
    isTTY:     process.stdout.isTTY,
    debugPath,
  });

  let incomplete = false;
  for await (const ev of runAgent({ prompt, history: ctx.history, model: ctx.model, provider: ctx.provider, opts: { maxTurns: ctx.maxTurns, turnNumber: ctx.turnNumber ?? 1, historyLength: ctx.history.length, tools: getAgentTools() } })) {
    if (unsuccessfulDone(ev)) incomplete = true;
    const out = stream.step(ev);
    if (out) process.stdout.write(out);
  }

  const tail = stream.finish();
  if (tail) process.stdout.write(tail);

  // Update history for interactive session continuity (P0-2)
  // The model must NOT claim "first message" in later turns.
  if (updateHistory && ctx.history) {
    ctx.history.push({ role: 'user', content: prompt });
    if (tail || (stream.state && stream.state.textBuffer)) {
      ctx.history.push({ role: 'assistant', content: tail || stream.state.textBuffer });
    }
    if (ctx.turnNumber !== undefined) ctx.turnNumber++;
  }

  return incomplete ? 2 : 0;
}

async function runInteractive(ctx) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  console.log('  \x1b[90minteractive mode — type a prompt, or /help for commands\x1b[0m\n');
  while (true) {
    const prompt = await new Promise(resolve => {
      rl.question('\x1b[36mpurp ❯\x1b[0m ', resolve);
    });
    if (!prompt.trim()) continue;
    if (prompt.startsWith('/')) {
      const [cmd, ...args] = prompt.split(/\s+/);
      const handler = SLASH_COMMANDS[cmd];
      if (handler) {
        const out = handler.run(args.join(' '), ctx);
        if (out) console.log(out);
        continue;
      }
      console.log(`\x1b[31m  unknown: ${cmd}  (try /help)\x1b[0m`);
      continue;
    }
    // runOneShot now classifies CHAT vs EXECUTE internally
    await runOneShot(prompt, ctx, { updateHistory: false });
    console.log('');
  }
}

function help() {
  console.log(`
  purpclaw ask — open-source coding-agent CLI

  USAGE:
    purpclaw ask "your prompt here"
    purpclaw ask --provider ollama --model qwen2.5:3b "write tests"
    purpclaw ask --max-turns 20 "long task"
    purpclaw ask                       # interactive mode
    echo "explain this" | purpclaw ask   # pipe mode

  OPTIONS:
    --provider <name>     provider (openai, anthropic, gemini, github-models, codex, codex-oauth, ollama, atomic-chat, ...)
    --model <name>        model name
    --max-turns <n>       explicit operator turn limit (default: no limit)
    --temperature <n>     LLM temperature (default 0.2)
    --no-stream           disable streaming
    --json                output as JSON (for piping)
    --help                this help

  SLASH COMMANDS (in interactive mode):
    /model <name>      /provider <name>   /tools
    /clear             /help              /cost
    /mcp               /quit              /exit

  PROVIDERS (17 total):
    openai, kimi, minimax, groq, deepseek, openrouter, together, mistral,
    ollama, lmstudio, anthropic, gemini, github-models, codex, codex-oauth,
    atomic-chat, custom

  EXAMPLES:
    purpclaw ask "explain the auth flow"
    purpclaw ask --provider ollama "add a readme section"
    purpclaw ask "refactor the spawn patterns" --max-turns 20
`);
}

async function run(args, ctx) {
  if (args.includes('--help') || args.includes('-h')) return help();
  const opts = parseArgs(args);
  if (opts.help) return help();
  return runAsk(opts);
}

function parseArgs(args) {
  const opts = { prompt: null, provider: null, model: null, maxTurns: undefined, help: false, json: false, noStream: false };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--provider') opts.provider = args[++i];
    else if (a === '--model') opts.model = args[++i];
    else if (a === '--max-turns' || a === '--turns') opts.maxTurns = parseInt(args[++i], 10);
    else if (a === '--temperature') opts.temperature = parseFloat(args[++i]);
    else if (a === '--no-stream') opts.noStream = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) { /* ignore unknown */ }
    else positional.push(a);
  }
  if (positional.length) opts.prompt = positional.join(' ').trim();
  // Read from stdin if no prompt and stdin is piped
  if (!opts.prompt && !process.stdin.isTTY) {
    try {
      opts.prompt = require('fs').readFileSync(0, 'utf-8').trim();
    } catch {}
  }
  return opts;
}

module.exports = { run, help, SLASH_COMMANDS, _formatOmniCodeStatus: formatOmniCodeStatus };
