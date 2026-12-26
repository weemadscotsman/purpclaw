'use strict';
/**
 * lib/commands/tool.js — Direct tool execution for the CLI.
 *
 * Usage:
 *   purpclaw tool list                          — list all tools (alias: purpclaw tools)
 *   purpclaw tool run <name> [args JSON]       — invoke a tool directly
 *
 * Execution path:
 *   TOOLS.invoke() in-process → same permission manager cockpit uses
 *   No HTTP round-trip, no server required.
 *
 * Exit codes:
 *   0  = tool returned { ok: true }
 *   1  = tool returned { ok: false } or threw
 *   2  = unknown tool / bad args
 */
const TOOLS = require('../tools');

async function run(args = [], ctx = {}) {
  const sub = (args[0] || '').toLowerCase();
  const json = args.includes('--json');

  // ── list ────────────────────────────────────────────────────────────
  if (sub === 'list' || sub === 'ls' || sub === '') {
    const all = TOOLS.list();
    const builtin = all.filter(t => !t.name.startsWith('mcp__'));
    const mcp = all.filter(t => t.name.startsWith('mcp__'));
    const { C, col } = ctx;
    const c = (x, v) => (col ? col(x, v) : v);
    console.log('');
    console.log(c(C.bold + C.cyan, 'TOOLS — direct execution surface'));
    console.log(c(C.gray, `${all.length} total · ${builtin.length} built-in · ${mcp.length} MCP`));
    console.log('');
    for (const t of all.slice(0, 60)) {
      const name = c(C.green, t.name.padEnd(28));
      const desc = (t.description || '').slice(0, 60).padEnd(60);
      const tag = t.name.startsWith('mcp__') ? c(C.gray, '[MCP]') : '';
      console.log(`  ${name}  ${c(C.gray, desc)}  ${tag}`);
    }
    console.log(c(C.gray, `\n  showing ${Math.min(all.length, 60)} of ${all.length}`));
    console.log('');
    return;
  }

  // ── run ─────────────────────────────────────────────────────────────
  if (sub === 'run') {
    const name = args[1];
    if (!name) {
      console.error('usage: purpclaw tool run <name> [args JSON]');
      process.exitCode = 2;
      return;
    }

    let toolArgs = {};
    const rawArgs = args.slice(2).join(' ');
    if (rawArgs.trim()) {
      try { toolArgs = JSON.parse(rawArgs); }
      catch (e) {
        // Fall back to positional: args are space-separated key=value pairs
        toolArgs = {};
        for (const pair of rawArgs.trim().split(/\s+/)) {
          const eq = pair.indexOf('=');
          if (eq > 0) {
            const k = pair.slice(0, eq);
            let v = pair.slice(eq + 1);
            // Unquote common JSON values
            if (v === 'true') v = true;
            else if (v === 'false') v = false;
            else if (v === 'null') v = null;
            else if (!isNaN(v) && v !== '') v = Number(v);
            toolArgs[k] = v;
          }
        }
      }
    }

    // Permission context — CLI runs at full-system access by default
    const permissionContext = ctx.accessLevel
      ? { permissionProfile: ctx.accessLevel, accessLabel: String(ctx.accessLevel) }
      : { permissionProfile: 'full-system', accessLabel: 'full-system' };

    const result = await TOOLS.invoke(name, toolArgs, permissionContext);

    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.ok) {
        const preview = JSON.stringify(result.content || result.output || result.result || result)
          .slice(0, 500);
        console.log(c(C.green, '✓') + ` ${name} → ${preview}`);
      } else {
        const errMsg = result.error || result.content || 'tool failed';
        console.error(c(C.red, '✗') + ` ${name} error: ${errMsg}`);
      }
    }

    process.exitCode = result.ok ? 0 : 1;
    return result;
  }

  // ── inspect ─────────────────────────────────────────────────────────
  if (sub === 'inspect' || sub === 'info') {
    const name = args[1];
    if (!name) { console.error('usage: purpclaw tool inspect <name>'); process.exitCode = 2; return; }
    const tool = TOOLS.get ? TOOLS.get(name) : null;
    if (!tool) { console.error(`tool not found: ${name}`); process.exitCode = 2; return; }
    console.log(JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }, null, 2));
    return;
  }

  // Unknown subcommand
  console.error(`unknown subcommand: ${sub}`);
  console.error('usage: purpclaw tool list | run <name> [args] | inspect <name>');
  process.exitCode = 2;
}

module.exports = { run };
