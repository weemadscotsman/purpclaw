'use strict';
/**
 * lib/tools-pc.js — Full PC Control Tools (extended tool surface)
 * ════════════════════════════════════════════════════════════════════
 * PurpClaw as a true AI Workstation OS needs 100+ tools for full
 * computer control. This module adds 60+ new tools beyond the 54
 * already registered in lib/tools/index.js.
 *
 * Tools are registered directly into the ToolRegistry.
 * Import and call `registerAll(registry)` to wire them in.
 *
 * Categories:
 *   PROCESS  — tasklist, taskkill, top, htop
 *   NETWORK  — ping, curl, netstat, dns, portscan, ifconfig, traceroute
 *   SYSTEM   — cpu, memory, disk, uptime, osinfo, env, sensors
 *   FILE     — copy, move, delete, rename, find, du, zip, unzip, chmod, touch, mkdir
 *   PACKAGE  — npm_install, pip_install, brew, apt, choco, winget
 *   SERVICE  — svc_start, svc_stop, svc_restart, svc_status, svc_list
 *   BROWSER  — browser_open, browser_screenshot, browser_click, browser_type
 *   CLIPBOARD— clipboard_read, clipboard_write
 *   AUDIO    — volume, play, record, mute
 *   DISPLAY  — resolution, brightness, wallpaper
 *   POWER    — sleep, shutdown, restart, lock
 *   NOTIFY   — notify, toast
 *   WINDOW   — window_list, window_focus, window_minimize, window_close
 *   REGISTRY — reg_read, reg_write, reg_delete, reg_list
 *   SCHEDULE — cron_add, cron_list, cron_remove
 *   USER     — whoami, users, groups, hosts
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSafe, trackedSpawn } = require('./child-registry');

const PLAT = process.platform;
const IS_WIN = PLAT === 'win32';

// Lazy so a missing playwright only breaks browser tools, not the whole registry.
function BROWSER() { return require('./browser-session'); }

function cmd(c, ...args) {
  // A PowerShell pipeline routed through cmd.exe breaks: cmd consumes the `|`
  // and tries to run the next cmdlet itself ("'Where-Object' is not recognized").
  // Any powershell invocation must reach powershell.exe with the script as ONE
  // argument, so redirect it here rather than at each of the call sites that
  // kept re-introducing the bug.
  if (IS_WIN && /^powershell(\.exe)?$/i.test(c)) {
    const script = args.filter(a => !/^-(c|Command|NoProfile)$/i.test(a)).join(' ');
    return ['powershell.exe', '-NoProfile', '-Command', script];
  }
  return IS_WIN ? ['cmd.exe', '/c', c + ' ' + args.join(' ')] : ['sh', '-c', c + ' ' + args.join(' ')];
}

async function sh(c) {
  const r = await execSafe(c[0], c.slice(1), { timeoutMs: 15000, windowsHide: true });
  return { ok: r.code === 0, output: (r.stdout || r.stderr || '').substring(0, 50000), code: r.code };
}

function registerAll(registry) {
  // ── PROCESS (tasklist, taskkill, top) ──────────────────────────
  registry.register({
    name: 'tasklist', description: 'List all running processes with PID, name, CPU, memory.',
    inputSchema: { type:'object', properties: { filter: { type:'string' } } },
    execute: async (args) => {
      const c = IS_WIN ? cmd('tasklist', '/FO', 'CSV', '/NH', args.filter ? '/FI ' + args.filter : '')
        : ['sh', '-c', 'ps aux --sort=-%cpu | head -30'];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'taskkill', description: 'Kill a process by PID or name. Provide either pid or name (at least one required).',
    // Strict-mode safe: no root-level anyOf (OpenRouter/OpenAI validation rejects
    // non-object keywords beside type:'object'); executor enforces pid-or-name.
    inputSchema: { type:'object', properties: { pid: {type:'number'}, name: {type:'string'} } },
    execute: async (args) => {
      const c = args.pid ? cmd(IS_WIN ? 'taskkill /F /PID '+args.pid : 'kill -9 '+args.pid)
        : cmd(IS_WIN ? 'taskkill /F /IM '+args.name : 'pkill -9 '+args.name);
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'top', description: 'Show real-time system processes (top 20 by CPU).',
    inputSchema: { type:'object', properties: { count: { type:'number', default: 20 } } },
    execute: async (args) => {
      // Spawn powershell.exe DIRECTLY. Routing it through cmd() produced
      // `cmd.exe /c powershell -c Get-Process | Sort-Object ...`, where cmd.exe
      // consumed the pipe and tried to run Sort-Object itself
      // ("'Sort-Object' is not recognized"). The script must reach PowerShell
      // as one argument.
      const c = IS_WIN ? ['powershell.exe', '-NoProfile', '-Command',
          'Get-Process | Sort-Object CPU -Descending | Select-Object -First '+(args.count||20)+' | Format-Table Name,Id,CPU,WorkingSet -AutoSize | Out-String']
        : ['sh', '-c', `ps aux --sort=-%cpu | head -${(args.count||20)+1}`];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });

  // ── NETWORK (ping, curl, netstat, dns, portscan, ifconfig) ────
  registry.register({
    name: 'ping', description: 'Ping a host. Returns latency and packet loss.',
    inputSchema: { type:'object', properties: { host: {type:'string' }, count: { type:'number', default:4 } }, required: ['host'] },
    execute: async (args) => { const c = cmd(IS_WIN ? `ping -n ${args.count||4} ${args.host}` : `ping -c ${args.count||4} ${args.host}`); const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });
  registry.register({
    name: 'netstat', description: 'Show network connections and listening ports.',
    inputSchema: { type:'object', properties: { filter:{type:'string'} } },
    execute: async () => {
      const c = IS_WIN ? cmd('netstat', '-ano') : ['sh', '-c', 'ss -tlnp'];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'dns', description: 'DNS lookup for a hostname.',
    inputSchema: { type:'object', properties: { host: {type:'string'} }, required: ['host'] },
    execute: async (args) => { const c = cmd(IS_WIN ? 'nslookup '+args.host : 'dig +short '+args.host); const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });
  registry.register({
    name: 'ifconfig', description: 'Show network interfaces and IP addresses.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => { const c = cmd(IS_WIN ? 'ipconfig' : 'ifconfig'); const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });
  registry.register({
    name: 'curl', description: 'Make an HTTP request. Returns status, headers, body.',
    inputSchema: { type:'object', properties: { url:{type:'string'}, method:{type:'string',default:'GET'}, headers:{type:'object'}, body:{type:'string'} }, required: ['url'] },
    // Was fake-green: it .bind()'d http.get without ever calling it, then
    // returned a hardcoded {ok:true, content:'HTTP response received',
    // status:200} for ANY url — including dead ones. The agent got no body, so
    // it re-called curl and escalated. Now it performs the request and reports
    // the real status, headers and body.
    execute: async (args) => {
      if (!args?.url) return { ok: false, error: 'curl requires a "url"' };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20000);
      try {
        const res = await fetch(args.url, {
          method: (args.method || 'GET').toUpperCase(),
          headers: args.headers || {},
          body: args.body || undefined,
          signal: ctl.signal,
          redirect: 'follow',
        });
        const body = (await res.text()).slice(0, 100_000);
        const headers = Object.fromEntries(res.headers.entries());
        return {
          ok: res.ok,
          status: res.status,
          content: `HTTP ${res.status} ${res.statusText}\n${JSON.stringify(headers)}\n\n${body}`,
          body, headers, url: res.url,
          ...(res.ok ? {} : { error: `HTTP ${res.status} ${res.statusText}` }),
        };
      } catch (e) {
        return { ok: false, error: e.name === 'AbortError' ? 'request timed out after 20s' : e.message };
      } finally { clearTimeout(timer); }
    },
  });
  registry.register({
    name: 'traceroute', description: 'Trace network route to a host.',
    inputSchema: { type:'object', properties: { host:{type:'string'} }, required: ['host'] },
    execute: async (args) => { const c = cmd(IS_WIN ? `tracert ${args.host}` : `traceroute ${args.host}`); const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });

  // ── SYSTEM (cpu, memory, disk, uptime, osinfo, env) ──────────
  registry.register({
    name: 'cpu', description: 'Show CPU model, cores, load, and usage.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      const cpus = os.cpus();
      const load = os.loadavg();
      const mem = process.memoryUsage();
      return { ok: true, content: JSON.stringify({ model:cpus[0]?.model, cores:cpus.length, load:load, processRSS:mem.rss }) };
    },
  });
  registry.register({
    name: 'memory', description: 'Show total, free, and used memory.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      const total = os.totalmem(), free = os.freemem();
      return { ok: true, content: JSON.stringify({ totalGB:(total/1e9).toFixed(1), freeGB:(free/1e9).toFixed(1), usedGB:((total-free)/1e9).toFixed(1), percentUsed:Math.round((total-free)/total*100) }) };
    },
  });
  registry.register({
    name: 'disk', description: 'Show disk space for each drive.',
    inputSchema: { type:'object', properties: { path:{type:'string',default:'/'} } },
    execute: async () => {
      // wmic is removed on Windows 11 24H2+ — use PowerShell, keep wmic as fallback.
      if (IS_WIN) {
        const ps = await sh(['powershell.exe','-NoProfile','-Command',
          'Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n="UsedGB";e={[math]::Round($_.Used/1GB,1)}},@{n="FreeGB";e={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize | Out-String']);
        if (ps.ok && (ps.output || '').trim()) return { ok: true, content: ps.output };
        const legacy = await sh(cmd('wmic','logicaldisk','get','size,freespace,caption'));
        return { ok: legacy.ok, content: legacy.ok ? legacy.output : 'disk enumeration failed (Get-PSDrive and wmic both unavailable)' };
      }
      const r = await sh(['sh','-c','df -h']); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'uptime', description: 'Show system uptime.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      const u = os.uptime();
      return { ok: true, content: JSON.stringify({ seconds:u, hours:Math.round(u/3600), days:Math.round(u/86400) }) };
    },
  });
  registry.register({
    name: 'osinfo', description: 'Show OS details: platform, arch, hostname, release.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      return { ok: true, content: JSON.stringify({ platform:os.platform(), arch:os.arch(), hostname:os.hostname(), release:os.release(), type:os.type(), cpus:os.cpus().length, memGB:(os.totalmem()/1e9).toFixed(1) }) };
    },
  });
  registry.register({
    name: 'env', description: 'Read or set environment variables. (read-only for safety)',
    inputSchema: { type:'object', properties: { name:{type:'string'} } },
    execute: async (args) => {
      if (args.name) return { ok: true, content: process.env[args.name] || '(not set)' };
      const safe = {}; for(const[k,v] of Object.entries(process.env)) if(!/(key|secret|token|pass)/i.test(k)) safe[k]=v;
      return { ok: true, content: JSON.stringify(safe, null, 2).substring(0, 10000) };
    },
  });
  registry.register({
    name: 'sensors', description: 'System sensors: temperature, fan, battery.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      const c = IS_WIN ? cmd('powershell','-c','Get-WmiObject -Class Win32_PerfFormattedData_Counters_ThermalZoneInformation | Select-Object Name,Temperature | Format-Table')
        : ['sh','-c','sensors 2>/dev/null || echo "sensors not available"'];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });

  // ── FILE OPS (copy, move, delete, rename, find, du, zip, unzip, chmod, touch, mkdir) ─
  function safePath(p) { const r = path.resolve(p || '.'); if (r.includes('..')) throw new Error('Path traversal blocked'); return r; }
  registry.register({
    name: 'copy', description: 'Copy a file. source → destination.',
    inputSchema: { type:'object', properties: { src:{type:'string'}, dst:{type:'string'} }, required: ['src','dst'] },
    execute: async (args) => { fs.copyFileSync(safePath(args.src), safePath(args.dst)); return { ok:true, content: 'copied' }; },
  });
  registry.register({
    name: 'move', description: 'Move/rename a file.',
    inputSchema: { type:'object', properties: { src:{type:'string'}, dst:{type:'string'} }, required: ['src','dst'] },
    execute: async (args) => { fs.renameSync(safePath(args.src), safePath(args.dst)); return { ok:true, content: 'moved' }; },
  });
  registry.register({
    name: 'delete', description: 'Delete a file. Use with caution.',
    inputSchema: { type:'object', properties: { path:{type:'string'} }, required: ['path'] },
    execute: async (args) => { fs.unlinkSync(safePath(args.path)); return { ok:true, content: 'deleted' }; },
  });
  registry.register({
    name: 'find', description: 'Find files by name pattern.',
    inputSchema: { type:'object', properties: { pattern:{type:'string'}, dir:{type:'string',default:'.'} }, required: ['pattern'] },
    execute: async (args) => {
      const c = IS_WIN ? cmd('dir', '/s', '/b', args.pattern) : ['sh','-c',`find ${args.dir||'.'} -name "${args.pattern}" -type f | head -50`];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'du', description: 'Show disk usage for a directory.',
    inputSchema: { type:'object', properties: { path:{type:'string',default:'.'} } },
    execute: async (args) => {
      const c = IS_WIN ? cmd('powershell','-c',`(Get-ChildItem ${args.path||'.'} -Recurse | Measure-Object -Property Length -Sum).Sum / 1MB`) : ['sh','-c',`du -sh ${args.path||'.'}`];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'mkdir', description: 'Create a directory.',
    inputSchema: { type:'object', properties: { path:{type:'string'} }, required: ['path'] },
    execute: async (args) => { fs.mkdirSync(safePath(args.path), {recursive:true}); return { ok:true, content: 'created' }; },
  });
  registry.register({
    name: 'touch', description: 'Create an empty file or update timestamp.',
    inputSchema: { type:'object', properties: { path:{type:'string'} }, required: ['path'] },
    execute: async (args) => { const p=safePath(args.path); try{fs.closeSync(fs.openSync(p,'a'))}catch{fs.writeFileSync(p,'')}; return { ok:true, content: 'touched' }; },
  });
  registry.register({
    name: 'symlink', description: 'Create a symbolic link.',
    inputSchema: { type:'object', properties: { src:{type:'string'}, dst:{type:'string'} }, required: ['src','dst'] },
    execute: async (args) => { fs.symlinkSync(safePath(args.src), safePath(args.dst)); return { ok:true, content: 'linked' }; },
  });
  registry.register({
    name: 'ls', description: 'List directory contents with details.',
    inputSchema: { type:'object', properties: { path:{type:'string',default:'.'}, long:{type:'boolean'} } },
    execute: async (args) => {
      // Windows: go through the fs adapter. `cmd /c dir E:/` parses the forward
      // slash as a switch ("Invalid switch - \"\"") and paths with spaces break
      // unquoted, so the naive dir call failed on every real path. The adapter
      // normalises slashes/quotes and falls back cmd -> PowerShell -> node fs.
      if (IS_WIN) {
        try {
          const { windowsLs } = require('./tools/windows-fs-adapter');
          const r = await windowsLs(args.path || '.');
          return { ok: r.ok, content: r.ok ? r.stdout : (r.stderr || 'listing failed') };
        } catch { /* fall through to the legacy path below */ }
      }
      const c = IS_WIN ? cmd('dir', args.long ? '' : '/b', args.path||'.') : ['sh','-c',`ls ${args.long?'-la':'-1'} ${args.path||'.'} | head -100`];
      const r = await sh(c); return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'tree', description: 'Show directory tree structure.',
    inputSchema: { type:'object', properties: { path:{type:'string',default:'.'}, depth:{type:'number',default:3} } },
    execute: async (args) => { const c = IS_WIN ? cmd('tree',args.path||'.','/A') : ['sh','-c',`find ${args.path||'.'} -maxdepth ${args.depth||3} -type d | sort`]; const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });

  // ── PACKAGE MANAGEMENT ────────────────────────────────────────
  registry.register({
    name: 'npm_install', description: 'Install an npm package.',
    inputSchema: { type:'object', properties: { package:{type:'string'}, global:{type:'boolean'} }, required: ['package'] },
    execute: async (args) => { const c = cmd(`npm install ${args.global?'-g ':''}${args.package}`); const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });
  registry.register({
    name: 'pip_install', description: 'Install a Python package via pip.',
    inputSchema: { type:'object', properties: { package:{type:'string'} }, required: ['package'] },
    execute: async (args) => { const c = cmd(`pip install ${args.package}`); const r = await sh(c); return { ok: r.ok, content: r.output }; },
  });
  registry.register({
    name: 'choco', description: 'Install a Windows package via Chocolatey.',
    inputSchema: { type:'object', properties: { package:{type:'string'}, action:{type:'string',enum:['install','upgrade','uninstall'],default:'install'} }, required: ['package'] },
    execute: async (args) => { if(!IS_WIN) return { ok:false, error:'Windows only' }; const c = cmd(`choco ${args.action||'install'} ${args.package} -y`); const r = await sh(c); return { ok:r.ok, content:r.output }; },
  });

  // ── SERVICE MANAGEMENT ────────────────────────────────────────
  registry.register({
    name: 'svc_list', description: 'List all services (PM2, systemd, or Windows services).',
    inputSchema: { type:'object', properties: {} },
    execute: async () => { const c = cmd(IS_WIN?'sc query state= all':'systemctl list-units --type=service --no-pager'); const r = await sh(c); return { ok:r.ok, content:r.output }; },
  });
  registry.register({
    name: 'svc_start', description: 'Start a service by name.',
    inputSchema: { type:'object', properties: { name:{type:'string'} }, required:['name'] },
    execute: async (args) => { const c = cmd(IS_WIN?`sc start ${args.name}`:`sudo systemctl start ${args.name}`); const r = await sh(c); return { ok:r.ok, content:r.output }; },
  });
  registry.register({
    name: 'svc_stop', description: 'Stop a service by name.',
    inputSchema: { type:'object', properties: { name:{type:'string'} }, required:['name'] },
    execute: async (args) => { const c = cmd(IS_WIN?`sc stop ${args.name}`:`sudo systemctl stop ${args.name}`); const r = await sh(c); return { ok:r.ok, content:r.output }; },
  });
  registry.register({
    name: 'svc_restart', description: 'Restart a service by name.',
    inputSchema: { type:'object', properties: { name:{type:'string'} }, required:['name'] },
    execute: async (args) => { const c = cmd(IS_WIN?`sc stop ${args.name} && sc start ${args.name}`:`sudo systemctl restart ${args.name}`); const r = await sh(c); return { ok:r.ok, content:r.output }; },
  });

  // ── BROWSER CONTROL ───────────────────────────────────────────
  // Every call records an outcome receipt into lib/babysitter/browser-memory
  // so the agent can recall what worked on a site instead of re-guessing.
  const BROWSER_MEMORY = (() => { try { return require('./babysitter/browser-memory'); } catch { return null; } })();
  function record(tool, url, ok, error = null) {
    try { if (BROWSER_MEMORY) BROWSER_MEMORY.recordReceipt({ tool, url, ok, error }); } catch { /* never break a tool over memory */ }
  }
  function lastUrl() {
    try { const r = BROWSER_MEMORY ? BROWSER_MEMORY.recall({ limit: 1 }) : { recipes: [] }; return r.recipes[0]?.url || null; }
    catch { return null; }
  }

  // ── BROWSE CONTROL PLANE (the dispatch gate) ─────────────────────────
  // Every browser tool below runs behind lib/browse-policy.js evaluate().
  // That module is required LAZILY and defensively, never at module load:
  // lib/tools/index.js calls registerAll() inside a bare try/catch, so an
  // eager require that throws would silently drop EVERY pc tool from the
  // registry with no error surfaced anywhere. A policy module that is absent
  // or unloadable degrades to the previous open behaviour — it must never
  // unregister the tools, and it must never crash the registry.
  //
  // browser_memory is deliberately NOT gated: it is the agent's diagnostic
  // channel, and a refused call must still be able to ask why it was refused.
  function browsePolicy() {
    try { return require('./browse-policy'); } catch { return null; }
  }

  /**
   * Gate one browser tool call.
   *
   * @param {string} name     tool name, e.g. 'browser_open'
   * @param {object} args     the tool args as supplied by the caller
   * @param {Function} run    the tool's real body; only called on ALLOW
   * @param {object} context  the registry invoke() context (profile, handles)
   * @returns {Promise<object>} the tool result, or a machine-readable refusal
   */
  async function gate(name, args, run, context = {}) {
    const policy = browsePolicy();
    // No policy module (yet): behave exactly as before this gate existed.
    if (!policy) return run(args, context);

    let verdict = null;
    try {
      // browse-policy.evaluate() is the single authority: it checks the kill
      // switch first, then session affinity, then the host and the tool tier.
      // It is asked here with everything the call actually knows, so a caller
      // that carries a permission profile or a browser handle is judged on it
      // rather than being silently downgraded to the default profile.
      //
      // The kill switch is NOT re-checked here. policy.killSwitch() returns a
      // state OBJECT ({on, reason, engagedAt, engagedBy}), not a boolean, so
      // testing it for truthiness would read `{on:false}` as engaged and deny
      // every call. evaluate() already performs that check correctly.
      const asked = {
        tool: name,
        url: (args && args.url) || null,
        args: args || {},
      };
      if (context && context.permissionProfile) asked.profile = context.permissionProfile;
      if (context && context.browserId) asked.browserId = context.browserId;
      if (context && context.sessionId) asked.sessionId = context.sessionId;
      if (context && context.operatorInitiated === true) asked.operatorInitiated = true;

      verdict = await policy.evaluate(asked);
    } catch (e) {
      // Fail CLOSED: a control plane that cannot answer is not permission to
      // drive the user's browser. Surfaced as a refusal, never as a crash.
      return { ok: false, code: 'POLICY_ERROR', decision: 'DENY', error: `browse policy unavailable: ${e.message}` };
    }

    const v = verdict || {};
    const decision = String(v.decision == null ? '' : v.decision).toUpperCase();
    if (decision === 'ALLOW') return run(args, context);

    // Everything that is not an explicit ALLOW is a refusal: DENY, ASK (an
    // approval nobody resolved), and any unrecognised verdict. An unresolved
    // ASK must not silently proceed, and must not report plain success.
    const reason = v.reason || decision || 'refused by the browse policy';
    const code = v.code || (decision === 'ASK' ? 'APPROVAL_REQUIRED' : 'DENIED');
    return {
      ok: false, code, decision, error: reason, policy: v,
      content: `${code}: ${reason}`,
    };
  }

  /** register() a browser tool with the control-plane gate wrapped around it. */
  function registerBrowser(def) {
    // `context` is the registry's invoke() context (permissionProfile, etc).
    // It is forwarded so the gate judges the call on the profile the caller
    // actually holds; the real body still receives (args, context) unchanged.
    registry.register({ ...def, execute: (args = {}, context = {}) => gate(def.name, args, def.execute, context) });
  }

  registerBrowser({
    // ── BROWSER ─────────────────────────────────────────────────────
    // One persistent, visible browser (lib/browser-session.js) drives all of
    // these. Previously browser_open shelled out to `start`, handing the URL to
    // a separate process, while browser_screenshot built a throwaway headless
    // Chromium — two unrelated browsers, so nothing could act on the page that
    // had just been opened. These names and shapes match what the CLI
    // (packages/tools/browser.js) has always called.
    name: 'browser_open',
    description: 'Open a URL in PurpClaw\'s browser (visible, persistent, stays logged in). Reuses the current tab unless newTab is true. WORKFLOW: open then browser_click (by visible text) or browser_play to start media, then browser_observe to verify. Prefer these named tools over browser_js.',
    inputSchema: { type:'object', properties: { url:{type:'string'}, newTab:{type:'boolean'} }, required:['url'] },
    execute: async (args) => {
      try { const r = await BROWSER().open(args.url, { newTab: !!args.newTab });
        record('browser_open', r.url, true);
        try { if (BROWSER_MEMORY) BROWSER_MEMORY.touchSession({ lastUrl: r.url }); } catch { /* ignore */ }
        return { ok:true, content:`opened ${r.url}${r.title?' — '+r.title:''}`, browserId: BROWSER_MEMORY ? BROWSER_MEMORY.getSession().browserId : undefined }; }
      // The old version returned ok:true unconditionally, so a failed open still
      // reported success and the agent carried on as if the page were up.
      catch(e) { record('browser_open', args.url, false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_screenshot',
    description: 'Screenshot the page currently open in PurpClaw\'s browser. No URL needed.',
    inputSchema: { type:'object', properties: { path:{type:'string'}, fullPage:{type:'boolean'}, url:{type:'string'} } },
    execute: async (args = {}) => {
      try {
        // A url is accepted but optional: navigate first, then capture.
        if (args.url) await BROWSER().open(args.url);
        const r = await BROWSER().screenshot({ path: args.path, fullPage: !!args.fullPage });
        const runtimeFailure = BROWSER().localRuntimeFailure(r);
        if (runtimeFailure) { record('browser_screenshot', r.url || lastUrl(), false, runtimeFailure); return { ok:false, error:runtimeFailure, content:JSON.stringify(r) }; }
        record('browser_screenshot', r.url, true);
        return { ok:true, content:`screenshot saved: ${r.path} (${r.url})`, path:r.path };
      } catch(e) { record('browser_screenshot', args.url || null, false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_get_content',
    description: 'Read the visible text of the page currently open in PurpClaw\'s browser.',
    inputSchema: { type:'object', properties: { max_length:{type:'number'} } },
    execute: async (args = {}) => {
      try { const r = await BROWSER().getContent({ maxLength: args.max_length || 5000 });
        record('browser_get_content', r.url, true);
        return { ok:true, content:`${r.title}\n${r.url}\n\n${r.content}`,
          browserId: BROWSER_MEMORY ? BROWSER_MEMORY.getSession().browserId : undefined }; }
      catch(e) { record('browser_get_content', lastUrl(), false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_click',
    description: 'Click something on the current page by visible text or CSS selector.',
    inputSchema: { type:'object', properties: { target:{type:'string'} }, required:['target'] },
    execute: async (args) => {
      try { const r = await BROWSER().click(args.target);
        record('browser_click', r.url, true);
        return { ok:true, content:`clicked "${r.clicked}" by ${r.by} — now at ${r.url}` }; }
      catch(e) { record('browser_click', lastUrl(), false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_type',
    description: 'Type into the first visible input on the current page. Set submit to press Enter.',
    inputSchema: { type:'object', properties: { text:{type:'string'}, submit:{type:'boolean'}, selector:{type:'string'} }, required:['text'] },
    execute: async (args) => {
      try { const r = await BROWSER().type(args.text, { submit: !!args.submit, selector: args.selector || null });
        record('browser_type', r.url, true);
        return { ok:true, content:`typed "${r.typed}"${r.submitted?' and submitted':''} — now at ${r.url}`,
          browserId: BROWSER_MEMORY ? BROWSER_MEMORY.getSession().browserId : undefined }; }
      catch(e) { record('browser_type', lastUrl(), false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_tabs',
    description: 'List the tabs open in PurpClaw\'s browser.',
    inputSchema: { type:'object', properties: {} },
    execute: async (args = {}) => {
      try { const r = await BROWSER().tabs();
        if (r.running) record('browser_tabs', r.tabs?.[0]?.url || null, true);
        return { ok:true, content: r.running
          ? r.tabs.map(t=>`[${t.index}] ${t.title||'(untitled)'} — ${t.url}`).join('\n') || '(no tabs)'
          : 'browser not running',
          browserId: BROWSER_MEMORY ? BROWSER_MEMORY.getSession().browserId : undefined }; }
      catch(e) { return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_observe',
    description: 'Get structured, machine-readable state of the current page: url, title, interactive elements, focused element, tabs, and media state. Use this to VERIFY what happened instead of guessing from a screenshot you cannot read.',
    inputSchema: { type:'object', properties: {} },
    execute: async (args = {}) => {
      try { const r = await BROWSER().observe();
        const runtimeFailure = BROWSER().localRuntimeFailure(r);
        if (runtimeFailure) { record('browser_observe', null, false, runtimeFailure); return { ok:false, error:runtimeFailure, content:JSON.stringify(r).slice(0, 6000), observation:r }; }
        record('browser_observe', r.url || null, true);
        return { ok:true, content: JSON.stringify(r).slice(0, 6000), observation:r,
          browserId: BROWSER_MEMORY ? BROWSER_MEMORY.getSession().browserId : undefined }; }
      catch(e) { record('browser_observe', lastUrl(), false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_play',
    description: 'Start the video or audio on the current page. Use after opening a media page.',
    inputSchema: { type:'object', properties: {} },
    execute: async (args = {}) => {
      try { const r = await BROWSER().play();
        record('browser_play', r.url || lastUrl(), !!r.played, r.played ? null : r.reason);
        return r.played
          ? { ok:true, content:`playing (${Math.round(r.currentTime||0)}s${r.duration?' of '+Math.round(r.duration)+'s':''}) — ${r.url}` }
          : { ok:false, error:`could not play: ${r.reason}` }; }
      catch(e) { record('browser_play', lastUrl(), false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_js',
    description: 'Evaluate a JavaScript expression on the current page and return its value.',
    inputSchema: { type:'object', properties: { expression:{type:'string'} }, required:['expression'] },
    execute: async (args) => {
      try { const r = await BROWSER().evaluate(args.expression);
        record('browser_js', lastUrl(), true);
        return { ok:true, content: JSON.stringify(r.value).slice(0, 4000) }; }
      catch(e) { record('browser_js', lastUrl(), false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registerBrowser({
    name: 'browser_close',
    description: 'Close PurpClaw\'s browser.',
    inputSchema: { type:'object', properties: {} },
    execute: async (args = {}) => {
      try { const r = await BROWSER().close(); record('browser_close', null, true); return { ok:true, content: r.closed?'browser closed':'browser was not running' }; }
      catch(e) { record('browser_close', null, false, e.message); return { ok:false, error:e.message }; }
    },
  });
  registry.register({
    name: 'browser_memory',
    description: 'Query procedural memory of browser actions: what worked on which sites, success/failure stats, current browser session id, and machine-readable approval state for a tool. Use before retrying a failed browser action.',
    inputSchema: { type:'object', properties: {
      url:{type:'string', description:'filter recipes/stats to this site'},
      tool:{type:'string', description:'filter to a specific browser tool name'},
      approval_for:{type:'string', description:'return approval verdict for this tool name instead of memory'}
    } },
    execute: async (args = {}) => {
      try {
        if (!BROWSER_MEMORY) return { ok:false, error:'browser-memory module unavailable' };
        if (args.approval_for) {
          const v = BROWSER_MEMORY.approvalState(args.approval_for);
          return { ok:true, content: JSON.stringify(v) };
        }
        const mem = BROWSER_MEMORY.recall({ url: args.url, tool: args.tool, limit: 20 });
        const session = BROWSER_MEMORY.getSession();
        return { ok:true, content: JSON.stringify({ session, ...mem }, null, 1).slice(0, 4000) };
      } catch(e) { return { ok:false, error:e.message }; }
    },
  });

  // ── CLIPBOARD ──────────────────────────────────────────────────
  registry.register({
    name: 'clipboard_read', description: 'Read text from clipboard.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => { try { const { execSync } = require('child_process'); const r = execSync(IS_WIN?'powershell Get-Clipboard':'pbpaste',{encoding:'utf8',timeout:3000}); return { ok:true, content: r || '(empty)' }; } catch(e) { return { ok:false, error: e.message }; } },
  });
  registry.register({
    name: 'clipboard_write', description: 'Write text to clipboard.',
    inputSchema: { type:'object', properties: { text:{type:'string'} }, required:['text'] },
    execute: async (args) => { try { const { execSync } = require('child_process'); execSync(IS_WIN?`echo ${args.text}| clip`:`echo "${args.text}" | pbcopy`,{timeout:3000}); return { ok:true, content:'copied to clipboard' }; } catch(e) { return { ok:false, error: e.message }; } },
  });

  // ── AUDIO ─────────────────────────────────────────────────────
  registry.register({
    name: 'volume', description: 'Get or set system volume (0-100).',
    inputSchema: { type:'object', properties: { level:{type:'number'} } },
    execute: async (args = {}) => {
      if (args.level !== undefined) {
        const level = Math.max(0, Math.min(100, Number(args.level)));
        if (!Number.isFinite(level)) return { ok: false, error: 'volume level must be a number from 0 to 100' };
        if (IS_WIN) {
          const driver = require('./control/drivers/windows-pc');
          const operation = { id: `volume-${Date.now()}`, capability: 'audio.set_volume', args: { level } };
          const execution = await driver.execute(operation, {});
          if (execution.status !== 'SUCCESS') return { ok: false, error: execution.error || 'volume change failed' };
          const verification = await driver.verify(operation, execution, {});
          const content = JSON.stringify({
            requested: level,
            observed: verification.observed || null,
            verified: verification.passed === true,
            source: 'windows_pc_native',
          });
          return verification.passed
            ? { ok: true, content }
            : { ok: false, content, error: 'requested volume was not observed' };
        }
        const r = await sh(['sh','-c',`osascript -e "set volume output volume ${level}"`]);
        return { ok: r.ok, content: r.output, error: r.ok ? undefined : 'volume change failed' };
      }
      if (IS_WIN) {
        try {
          const state = await require('./control/drivers/windows-pc').observeAudioState();
          return { ok: true, content: JSON.stringify({ ...state, source: 'windows_pc_native' }) };
        } catch (error) {
          return { ok: false, error: `volume observation failed: ${error.message}` };
        }
      }
      const r = await sh(['sh','-c','osascript -e "output volume of (get volume settings)"']);
      return { ok: r.ok, content: r.output };
    },
  });
  registry.register({
    name: 'play', description: 'Play an audio file.',
    inputSchema: { type:'object', properties: { file:{type:'string'} }, required:['file'] },
    execute: async (args) => { const c = IS_WIN?cmd('powershell','-c',`(New-Object Media.SoundPlayer '${args.file}').PlaySync()`):['sh','-c',`afplay "${args.file}"`]; const r = await sh(c); return { ok:true, content:'played' }; },
  });

  // ── DISPLAY ───────────────────────────────────────────────────
  registry.register({
    name: 'resolution', description: 'Show current screen resolution.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      if (IS_WIN) {
        try {
          const state = await require('./control/drivers/windows-pc').observeDisplayState();
          return { ok: true, content: JSON.stringify({ ...state, source: 'windows_pc_native' }) };
        } catch (error) {
          return { ok: false, error: `display observation failed: ${error.message}` };
        }
      }
      const r = await sh(['sh','-c','system_profiler SPDisplaysDataType | grep Resolution']);
      return { ok: r.ok, content: r.output };
    },
  });

  // ── POWER ─────────────────────────────────────────────────────
  // A model calling `shutdown` by mistake — or a stray test loading the tool
  // registry — must NOT be able to halt the operator's machine. The driver's
  // power.shutdown already returns confirmation_required and never executes; the
  // legacy tool did NOT, and that inconsistency shut a PC down on 2026-08-20.
  // These now REFUSE unless args.confirm === true, log every attempt loudly, and
  // use a cancellable delay with the abort command in the response.
  const guardedPower = (name, action, run) => registry.register({
    name, description: `${action} the computer (requires confirm:true; cancellable).`,
    inputSchema: { type:'object', properties: {
      confirm: { type:'boolean', description: `MUST be true to actually ${action.toLowerCase()}. Without it this is a no-op.` },
      force: { type:'boolean' } } },
    execute: async (args = {}) => {
      const at = new Date().toISOString();
      if (args.confirm !== true) {
        console.warn(`[POWER] ${name} requested WITHOUT confirm at ${at} — refused (no-op).`);
        return { ok:false, code:'CONFIRM_REQUIRED',
          error:`${name} is a host-level power action and will NOT run without confirm:true. `
               +`Re-issue with {"confirm":true} only if the operator explicitly asked to ${action.toLowerCase()} the machine.` };
      }
      console.warn(`[POWER] ${name} CONFIRMED at ${at} — executing.`);
      const r = await sh(run());
      return { ok:r.ok, content:`${action} scheduled (~60s). Cancel with: shutdown /a`, code:r.code };
    },
  });
  guardedPower('shutdown', 'Shutdown', () =>
    IS_WIN ? cmd('shutdown /s /t 60') : ['sh','-c','sudo shutdown -h +1']);
  guardedPower('restart', 'Restart', () =>
    IS_WIN ? cmd('shutdown /r /t 60') : ['sh','-c','sudo shutdown -r +1']);
  registry.register({
    name: 'lock', description: 'Lock the workstation.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => { const c = IS_WIN?cmd('rundll32.exe','user32.dll,LockWorkStation'):['sh','-c','pmset displaysleepnow']; const r = await sh(c); return { ok:true, content:'locked' }; },
  });

  // ── NOTIFICATION ──────────────────────────────────────────────
  registry.register({
    name: 'notify', description: 'Show a desktop notification.',
    inputSchema: { type:'object', properties: { title:{type:'string'}, message:{type:'string'} }, required:['title','message'] },
    execute: async (args) => {
      const c = IS_WIN
        ? cmd('powershell','-c',`[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime] > $null; $template=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $template.GetElementsByTagName('text')[0].AppendChild($template.CreateTextNode('${args.title}')) > $null; $template.GetElementsByTagName('text')[1].AppendChild($template.CreateTextNode('${args.message}')) > $null; $toast=[Windows.UI.Notifications.ToastNotification]::new($template); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('PurpClaw').Show($toast)`)
        : ['sh','-c',`osascript -e 'display notification "${args.message}" with title "${args.title}"'`];
      const r = await sh(c); return { ok:true, content:'notification sent' };
    },
  });

  // ── WINDOW MANAGEMENT ─────────────────────────────────────────
  registry.register({
    name: 'window_list', description: 'List open window titles.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      const c = IS_WIN?cmd('powershell','-c','Get-Process | Where-Object {$_.MainWindowTitle} | Select-Object Id,MainWindowTitle | Format-Table -AutoSize')
        : ['sh','-c','wmctrl -l 2>/dev/null || echo "wmctrl not installed"'];
      const r = await sh(c); return { ok:r.ok, content:r.output };
    },
  });

  // ── USER ──────────────────────────────────────────────────────
  registry.register({
    name: 'whoami', description: 'Show current user and groups.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => { const u = os.userInfo(); return { ok:true, content: JSON.stringify({ username:u.username, homedir:u.homedir, shell:u.shell, uid:u.uid, gid:u.gid }) }; },
  });
  registry.register({
    name: 'hosts', description: 'Read the hosts file.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => { const h = IS_WIN?'C:\\Windows\\System32\\drivers\\etc\\hosts':'/etc/hosts'; const r = fs.readFileSync(h,'utf8').substring(0,5000); return { ok:true, content: r }; },
  });
  registry.register({
    name: 'drives', description: 'List available drives/volumes.',
    inputSchema: { type:'object', properties: {} },
    // wmic was REMOVED in Windows 11 24H2 ("'wmic' is not recognized"), so this
    // tool failed on every modern Windows box. PowerShell Get-PSDrive is the
    // supported replacement; wmic stays only as a last-ditch fallback.
    execute: async () => {
      if (IS_WIN) {
        const ps = await sh(['powershell.exe', '-NoProfile', '-Command',
          'Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n="UsedGB";e={[math]::Round($_.Used/1GB,1)}},@{n="FreeGB";e={[math]::Round($_.Free/1GB,1)}},Root | Format-Table -AutoSize | Out-String']);
        if (ps.ok && (ps.output || '').trim()) return { ok: true, content: ps.output };
        const legacy = await sh(cmd('wmic','logicaldisk','get','caption,volumename,filesystem'));
        return { ok: legacy.ok, content: legacy.ok ? legacy.output : 'drive enumeration failed (Get-PSDrive and wmic both unavailable)' };
      }
      const r = await sh(['sh','-c','df -hT']); return { ok:r.ok, content:r.output };
    },
  });

  // ── QUICK ACCESS ──────────────────────────────────────────────
  registry.register({
    name: 'systeminfo', description: 'Comprehensive system information dump.',
    inputSchema: { type:'object', properties: {} },
    execute: async () => {
      const info = {
        os: { platform:os.platform(), arch:os.arch(), hostname:os.hostname(), release:os.release(), uptime:os.uptime() },
        cpu: { model:os.cpus()[0]?.model, cores:os.cpus().length, load:os.loadavg() },
        memory: { totalGB:(os.totalmem()/1e9).toFixed(1), freeGB:(os.freemem()/1e9).toFixed(1) },
        user: os.userInfo(),
        node: process.version,
        pid: process.pid,
      };
      return { ok:true, content: JSON.stringify(info, null, 2) };
    },
  });
}

module.exports = { registerAll };
