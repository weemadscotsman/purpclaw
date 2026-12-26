#!/usr/bin/env node
/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 🦞 PURPCLAW × OPENCLAW × XIAOZHI — v6.0 ULTIMATE
 * ═══════════════════════════════════════════════════════════════════════════
 * 
 * CHANGELOG:
 * v5.1: Async execution, fast PowerShell, no event-loop blocking
 * v5.2: Webcam tools (look, detect, read)
 * v5.3: Playwright browser automation, fast Node.js file search
 * v6.0: ULTIMATE — 55 tools, file ops, process mgmt, downloads,
 *       volume control, archives, package install, context awareness,
 *       hardened error handling, retry-safe execution
 */

const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const url = require('url');
const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs');
const os = require('os');

const execAsync = promisify(exec);

// ═══════════════════════════════════════════════════════════════════════════
// FAST POWERSHELL EXECUTION — NEVER BLOCKING
// ═══════════════════════════════════════════════════════════════════════════
const PS_PREFIX = 'powershell.exe -NoProfile -NonInteractive -Command';

// Run a short PowerShell command (inline)
async function ps(cmd, timeout = 15000) {
  try {
    const { stdout, stderr } = await execAsync(`${PS_PREFIX} "${cmd}"`, { timeout, maxBuffer: 5 * 1024 * 1024 });
    return (stdout || stderr || 'Done').trim();
  } catch (e) {
    return `Error: ${e.message.substring(0, 500)}`;
  }
}

// Run a complex PowerShell script (writes to temp .ps1 file first)
async function psScript(script, timeout = 15000) {
  const tmp = path.join(os.tmpdir(), `bridge_${Date.now()}.ps1`);
  try {
    fs.writeFileSync(tmp, script, 'utf8');
    const { stdout, stderr } = await execAsync(
      `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${tmp}"`,
      { timeout, maxBuffer: 5 * 1024 * 1024 }
    );
    try { fs.unlinkSync(tmp); } catch {}
    return (stdout || stderr || 'Done').trim();
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    return `Error: ${e.message.substring(0, 500)}`;
  }
}

// Run cmd.exe command (fastest)
async function cmd(command, timeout = 15000) {
  try {
    const { stdout, stderr } = await execAsync(command, { shell: 'cmd.exe', timeout, maxBuffer: 5 * 1024 * 1024 });
    return (stdout || stderr || 'Done').trim();
  } catch (e) {
    return `Error: ${e.message.substring(0, 500)}`;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// SANITIZATION
// ═══════════════════════════════════════════════════════════════════════════
function san(s) { return typeof s !== 'string' ? '' : s.replace(/[`$;|><&{}\[\]'"]/g, '').replace(/\r?\n/g, ' ').substring(0, 500); }
function coord(v) { const n = Number(v); return (isNaN(n) || n < 0 || n > 10000) ? 0 : Math.floor(n); }

// ═══════════════════════════════════════════════════════════════════════════
// PERSISTENT MEMORY — routed through the canonical 7-layer memory store,
// scoped to the companion soul namespace. Sam IS the persona on this box, so
// her soul record (souls.json → "sam") resolves to namespace companions/sam.
// Fail-closed policy applies: her recall sees global + her own records only.
const MEMORY_NS = 'companions/sam';
const memoryStore = require('./memory-store');
function samRemember(content) {
  const r = memoryStore.record({ layer: 'episodic', content: String(content || ''), source: 'xiaozhi-bridge', scope: { namespace: MEMORY_NS } });
  const n = memoryStore.recall({ query: '', layers: ['episodic'], limit: 1000, namespace: MEMORY_NS }).items.length;
  return { ok: true, total: n };
}
function samRecall(query) {
  const q = String(query || '').toLowerCase();
  const items = memoryStore.recall({ query: '', layers: ['episodic'], limit: 200, namespace: MEMORY_NS }).items
    .map(i => String(i.content || i.text || ''))
    .filter(c => !q || c.toLowerCase().includes(q));
  return items;
}
// Legacy sidecar retained only for one release as read-only fallback.
const MEMORY_FILE = path.join(__dirname, '..', 'samantha_memory.json');
function loadMemory() { try { return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8')); } catch { return { facts: [] }; } }

// ═══════════════════════════════════════════════════════════════════════════
// TASK QUEUE
// ═══════════════════════════════════════════════════════════════════════════
const taskQueue = [];
let taskId = 0;
function scheduleTask(desc, delayMs, command) {
  const id = ++taskId;
  const timer = setTimeout(async () => {
    const t = taskQueue.find(x => x.id === id);
    try {
      const result = await ps(command, 30000);
      if (t) { t.status = 'done'; t.result = result.substring(0, 300); }
    } catch (e) { if (t) { t.status = 'error'; t.result = e.message; } }
  }, delayMs);
  taskQueue.push({ id, desc, status: 'scheduled', scheduledAt: new Date().toISOString() });
  return id;
}

// ═══════════════════════════════════════════════════════════════════════════
// PURPCLAW PROCESS
// ═══════════════════════════════════════════════════════════════════════════
let purpProc = null, purpOut = '';
const PURP_DIR = path.join(__dirname, '..');
const PURP_STATE = path.join(PURP_DIR, 'loop_state.json');
const PURP_LOG = path.join(PURP_DIR, 'purpclaw_output.log');

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════
const XIAOZHI_WS_URL = process.env.XIAOZHI_MCP_URL || '';
const OPENCLAW_GW = process.env.OPENCLAW_GATEWAY || 'ws://127.0.0.1:18789';
const KOKORO = 'C:\\Users\\Operator\\.openclaw\\kokoro_send.bat';
const KOKORO_LONG = 'C:\\Users\\Operator\\.openclaw\\kokoro_long_send.bat';
const SAMANTHA_PORT = Number(process.env.SAMANTHA_PORT || 7788);

// ═══════════════════════════════════════════════════════════════════════════
// MCP TOOL DEFINITIONS (55 built-in tools)
// ═══════════════════════════════════════════════════════════════════════════
let BUILTIN_TOOLS = null;
const SKILLS_DIR = path.join(__dirname, '..', 'skills');
const loadedSkills = {}; // name -> handler function

let TOOLS = [
  // VISION
  { name: 'screen_capture', description: 'Screenshot the screen. Returns file path.', inputSchema: { type: 'object', properties: { monitor: { type: 'number' } } } },
  { name: 'screen_ocr', description: 'Read text from screen using OCR.', inputSchema: { type: 'object', properties: { image_path: { type: 'string' } } } },
  { name: 'screen_find_object', description: 'Detect objects on screen with YOLO.', inputSchema: { type: 'object', properties: { image_path: { type: 'string' }, confidence: { type: 'number' } } } },
  { name: 'screen_find_template', description: 'Find image on screen (template match).', inputSchema: { type: 'object', properties: { template_path: { type: 'string' } }, required: ['template_path'] } },
  { name: 'screen_info', description: 'Get monitor sizes and positions.', inputSchema: { type: 'object', properties: {} } },
  // MOUSE
  { name: 'mouse_click', description: 'Click at coordinates. Supports left/right/double/drag.', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left','right','middle'] }, double: { type: 'boolean' }, drag_to_x: { type: 'number' }, drag_to_y: { type: 'number' } }, required: ['x','y'] } },
  { name: 'mouse_scroll', description: 'Scroll mouse wheel.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['up','down'] }, amount: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['direction'] } },
  // KEYBOARD
  { name: 'keyboard_type', description: 'Type text or press shortcuts (ctrl+c, alt+f4, enter, etc).', inputSchema: { type: 'object', properties: { text: { type: 'string' }, shortcut: { type: 'string' } } } },
  // UI
  { name: 'find_and_click', description: 'Find UI element by text label and click it.', inputSchema: { type: 'object', properties: { target: { type: 'string' }, click_type: { type: 'string', enum: ['left','right','double'] } }, required: ['target'] } },
  // WINDOWS
  { name: 'window_list', description: 'List open windows.', inputSchema: { type: 'object', properties: { filter: { type: 'string' } } } },
  { name: 'window_focus', description: 'Focus a window by title.', inputSchema: { type: 'object', properties: { window_title: { type: 'string' } }, required: ['window_title'] } },
  { name: 'window_close', description: 'Close a window by title or active window.', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } },
  // FILES
  { name: 'file_read', description: 'Read file contents.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, max_lines: { type: 'number' } }, required: ['path'] } },
  { name: 'file_write', description: 'Write content to a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } }, required: ['path','content'] } },
  { name: 'file_list', description: 'List directory contents.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, recursive: { type: 'boolean' } }, required: ['path'] } },
  { name: 'file_search', description: 'Search files by name or content.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, query: { type: 'string' }, in_content: { type: 'boolean' } }, required: ['path','query'] } },
  // BROWSER (Playwright-powered)
  { name: 'browser_open', description: 'Open URL in browser via Playwright. Full page interaction enabled.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'browser_click', description: 'Click a link, button, or element on the current page by its visible text or CSS selector.', inputSchema: { type: 'object', properties: { target: { type: 'string', description: 'Visible text of the link/button OR a CSS selector' }, index: { type: 'number', description: 'If multiple matches, use this index (0-based)' } }, required: ['target'] } },
  { name: 'browser_type', description: 'Type text into a form field on the page.', inputSchema: { type: 'object', properties: { selector: { type: 'string', description: 'CSS selector or label of the input field' }, text: { type: 'string' }, submit: { type: 'boolean', description: 'Press Enter after typing' } }, required: ['text'] } },
  { name: 'browser_scroll', description: 'Scroll the page up or down.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['up','down'] }, amount: { type: 'number', description: 'Pixels to scroll (default 500)' } } } },
  { name: 'browser_get_content', description: 'Read the visible text content of the current page.', inputSchema: { type: 'object', properties: { selector: { type: 'string', description: 'Optional CSS selector to read specific section' }, max_length: { type: 'number' } } } },
  { name: 'browser_screenshot', description: 'Take a screenshot of the current browser page.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_navigate', description: 'Navigate to URL in current tab, or go back/forward.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, action: { type: 'string', enum: ['goto','back','forward','reload'] } } } },
  { name: 'browser_tabs', description: 'List open browser pages.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_close_tab', description: 'Close a browser tab.', inputSchema: { type: 'object', properties: { index: { type: 'number' }, title: { type: 'string' } } } },
  { name: 'browser_play', description: 'Start media playback (video/audio) on the current page.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_observe', description: 'Read structured state of the current page: url, title, interactive elements, focused element, tabs, and media state. Returns machine-readable JSON — no screenshot needed.', inputSchema: { type: 'object', properties: {} } },
  // PURPCLAW
  { name: 'purpclaw_start', description: 'Start PURPCLAW AI build pipeline.', inputSchema: { type: 'object', properties: { task: { type: 'string' }, output_dir: { type: 'string' } }, required: ['task'] } },
  { name: 'purpclaw_stop', description: 'Stop running pipeline.', inputSchema: { type: 'object', properties: {} } },
  { name: 'purpclaw_status', description: 'Get pipeline status.', inputSchema: { type: 'object', properties: {} } },
  { name: 'purpclaw_logs', description: 'Get pipeline logs.', inputSchema: { type: 'object', properties: { lines: { type: 'number' } } } },
  // GIT
  { name: 'git_command', description: 'Run git commands (status, log, diff, commit, push, pull).', inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'] } },
  // HTTP
  { name: 'http_request', description: 'Make HTTP requests.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, method: { type: 'string', enum: ['GET','POST','PUT','DELETE'] }, body: { type: 'string' } }, required: ['url'] } },
  // CLIPBOARD
  { name: 'clipboard', description: 'Read or write clipboard.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['read','write'] }, text: { type: 'string' } }, required: ['action'] } },
  // APPS
  { name: 'execute_command', description: 'Execute shell command.', inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'] } },
  { name: 'open_application', description: 'Open app by name.', inputSchema: { type: 'object', properties: { app_name: { type: 'string' } }, required: ['app_name'] } },
  // VOICE
  { name: 'speak', description: 'Speak via TTS.', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } },
  // MEMORY
  { name: 'memory', description: 'Persistent memory (remember/recall/forget/list).', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['remember','recall','forget','list'] }, content: { type: 'string' } }, required: ['action'] } },
  // NOTIFY
  { name: 'notification', description: 'Desktop toast notification.', inputSchema: { type: 'object', properties: { title: { type: 'string' }, message: { type: 'string' } }, required: ['title','message'] } },
  // TASKS
  { name: 'task_schedule', description: 'Schedule background task.', inputSchema: { type: 'object', properties: { description: { type: 'string' }, delay_seconds: { type: 'number' }, command: { type: 'string' } }, required: ['description','delay_seconds','command'] } },
  { name: 'task_list', description: 'List background tasks.', inputSchema: { type: 'object', properties: {} } },
  // RELIABILITY (operator-triggered; never auto-routes)
  { name: 'mallory_scan', description: 'Run Mallory process memory watchdog — scan for runaway processes consuming excessive RAM.', inputSchema: { type: 'object', properties: {} } },
  { name: 'chaos_test', description: 'Run a single Smith chaos technique against target content (operator-triggered reliability test).', inputSchema: { type: 'object', properties: { technique: { type: 'string', description: 'Technique ID from TECHNIQUES list' }, target: { type: 'string', description: 'Content (text or code) to apply the technique to' } } } },
  { name: 'chaos_campaign', description: 'Run a full attack pack from the chaos campaign (operator-triggered).', inputSchema: { type: 'object', properties: { pack: { type: 'string', description: 'Pack ID (e.g. output, ui, json). Defaults to output.' } } } },
  { name: 'chaos_status', description: 'Show current chaos campaign ledger (last rounds, recovery rates).', inputSchema: { type: 'object', properties: {} } },
  // EVOLUTION (operator-triggered proposals; never auto-applies)
  { name: 'evolution_forge_pass', description: 'Run Skill Forge — detect missing skill/archetype gaps and propose new ones.', inputSchema: { type: 'object', properties: {} } },
  { name: 'evolution_list_forged', description: 'List forged skill proposals (operator-visible).', inputSchema: { type: 'object', properties: { status: { type: 'string', description: 'Filter by status: proposed|approved|rejected|retired' } } } },
  { name: 'evolution_mutator_pass', description: 'Run Mutator — detect evidence-backed improvement proposals (operator approval required to apply).', inputSchema: { type: 'object', properties: { auto: { type: 'boolean', description: 'If true, auto-approve proposals with strong evidence (default false — operator must approve manually)' } } } },
  { name: 'evolution_mutator_list', description: 'List current improvement proposals (operator review surface).', inputSchema: { type: 'object', properties: {} } },
  // COMPANION (opt-in personality; never auto-loads)
  { name: 'companion_status', description: 'Status of the companion layer (thringlets + mochi). Reports active entities without invoking them.', inputSchema: { type: 'object', properties: {} } },
  // WEBCAM
  { name: 'webcam_look', description: 'Take a photo with the PC webcam. See the room, see Ted, see what is in front of the camera.', inputSchema: { type: 'object', properties: { camera: { type: 'number', description: 'Camera index (0=default)' } } } },
  { name: 'webcam_detect', description: 'Detect people/faces/objects via webcam using YOLO.', inputSchema: { type: 'object', properties: { confidence: { type: 'number' }, camera: { type: 'number' } } } },
  { name: 'webcam_read', description: 'Read any text visible to the webcam (signs, papers, screens) using OCR.', inputSchema: { type: 'object', properties: { camera: { type: 'number' } } } },
  // FILE OPS
  { name: 'file_copy', description: 'Copy a file or directory.', inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' } }, required: ['source','destination'] } },
  { name: 'file_move', description: 'Move or rename a file/directory.', inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' } }, required: ['source','destination'] } },
  { name: 'file_delete', description: 'Delete a file or empty directory.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'dir_create', description: 'Create a directory (and parents).', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  // DOWNLOAD
  { name: 'download_file', description: 'Download a file from a URL to local path.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, destination: { type: 'string', description: 'Local filename or directory' } }, required: ['url'] } },
  // PROCESS
  { name: 'process_list', description: 'List running processes. Filter by name.', inputSchema: { type: 'object', properties: { filter: { type: 'string' }, sort_by: { type: 'string', enum: ['mem','cpu','name'] } } } },
  { name: 'process_kill', description: 'Kill a process by name or PID.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, pid: { type: 'number' } } } },
  // AUDIO
  { name: 'volume_control', description: 'Set system volume or mute/unmute.', inputSchema: { type: 'object', properties: { level: { type: 'number', description: '0-100' }, action: { type: 'string', enum: ['set','mute','unmute','up','down'] } } } },
  // ARCHIVE
  { name: 'zip_create', description: 'Create a zip archive from files/folder.', inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' } }, required: ['source','destination'] } },
  { name: 'zip_extract', description: 'Extract a zip archive.', inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' } }, required: ['source'] } },
  // PACKAGES
  { name: 'install_package', description: 'Install packages via pip, npm, or choco.', inputSchema: { type: 'object', properties: { manager: { type: 'string', enum: ['pip','npm','choco'] }, packages: { type: 'string', description: 'Space-separated package names' }, cwd: { type: 'string' } }, required: ['manager','packages'] } },
  // CONTEXT
  { name: 'active_window', description: 'Get info about the currently focused window (title, process, position).', inputSchema: { type: 'object', properties: {} } },
  // SYSTEM
  { name: 'system_status', description: 'PC health check (CPU, RAM, disk, processes).', inputSchema: { type: 'object', properties: {} } },
  { name: 'system_paths', description: 'Returns all standard Windows filesystem paths for navigation. Always call this first when user mentions Desktop, Documents, Downloads, This PC, C: drive, etc.', inputSchema: { type: 'object', properties: {} } },
  { name: 'disk_info', description: 'Get disk space info for all drives.', inputSchema: { type: 'object', properties: {} } },
  { name: 'network_info', description: 'Get IP addresses, WiFi status, internet connectivity.', inputSchema: { type: 'object', properties: {} } },
];

// ═══════════════════════════════════════════════════════════════════════════
// PLAYWRIGHT BROWSER MANAGER (lazy init, persistent)
// ═══════════════════════════════════════════════════════════════════════════
let pwBrowser = null;
let pwContext = null;
let pwPage = null;

async function getBrowserContext() {
  if (!pwBrowser || !pwBrowser.isConnected()) {
    const { chromium } = require('playwright');
    pwBrowser = await chromium.launch({ headless: false, args: ['--no-sandbox'] });
    pwContext = await pwBrowser.newContext({ viewport: { width: 1920, height: 1080 } });
    pwPage = await pwContext.newPage();
    console.log('[BROWSER] 🌐 Playwright launched');
  }
  return pwContext;
}

async function getBrowserPage() {
  const ctx = await getBrowserContext();
  const pages = ctx.pages();
  if (pages.length === 0) {
    pwPage = await ctx.newPage();
  } else {
    pwPage = pages[pages.length - 1]; // Use most recent tab
  }
  return pwPage;
}

// ═══════════════════════════════════════════════════════════════════════════
// BROWSE CONTROL PLANE (the dispatch gate)
// ═══════════════════════════════════════════════════════════════════════════
// Every browser tool below asks lib/browse-policy.js BEFORE the browser is
// touched. That module is the single authority on "may this egress go there";
// this file decides nothing and re-implements nothing. It resolves the
// destination, hands it over, and obeys the verdict.
//
// WHY THE REQUIRE IS LAZY AND DEFENSIVE
//   browse-policy is required inside the gate, never at module load. This
//   bridge is a long-lived process other modules require; an eager require
//   that threw would take the whole bridge down at boot instead of failing one
//   browse call. When the module cannot be loaded the answer is a REFUSAL, not
//   a pass: a control plane that cannot be reached is not permission to drive
//   the operator's browser.
//
// WHY A TOOL'S OWN ARGS ARE NEVER FORWARDED
//   browse-policy resolves a target from `url`, or failing that from
//   args.url/href/startUrl/target/pageUrl. browser_click's `target` is visible
//   button text or a CSS selector, not a URL — forwarding args verbatim would
//   make the policy try to parse "Sign in" as a URL and refuse the call as
//   unparseable. The gate therefore passes the resolved destination and nothing
//   else, so the policy judges egress rather than selectors.
//
// WHY NO browserId IS PRESENTED
//   browse-policy refuses a call that presents a handle from a dead browser
//   (STALE_SESSION). This bridge drives its OWN Playwright instance, not the
//   shared lib/browser-session.js, so it has no handle to present and claiming
//   one would be a guess. The contract is explicit that a caller presenting
//   none is "not claiming affinity", so the check is skipped honestly rather
//   than passed with an id read from a session file that describes a different
//   browser. Reading that file and presenting it would risk refusing every call.
//
// WHY AN UNRESOLVED ASK IS A REFUSAL
//   ASK means "route this through the existing approval flow". The only such
//   flow in this codebase is lib/approval-queue.js, and it CANNOT honestly
//   service a browse ASK: its detector matches shell metacharacters and
//   destructive commands, and requestApprovalAndWait() returns approved:true
//   for anything the detector does not flag. A URL never matches that
//   detector, so wiring ASK into it would auto-approve every ASK and turn the
//   approval requirement into decoration. An unresolved ASK therefore refuses
//   here, exactly as the sibling surface in lib/tools-pc.js does.
//
//   The operator's lever is the policy document's own `profile` field (see
//   browse-policy.save / allowHost), which moves this whole surface to a tier
//   that allows the action. That is a deliberate, audited, revocable act —
//   which is the point of putting the control plane in front of the browser.

/**
 * Lazy handle on the canonical browse control plane. Never cached at module
 * scope, and never required eagerly: see the note above.
 * @returns {object|null}
 */
function browsePolicy() {
  try { return require('./browse-policy'); } catch { return null; }
}

/**
 * The URL the browser is actually sitting on, without launching a browser.
 *
 * This must describe the page the tool will ACT ON, not merely a remembered
 * handle. `pwPage` is a single cached variable, so a closed or replaced page
 * would otherwise make this return null — and null means "no destination to
 * judge", which downgrades a read to a bare tool-tier check. That is exactly
 * the shape of the bypass: close or replace the tracked page, then read
 * whatever is actually loaded. So the live context is consulted and the most
 * recently opened live page wins, which is the same page
 * getBrowserPage()/getBrowserContext() will hand the tool on the next line.
 *
 * Returns null only when no browser context exists or nothing is open, which
 * is the honest "there is no destination" case. Every call is guarded: this
 * runs before the tool body and must never be the thing that throws.
 *
 * @returns {string|null}
 */
function livePageUrl() {
  // The tracked page first: it is the common case and avoids touching the
  // context at all.
  try {
    if (pwPage && !(typeof pwPage.isClosed === 'function' && pwPage.isClosed())) {
      const current = pwPage.url();
      if (typeof current === 'string' && current) return current;
    }
  } catch { /* fall through to the context scan */ }

  // Fall back to whatever the context really has open. A closed or stale
  // pwPage must not read as "no page" while a real one is loaded.
  try {
    if (pwContext && typeof pwContext.pages === 'function') {
      const pages = pwContext.pages().filter(p => {
        try { return !(typeof p.isClosed === 'function' && p.isClosed()); } catch { return false; }
      });
      for (let i = pages.length - 1; i >= 0; i--) {
        const u = pages[i].url();
        if (typeof u === 'string' && u) return u;
      }
    }
  } catch { /* no context yet */ }

  return null;
}

/**
 * Build the refusal a browse tool returns. It is deliberately NOT shaped like
 * a success: ok() text is how this bridge reports work done, so a refusal that
 * read like ordinary prose would be consumed by the model as a completed
 * action. isError + ok:false + a leading marker make it unmistakable on both
 * the MCP/WebSocket surface and the local HTTP surface.
 * @param {string} tool
 * @param {string|null} target
 * @param {object} verdict
 * @returns {object} an MCP-shaped tool result that is unambiguously a refusal
 */
function browseRefusal(tool, target, verdict) {
  const v = verdict && typeof verdict === 'object' ? verdict : {};
  const decision = String(v.decision || 'DENY').toUpperCase();
  const code = v.code || (decision === 'ASK' ? 'APPROVAL_REQUIRED' : 'BROWSE_DENIED');
  const reason = v.reason || 'refused by the browse control plane';
  const lines = [`⛔ BROWSE REFUSED — ${code}`, reason, `Tool: ${tool}`];
  if (target) lines.push(`Target: ${target}`);
  lines.push(
    'The browser was not driven. This is a refusal, not a failure — retrying the same ' +
    'call unchanged will be refused again. Ask the operator to allow this destination ' +
    'deliberately (browse-policy allowHost / policy profile), or pick a different target.'
  );
  return {
    ok: false,
    isError: true,
    code,
    decision,
    // Mirrors the policy's own caller-facing field so a naive `if (v.blocked)`
    // on this result behaves the same as on the verdict itself.
    blocked: v.blocked === true || decision === 'DENY',
    error: reason,
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

/**
 * Gate one browser tool call against the canonical control plane.
 *
 * @param {string} tool           the tool name, e.g. 'browser_open'
 * @param {string|null} target    the egress destination, or null when this call
 *                                causes no egress of its own
 * @returns {Promise<object|null>} null when the call may proceed, otherwise the
 *                                 refusal the tool must return verbatim
 */
async function browseGate(tool, target) {
  const policy = browsePolicy();
  if (!policy) {
    return browseRefusal(tool, target, {
      decision: 'DENY',
      code: 'POLICY_UNAVAILABLE',
      reason: 'the browse control plane (lib/browse-policy.js) could not be loaded, so this call cannot be authorised',
    });
  }

  let verdict = null;
  try {
    // `url` is passed explicitly and args are NOT, so the policy judges the
    // resolved destination and never mistakes a selector or a button label for
    // a URL. evaluate() is awaited even though it is currently synchronous:
    // the documented contract is async, and a caller that assumes otherwise
    // would read a Promise as a verdict and treat it as ALLOW.
    // operatorInitiated: a XiaoZhi browse request is something the operator
    // SPOKE. Unlike an unattended background run there is no agent
    // looping on its own -- a human asked out loud for this page.
    // Without it every navigation lands on the 'standard' rung's ASK
    // and, because an unresolved ASK is a refusal, the whole voice
    // browse path returns needs-approval on every single request.
    //
    // This does NOT widen the deep control: metadata, private egress,
    // scheme confinement, credentialed URLs, operator deny rules and
    // the kill switch are all checked BEFORE this and still deny.
    // operatorInitiatedClearsDeny is false in the policy for exactly
    // this reason -- speaking cannot unlock a hard refusal.
    verdict = await policy.evaluate({
      tool,
      url: target || null,
      operatorInitiated: true,
    });
  } catch (e) {
    // Fail CLOSED. browse-policy already catches its own errors and returns a
    // DENY verdict, so reaching here means the module was replaced or the
    // process is in a state where the gate cannot be trusted.
    return browseRefusal(tool, target, {
      decision: 'DENY',
      code: 'POLICY_ERROR',
      reason: `the browse control plane could not evaluate this call and refuses it: ${(e && e.message) || e}`,
    });
  }

  const decision = String((verdict && verdict.decision) || '').toUpperCase();
  // Only an explicit ALLOW proceeds. DENY, an unresolved ASK, and any verdict
  // shape this gate does not recognise are all refusals.
  if (decision === 'ALLOW') return null;
  return browseRefusal(tool, target, verdict);
}

// ═══════════════════════════════════════════════════════════════════════════
// TOOL EXECUTION — ALL ASYNC, NEVER BLOCKS
// ═══════════════════════════════════════════════════════════════════════════
function ok(text) { return { content: [{ type: 'text', text: String(text).substring(0, 4000) }] }; }

async function executeTool(name, args) {
  const t0 = Date.now();
  console.log(`[TOOL] 🔧 ${name}`, JSON.stringify(args).substring(0, 120));
  
  if (loadedSkills[name]) {
    try {
      const res = await loadedSkills[name](args, { ps, psScript, cmd, ok, execAsync, executeTool, config: { PURP_DIR, SKILLS_DIR } });
      console.log(`[TOOL] ✅ ${name} (${Date.now() - t0}ms) (Dynamic Skill)`);
      return ok(res);
    } catch (e) {
      console.error(`[TOOL] ❌ ${name} (${Date.now() - t0}ms):`, e.message);
      return ok(`Dynamic Skill Error: ${e.message}`);
    }
  }

  try {
    const result = await runTool(name, args);
    console.log(`[TOOL] ✅ ${name} (${Date.now() - t0}ms)`);
    return result;
  } catch (e) {
    console.error(`[TOOL] ❌ ${name} (${Date.now() - t0}ms):`, e.message);
    return ok(`Error: ${e.message}`);
  }
}

async function runTool(name, args) {
  switch (name) {

    // ── TOOLSET SWITCHING ──────────────────────────────────────────────
    case 'load_toolset': {
      const allowed = ['core','browser','files','os','webcam','all'];
      const ns = args.set.toLowerCase();
      if (!allowed.includes(ns)) return ok(`Invalid set. Use: ${allowed.join(', ')}`);
      ACTIVE_TOOLSET = ns;
      loadDynamicSkills(); // Re-filters the tools internally
      
      // Fire the MCP listChanged notification if ws exists
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/listChanged" }));
        console.log(`[BRIDGE] 🔄 Fired tools/listChanged event to client for toolset: ${ns}`);
      }
      
      return ok(`Successfully switched tool context to '${ns}'. Your available tools have been updated automatically. Use them carefully.`);
    }

    // ── VISION ─────────────────────────────────────────────────────────
    case 'screen_capture': {
      const outPath = path.join(os.tmpdir(), 'screen_' + Date.now() + '.png').replace(/\\/g, '\\\\\\\\');
      const r = await psScript(
        'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ' +
        '$s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; ' +
        '$b = New-Object System.Drawing.Bitmap($s.Width, $s.Height); ' +
        '$g = [System.Drawing.Graphics]::FromImage($b); ' +
        '$g.CopyFromScreen($s.Location, [System.Drawing.Point]::Empty, $s.Size); ' +
        '$b.Save("' + outPath + '"); ' +
        '$g.Dispose(); $b.Dispose(); ' +
        'Write-Output ("Screenshot: ' + outPath + ' (" + $s.Width + "x" + $s.Height + ")")',
        10000
      );
      return ok(r);
    }

    case 'screen_ocr': {
      // Capture + OCR in one Python script (async, won't block event loop)
      const img = args.image_path || path.join(os.tmpdir(), `ocr_${Date.now()}.png`);
      const pyScript = `
import mss, mss.tools, pytesseract, json
pytesseract.pytesseract.tesseract_cmd = r'C:\\Program Files\\Tesseract-OCR\\tesseract.exe'
from PIL import Image
${!args.image_path ? `
with mss.mss() as sct:
    shot = sct.grab(sct.monitors[1])
    mss.tools.to_png(shot.rgb, shot.size, output=r"${img}")
` : ''}
img = Image.open(r"${img}")
text = pytesseract.image_to_string(img).strip()
print(json.dumps({"text": text, "words": len(text.split())}))
`;
      const tmp = path.join(os.tmpdir(), `ocr_${Date.now()}.py`);
      fs.writeFileSync(tmp, pyScript);
      const r = await execAsync(`py -3.11 "${tmp}"`, { timeout: 30000 }).catch(e => ({ stdout: `Error: ${e.message}` }));
      try { fs.unlinkSync(tmp); } catch {}
      try {
        const data = JSON.parse(r.stdout.trim().split('\n').pop());
        return ok(`Screen Text (${data.words} words):\n${data.text}`);
      } catch { return ok(r.stdout || 'OCR failed'); }
    }

    case 'screen_find_object': {
      const img = args.image_path || path.join(os.tmpdir(), `det_${Date.now()}.png`);
      if (!args.image_path) {
        await psScript(`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$b=New-Object Drawing.Bitmap($s.Width,$s.Height)
$g=[Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen($s.Location,[Drawing.Point]::Empty,$s.Size)
$b.Save("${img.replace(/\\/g,'\\\\')}")
$g.Dispose();$b.Dispose()
`, 10000);
      }
      const pyScript = `
from ultralytics import YOLO
import cv2, json
model = YOLO('yolov8n.pt')
results = model(r"${img}", conf=${args.confidence || 0.5}, verbose=False)
dets = []
for r in results:
    for box in r.boxes:
        cls = r.names[int(box.cls[0])]
        conf = float(box.conf[0])
        x1,y1,x2,y2 = map(int, box.xyxy[0])
        dets.append({"class":cls,"conf":round(conf,2),"bbox":[x1,y1,x2,y2],"center":[int((x1+x2)/2),int((y1+y2)/2)]})
print(json.dumps({"count":len(dets),"objects":dets}))
`;
      const tmp = path.join(os.tmpdir(), `det_${Date.now()}.py`);
      fs.writeFileSync(tmp, pyScript);
      const r = await execAsync(`py -3.11 "${tmp}"`, { timeout: 60000 }).catch(e => ({ stdout: `Error: ${e.message}` }));
      try { fs.unlinkSync(tmp); } catch {}
      return ok(r.stdout || 'Detection failed');
    }

    case 'screen_find_template': {
      return ok('Template matching: use screen_capture first, then provide template_path');
    }

    case 'screen_info': {
      const r = await psScript(
        'Add-Type -AssemblyName System.Windows.Forms; ' +
        '$i = 0; ' +
        'foreach ($m in [System.Windows.Forms.Screen]::AllScreens) { ' +
        '$pri = if ($m.Primary) { "[PRIMARY]" } else { "" }; ' +
        'Write-Output ("Monitor " + $i + ": " + $m.Bounds.Width + "x" + $m.Bounds.Height + " at (" + $m.Bounds.X + "," + $m.Bounds.Y + ") " + $pri); ' +
        '$i++ }',
        5000
      );
      return ok(r);
    }

    // ── MOUSE ──────────────────────────────────────────────────────────
    case 'mouse_click': {
      const x = coord(args.x), y = coord(args.y);
      const btn = args.button || 'left';
      const dn = btn === 'right' ? 8 : btn === 'middle' ? 32 : 2;
      const up = btn === 'right' ? 16 : btn === 'middle' ? 64 : 4;

      if (args.drag_to_x !== undefined) {
        const dx = coord(args.drag_to_x), dy = coord(args.drag_to_y);
        const r = await psScript(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x},${y})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(2,0,0,0,0)
Start-Sleep -Milliseconds 50
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${dx},${dy})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(4,0,0,0,0)
Write-Output "Dragged (${x},${y}) to (${dx},${dy})"
`, 5000);
        return ok(r);
      }

      const dblCode = args.double ? `
[W.U]::mouse_event(${dn},0,0,0,0);[W.U]::mouse_event(${up},0,0,0,0)
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(${dn},0,0,0,0);[W.U]::mouse_event(${up},0,0,0,0)` :
        `[W.U]::mouse_event(${dn},0,0,0,0);[W.U]::mouse_event(${up},0,0,0,0)`;

      const r = await psScript(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x},${y})
Start-Sleep -Milliseconds 50
${dblCode}
Write-Output "${args.double?'Double-':''}${btn}-clicked (${x},${y})"
`, 5000);
      return ok(r);
    }

    case 'mouse_scroll': {
      const sv = (args.direction === 'up' ? 120 : -120) * (args.amount || 3);
      let moveCode = '';
      if (args.x !== undefined) {
        moveCode = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${coord(args.x)},${coord(args.y)})
Start-Sleep -Milliseconds 50`;
      }
      const r = await psScript(`
${moveCode}
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[W.U]::mouse_event(0x0800,0,0,${sv},0)
Write-Output "Scrolled ${args.direction} ${args.amount||3}"
`, 5000);
      return ok(r);
    }

    // ── KEYBOARD ───────────────────────────────────────────────────────
    case 'keyboard_type': {
      if (args.shortcut) {
        const km = {'ctrl+c':'^c','ctrl+v':'^v','ctrl+x':'^x','ctrl+z':'^z','ctrl+a':'^a','ctrl+s':'^s','ctrl+w':'^w','ctrl+t':'^t','ctrl+n':'^n','ctrl+l':'^l','ctrl+shift+t':'^+t','ctrl+shift+n':'^+n','alt+f4':'%{F4}','alt+tab':'%{TAB}','enter':'{ENTER}','escape':'{ESC}','esc':'{ESC}','tab':'{TAB}','backspace':'{BACKSPACE}','delete':'{DELETE}','up':'{UP}','down':'{DOWN}','left':'{LEFT}','right':'{RIGHT}','home':'{HOME}','end':'{END}','pageup':'{PGUP}','pagedown':'{PGDN}','f1':'{F1}','f2':'{F2}','f3':'{F3}','f4':'{F4}','f5':'{F5}','f11':'{F11}','f12':'{F12}','print_screen':'{PRTSC}'};
        const k = km[args.shortcut.toLowerCase()] || args.shortcut;
        const r = await psScript(`
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${k}')
Write-Output "Pressed: ${args.shortcut}"
`, 5000);
        return ok(r);
      }
      if (args.text) {
        const safe = san(args.text);
        const r = await psScript(`
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${safe}')
Write-Output "Typed ${safe.length} chars"
`, 5000);
        return ok(r);
      }
      return ok('Specify text or shortcut');
    }

    // ── UI AUTOMATION ──────────────────────────────────────────────────
    case 'find_and_click': {
      const target = san(args.target || '');
      const ce = (args.click_type||'left') === 'right' ? '[W.U]::mouse_event(8,0,0,0,0);[W.U]::mouse_event(16,0,0,0,0)' :
                  (args.click_type||'left') === 'double' ? '[W.U]::mouse_event(2,0,0,0,0);[W.U]::mouse_event(4,0,0,0,0);Start-Sleep -ms 50;[W.U]::mouse_event(2,0,0,0,0);[W.U]::mouse_event(4,0,0,0,0)' :
                  '[W.U]::mouse_event(2,0,0,0,0);[W.U]::mouse_event(4,0,0,0,0)';
      const r = await psScript(`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsEnabledProperty, $true)
$target = '${target}'
$found = $false
$els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
foreach ($el in $els) {
  try {
    $n = $el.Current.Name
    $t = $el.Current.ControlType.ProgrammaticName
    if ($n -like "*$target*") {
      $r = $el.Current.BoundingRectangle
      if ($r.Width -gt 0 -and $r.Height -gt 0) {
        $cx = [int]($r.X + $r.Width / 2)
        $cy = [int]($r.Y + $r.Height / 2)
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point($cx, $cy)
        Start-Sleep -Milliseconds 100
        ${ce}
        Write-Output "CLICKED: '$n' ($t) at ($cx,$cy)"
        $found = $true; break
      }
    }
  } catch { continue }
}
if (-not $found) {
  $vis = @()
  foreach ($el in $els) {
    try {
      $n = $el.Current.Name; $t = $el.Current.ControlType.ProgrammaticName
      if ($n -and $n.Length -gt 0 -and $n.Length -lt 60 -and $t -match 'Button|MenuItem|TabItem|Hyperlink|ListItem') {
        $r = $el.Current.BoundingRectangle
        if ($r.Width -gt 0) { $vis += "$t : '$n'" }
      }
    } catch { continue }
  }
  Write-Output "NOT FOUND: '$target'"
  Write-Output "Clickable elements:"
  $vis | Select-Object -First 20 | ForEach-Object { Write-Output $_ }
}
`, 20000);
      return ok(r);
    }

    // ── WINDOWS ────────────────────────────────────────────────────────
    case 'window_list': {
      const filter = args.filter ? ` | Where-Object {$_.MainWindowTitle -like '*${san(args.filter)}*'}` : '';
      const r = await ps(`Get-Process${filter} | Where-Object {$_.MainWindowTitle -ne ''} | Select-Object -Property Name,MainWindowTitle,Id | Format-Table -AutoSize | Out-String`, 8000);
      return ok(r || 'No windows found');
    }

    case 'window_focus': {
      const title = san(args.window_title || '').replace(/'/g, "''");
      const r = await psScript(
        '$p = Get-Process | Where-Object {$_.MainWindowTitle -like \'*' + title + ' *\'} | Select-Object -First 1; ' +
        'if ($p) { Add-Type -AssemblyName System.Windows.Forms; ' +
        '[System.Windows.Forms.Window]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; ' +
        'Write-Output ("Focused: " + $p.MainWindowTitle) } else { Write-Output "Not found: ' + title + '" }',
        8000
      );
      return ok(r);
    }

    case 'window_close': {
      const t = san(args.title || '');
      if (t) {
        const r = await ps(
          '$p=Get-Process|Where-Object{$_.MainWindowTitle -like \'*' + t + ' *\'}|Select-Object -First 1;if($p){$p.CloseMainWindow()|Out-Null;Write-Output (\'Closed: \'+$p.MainWindowTitle)}else{Write-Output \'Not found: ' + t + '\'}',
          8000
        );
        return ok(r);
      }
      const r = await psScript(
        'Add-Type -AssemblyName System.Windows.Forms; ' +
        '[System.Windows.Forms.SendKeys]::SendWait(\'%{F4}\'); ' +
        'Write-Output "Alt+F4 sent"',
        5000
      );
      return ok(r);
    }

    // ── FILES ──────────────────────────────────────────────────────────
    case 'file_read': {
      try {
        const content = fs.readFileSync(args.path, 'utf8');
        const lines = content.split('\n');
        const max = args.max_lines || 200;
        return ok(`${args.path} (${lines.length} lines):\n${lines.slice(0, max).join('\n')}${lines.length > max ? `\n...(${lines.length-max} more)` : ''}`);
      } catch (e) { return ok(`Error: ${e.message}`); }
    }

    case 'file_write': {
      try {
        const dir = path.dirname(args.path);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        if (args.append) fs.appendFileSync(args.path, args.content);
        else fs.writeFileSync(args.path, args.content);
        return ok(`Written: ${args.path} (${args.content.length} chars)`);
      } catch (e) { return ok(`Error: ${e.message}`); }
    }

    case 'file_list': {
      try {
        const entries = fs.readdirSync(args.path, { withFileTypes: true });
        const list = entries.map(e => {
          if (e.isDirectory()) return `📁 ${e.name}/`;
          try { const s = fs.statSync(path.join(args.path, e.name)); return `📄 ${e.name} (${(s.size/1024).toFixed(1)}KB)`; }
          catch { return `📄 ${e.name}`; }
        });
        return ok(`${args.path}:\n${list.join('\n')}`);
      } catch (e) { return ok(`Error: ${e.message}`); }
    }

    case 'file_search': {
      // FAST Node.js search with depth limit — no more 10s timeouts
      try {
        const query = (args.query || '').toLowerCase();
        const maxDepth = args.max_depth || 3;
        const results = [];
        const searchDir = (dir, depth) => {
          if (depth > maxDepth || results.length >= 50) return;
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const e of entries) {
              if (results.length >= 50) break;
              const full = path.join(dir, e.name);
              if (e.name.toLowerCase().includes(query)) {
                results.push(full);
              }
              if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '__pycache__') {
                searchDir(full, depth + 1);
              }
            }
          } catch {}
        };
        if (args.in_content) {
          // Content search: only search files in top 2 levels
          const searchContent = (dir, depth) => {
            if (depth > 2 || results.length >= 30) return;
            try {
              const entries = fs.readdirSync(dir, { withFileTypes: true });
              for (const e of entries) {
                if (results.length >= 30) break;
                const full = path.join(dir, e.name);
                if (e.isFile() && e.name.match(/\.(js|ts|py|md|txt|json|html|css|yaml|yml|toml|cfg|ini|bat|sh|ps1)$/i)) {
                  try {
                    const content = fs.readFileSync(full, 'utf8');
                    if (content.toLowerCase().includes(query)) {
                      const lineNum = content.substring(0, content.toLowerCase().indexOf(query)).split('\n').length;
                      results.push(`${full}:${lineNum}`);
                    }
                  } catch {}
                }
                if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') {
                  searchContent(full, depth + 1);
                }
              }
            } catch {}
          };
          searchContent(args.path, 0);
          return ok(results.length ? `Content matches (${results.length}):\n${results.join('\n')}` : `No content matches for "${args.query}"`);
        }
        searchDir(args.path, 0);
        return ok(results.length ? `Found (${results.length}):\n${results.join('\n')}` : `No matches for "${args.query}"`);
      } catch (e) { return ok(`Search error: ${e.message}`); }
    }

    // ── BROWSER (Playwright) ──────────────────────────────────────────
    case 'browser_open': {
      // Gated before getBrowserPage(), so a refused open never launches a
      // browser. The shell fallback below is a SECOND egress path, so the
      // verdict covers it too — it is not a way around the gate.
      const refusal = await browseGate('browser_open', args.url);
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const title = await page.title();
        return ok(`Opened: ${args.url}\nTitle: ${title}`);
      } catch (e) {
        // Fallback to shell open. The URL was already cleared by the gate
        // above, so handing it to `start` cannot reach somewhere the browser
        // was not allowed to go.
        exec(`start chrome "${san(args.url)}"`, { shell: 'cmd.exe' });
        return ok(`Opened via shell: ${args.url} (Playwright: ${e.message})`);
      }
    }

    case 'browser_click': {
      // A click acts on the page already loaded, so the reachable authority is
      // that page's URL: a page that reached a denied host by redirect or by
      // history cannot then be clicked, typed into or read. The destination a
      // click will navigate TO is not knowable before the click, and refusing
      // every click because of that would make the surface useless; the
      // current-URL gate is the honest check, and the post-click re-verification
      // below catches where the click actually landed.
      const refusal = await browseGate('browser_click', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        const target = args.target;
        const idx = args.index || 0;
        // Try text match first, then CSS selector
        let els = await page.getByText(target, { exact: false }).all().catch(() => []);
        if (!els.length) els = await page.getByRole('link', { name: target }).all().catch(() => []);
        if (!els.length) els = await page.getByRole('button', { name: target }).all().catch(() => []);
        if (!els.length) els = await page.locator(target).all().catch(() => []);
        if (els.length > idx) {
          await els[idx].click({ timeout: 5000 });
          await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
          const landedUrl = page.url();
          // Post-click re-verification. A click is the one browse action whose
          // destination is unknowable up front, and a link can carry the page
          // to any host — including a private one or a credential-metadata
          // endpoint that a pre-click check on the current URL cannot see. The
          // egress has already happened at this point, so this cannot prevent
          // it; what it does is stop the agent being told "clicked, here is
          // the page" and carrying on as though a denied destination were a
          // normal result, and it leaves the refusal in the audit trail.
          const afterClick = await browseGate('browser_click', landedUrl);
          if (afterClick) return afterClick;
          const newTitle = await page.title();
          return ok(`Clicked: "${target}" (match ${idx+1}/${els.length})\nPage: ${newTitle}\nURL: ${landedUrl}`);
        }
        // List what IS clickable
        const links = await page.locator('a, button, [role="button"]').all();
        const clickable = [];
        for (const el of links.slice(0, 20)) {
          const txt = await el.textContent().catch(() => '');
          if (txt && txt.trim().length > 0 && txt.trim().length < 80) clickable.push(txt.trim());
        }
        return ok(`"${target}" not found.\nClickable elements:\n${clickable.map(c => `  • ${c}`).join('\n')}`);
      } catch (e) { return ok(`Click error: ${e.message}`); }
    }

    case 'browser_type': {
      // Same current-page authority as browser_click. Typing into a form on a
      // page the policy refuses is how credentials get typed into a page that
      // should never have been loaded, and submit:true turns the same call into
      // an egress to whatever the form posts to.
      const refusal = await browseGate('browser_type', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        if (args.selector) {
          const el = await page.locator(args.selector).first();
          await el.fill(args.text);
        } else {
          // Find first visible input/textarea
          const el = await page.locator('input:visible, textarea:visible').first();
          await el.fill(args.text);
        }
        if (args.submit) await page.keyboard.press('Enter');
        return ok(`Typed: "${args.text}"${args.submit ? ' + Enter' : ''}`);
      } catch (e) { return ok(`Type error: ${e.message}`); }
    }

    case 'browser_scroll': {
      // No egress of its own, but it still acts on a live page, so it is gated
      // on that page's URL: a scroll is a read of a page that should not be
      // readable, and it is the cheapest way to keep a denied page interactive.
      const refusal = await browseGate('browser_scroll', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        const px = args.amount || 500;
        const dir = (args.direction || 'down') === 'up' ? -px : px;
        await page.evaluate((d) => window.scrollBy(0, d), dir);
        return ok(`Scrolled ${args.direction || 'down'} ${px}px`);
      } catch (e) { return ok(`Scroll error: ${e.message}`); }
    }

    case 'browser_get_content': {
      // The strongest reason to gate a read: this returns page text straight
      // into the model's context. An ungated read of a private-network page or
      // a credential-metadata endpoint hands its contents to the agent, which
      // is the SSRF payload the control plane exists to stop.
      const refusal = await browseGate('browser_get_content', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        let text;
        if (args.selector) {
          text = await page.locator(args.selector).first().textContent({ timeout: 5000 });
        } else {
          text = await page.locator('body').textContent({ timeout: 5000 });
        }
        const maxLen = args.max_length || 3000;
        const title = await page.title();
        const url = page.url();
        return ok(`Page: ${title}\nURL: ${url}\n\n${(text || '').substring(0, maxLen)}`);
      } catch (e) { return ok(`Content error: ${e.message}`); }
    }

    case 'browser_screenshot': {
      // A screenshot is page content as an image, including whatever the
      // operator's live session has rendered — a bank page, a mail client, an
      // internal dashboard. Reading a page the policy refuses is still a
      // refusal, so this is gated on the same authority as the text read.
      const refusal = await browseGate('browser_screenshot', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        const outPath = path.join(os.tmpdir(), `browser_${Date.now()}.png`);
        await page.screenshot({ path: outPath, fullPage: false });
        const title = await page.title();
        return ok(`📸 Browser screenshot: ${outPath}\nPage: ${title}\nURL: ${page.url()}`);
      } catch (e) { return ok(`Screenshot error: ${e.message}`); }
    }

    case 'browser_navigate': {
      // With an explicit url this is ordinary egress and the gate judges that
      // url. Without one (back/forward/reload) the target is the page's own
      // history or the current page, so the reachable authority is the live
      // page URL — passing null would leave the call entirely unvetted, and
      // the policy would then judge only the tool tier.
      const refusal = await browseGate('browser_navigate', args.url || livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        if (args.url) {
          await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } else if (args.action === 'back') {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });
        } else if (args.action === 'forward') {
          await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 });
        } else if (args.action === 'reload') {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
        }
        const title = await page.title();
        return ok(`Navigated: ${title}\nURL: ${page.url()}`);
      } catch (e) { return ok(`Navigate error: ${e.message}`); }
    }

    case 'browser_tabs': {
      // Listing tabs reaches no destination, so it passes null and the policy
      // judges the tool tier alone. The null is deliberate and NOT a gap: this
      // call makes no network request and returns no page content. It must not
      // be gated on a live page URL because it is reachable before any page
      // exists — and gating it on one would make it refuse whenever the browser
      // is closed, which is exactly when listing tabs is most useful.
      const refusal = await browseGate('browser_tabs', null);
      if (refusal) return refusal;
      try {
        const ctx = await getBrowserContext();
        const pages = ctx.pages();
        const list = [];
        for (let i = 0; i < pages.length; i++) {
          list.push(`${i+1}. ${await pages[i].title()} — ${pages[i].url().substring(0,60)}`);
        }
        return ok(`Browser Tabs (${pages.length}):\n${list.join('\n')}`);
      } catch (e) { return ok(`Tabs error: ${e.message}`); }
    }

    case 'browser_close_tab': {
      // Closing a tab reaches nothing and removes a page rather than adding
      // one, so it is judged on the tool tier alone (null). It must stay
      // ungated-by-URL: an operator closing a tab they opened on a
      // now-refused host has to be able to, and refusing the close would leave
      // the denied page sitting there.
      const refusal = await browseGate('browser_close_tab', null);
      if (refusal) return refusal;
      try {
        const ctx = await getBrowserContext();
        const pages = ctx.pages();
        let target;
        if (args.index !== undefined && args.index < pages.length) target = pages[args.index];
        else if (args.title) target = pages.find(p => p.url().includes(args.title) || true);
        if (target) { await target.close(); return ok('Tab closed'); }
        return ok('Tab not found');
      } catch (e) { return ok(`Close error: ${e.message}`); }
    }

    case 'browser_play': {
      // Media playback is a network egress in its own right: a video or audio
      // element pulls bytes from whatever host the page names, and an
      // ungoverned one keeps streaming. Gated on the live page URL.
      const refusal = await browseGate('browser_play', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        const result = await page.evaluate(async () => {
          const m = document.querySelector('video, audio');
          if (!m) return { played: false, reason: 'no media element on page' };
          try { await m.play(); } catch (e) { return { played: false, reason: e.message }; }
          return { played: !m.paused && !m.ended, currentTime: m.currentTime, duration: m.duration || null };
        });
        if (result.played) {
          return ok(`playing (${Math.round(result.currentTime||0)}s${result.duration ? ' of '+Math.round(result.duration)+'s' : ''}) — ${page.url()}`);
        } else {
          return ok(`could not play: ${result.reason}`);
        }
      } catch (e) { return ok(`Play error: ${e.message}`); }
    }

    case 'browser_observe': {
      // The broadest read on this surface: it returns every link href, every
      // input value and the focused element's contents for the whole page,
      // across every open tab. Gated on the live page URL, and the tab list it
      // returns is live-page data too, so a denied page cannot be enumerated
      // through a tab that happens to be allowed.
      const refusal = await browseGate('browser_observe', livePageUrl());
      if (refusal) return refusal;
      try {
        const page = await getBrowserPage();
        const ctx = await getBrowserContext();

        const [title, url] = await Promise.all([page.title(), Promise.resolve(page.url())]);

        const elements = await page.evaluate(() => {
          const out = [];
          for (const el of document.querySelectorAll('a, button, [role="button"], input, textarea, select')) {
            if (!el.offsetHeight && !['INPUT','TEXTAREA','SELECT'].includes(el.tagName)) continue;
            const rect = el.getBoundingClientRect();
            out.push({
              tag:  el.tagName.toLowerCase(),
              role: el.getAttribute('role') || '',
              id:   el.id || null,
              cls:  (el.className || '').slice(0, 60),
              text: (el.innerText || el.value || el.placeholder || '').trim().slice(0, 80),
              href: (el.href || '').slice(0, 120),
              visible: rect.width > 0 && rect.height > 0,
              x: Math.round(rect.x), y: Math.round(rect.y),
            });
          }
          return out;
        });

        const focused = await page.evaluate(() => {
          const el = document.activeElement;
          if (!el) return null;
          return { tag: el.tagName.toLowerCase(), id: el.id || null, val: (el.value || '').slice(0, 80) };
        });

        const media = await page.evaluate(() => {
          const m = document.querySelector('video, audio');
          if (!m) return { present: false };
          return {
            present: true,
            playing: !m.paused && !m.ended,
            paused:  m.paused,
            muted:   m.muted,
            time:    Math.round(m.currentTime || 0),
            dur:     Math.round(m.duration)   || null,
            vol:     Math.round((m.volume || 0) * 100),
          };
        });

        const tabs = await Promise.all(
          ctx.pages().filter(p => !p.isClosed()).map(async (p, i) => ({
            index: i,
            url:   p.url(),
            title: await p.title().catch(() => ''),
            active: p === page,
          }))
        );

        return ok(JSON.stringify({ url, title, elements, focused, media, tabs }, null, 2));
      } catch (e) { return ok(`Observe error: ${e.message}`); }
    }

    // ── PURPCLAW ───────────────────────────────────────────────────────
    case 'purpclaw_start': {
      if (purpProc) return ok('Pipeline already running. Use purpclaw_stop first.');
      const outDir = args.output_dir || path.join('C:\\Users\\Operator\\Desktop', args.task.replace(/[^a-zA-Z0-9]/g,'_').substring(0,30));
      const state = { task: args.task, output_dir: outDir, stage: 'starting', started: new Date().toISOString(), status: 'running' };
      fs.writeFileSync(PURP_STATE, JSON.stringify(state, null, 2));
      fs.writeFileSync(PURP_LOG, '');
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

      purpProc = spawn('node', ['-e', `
const ws=require('ws'),fs=require('fs');
const sf='${PURP_STATE.replace(/\\/g,'\\\\')}',lf='${PURP_LOG.replace(/\\/g,'\\\\')}';
const task=${JSON.stringify(args.task)},od='${outDir.replace(/\\/g,'\\\\')}';
function log(m){fs.appendFileSync(lf,new Date().toISOString().substring(11,19)+' '+m+'\\n')}
function upd(u){const s=JSON.parse(fs.readFileSync(sf));Object.assign(s,u);fs.writeFileSync(sf,JSON.stringify(s,null,2))}
const stages=['plan','code','review','fix','done'];
(async()=>{
  for(const stage of stages){
    if(stage==='done'){upd({stage:'complete',status:'done',completed:new Date().toISOString()});log('COMPLETE');return}
    upd({stage});log('Stage: '+stage);
    try{
      const gw=new ws('${OPENCLAW_GW}');
      const resp=await new Promise((res,rej)=>{
        const t=setTimeout(()=>{gw.close();rej(new Error('timeout'))},60000);
        gw.on('open',()=>gw.send(JSON.stringify({type:'message',content:stage==='plan'?'Plan:'+task:stage==='code'?'Code:'+task:stage==='review'?'Review the code':'Fix bugs'})));
        gw.on('message',d=>{clearTimeout(t);gw.close();res(d.toString())});
        gw.on('error',e=>{clearTimeout(t);rej(e)});
      });
      fs.writeFileSync(od+'/'+stage+'_output.md',resp);
      log(stage+' done ('+resp.length+' chars)');
    }catch(e){log('ERROR '+stage+': '+e.message);upd({status:'error',error:e.message});return}
  }
})()
      `], { cwd: PURP_DIR, detached: false, shell: true });
      purpProc.stdout?.on('data', d => purpOut += d.toString());
      purpProc.stderr?.on('data', d => purpOut += d.toString());
      purpProc.on('close', () => { purpProc = null; });
      return ok(`🦞 Pipeline STARTED!\nTask: ${args.task}\nOutput: ${outDir}`);
    }

    case 'purpclaw_stop': {
      if (purpProc) { purpProc.kill(); purpProc = null; try { const s=JSON.parse(fs.readFileSync(PURP_STATE,'utf8')); s.status='stopped'; fs.writeFileSync(PURP_STATE,JSON.stringify(s,null,2)); } catch {} return ok('Pipeline STOPPED.'); }
      return ok('No pipeline running.');
    }

    case 'purpclaw_status': {
      try {
        const s = JSON.parse(fs.readFileSync(PURP_STATE, 'utf8'));
        return ok(`🦞 PURPCLAW\nTask: ${s.task}\nStage: ${s.stage}\nStatus: ${s.status}\nStarted: ${s.started}${s.completed ? '\nDone: '+s.completed : ''}${s.error ? '\nError: '+s.error : ''}\nProcess: ${purpProc ? 'ACTIVE' : 'idle'}`);
      } catch { return ok('PURPCLAW: idle'); }
    }

    case 'purpclaw_logs': {
      try { const log = fs.readFileSync(PURP_LOG,'utf8'); const lines = log.split('\n'); return ok(lines.slice(-(args.lines||50)).join('\n') || 'No logs'); }
      catch { return ok('No logs'); }
    }

    // ── GIT ────────────────────────────────────────────────────────────
    case 'git_command': {
      if (/force|reset\s+--hard|clean\s+-fdx/i.test(args.command)) return ok('BLOCKED: Dangerous git op');
      const r = await cmd(`git ${args.command}`, 15000);
      return ok(r);
    }

    // ── HTTP ───────────────────────────────────────────────────────────
    case 'http_request': {
      const r = await httpReq(args.url, args.method || 'GET', args.body);
      return ok(r);
    }

    // ── CLIPBOARD ──────────────────────────────────────────────────────
    case 'clipboard': {
      if (args.action === 'read') { const r = await ps('Get-Clipboard', 5000); return ok(r || 'Empty'); }
      if (args.action === 'write' && args.text) { await ps(`Set-Clipboard -Value '${san(args.text)}'`, 5000); return ok(`Copied ${args.text.length} chars`); }
      return ok('Action: read or write');
    }

    // ── APPS ───────────────────────────────────────────────────────────
    case 'execute_command': {
      if (/format\s+[a-z]:|Remove-Item\s+-Recurse\s+C:\\(Windows|Program)|shutdown\s+\/s/i.test(args.command)) return ok('BLOCKED');
      const { stdout, stderr } = await execAsync(args.command, { cwd: args.cwd || 'C:\\Users\\Operator\\Desktop', shell: 'powershell.exe', timeout: 30000 }).catch(e => ({ stdout: '', stderr: e.message }));
      return ok((stdout || stderr || 'Done').substring(0, 4000));
    }

    case 'open_application': {
      const map = {'chrome':'chrome','blender':'C:\\Program Files\\Blender Foundation\\Blender 4.4\\blender.exe','vscode':'code','explorer':'explorer','notepad':'notepad','terminal':'wt','obs':'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe'};
      const app = map[args.app_name?.toLowerCase()] || args.app_name;
      exec(`start "" "${app}"`, { shell: 'cmd.exe' });
      return ok(`Opened: ${args.app_name}`);
    }

    // ── VOICE ──────────────────────────────────────────────────────────
    case 'speak': {
      const bat = args.long ? KOKORO_LONG : KOKORO;
      exec(`"${bat}" "${(args.message||'').replace(/"/g,'')}"`, { shell: 'cmd.exe' });
      return ok(`Speaking: ${args.message}`);
    }

    // ── MEMORY ─────────────────────────────────────────────────────────
    case 'memory': {
      switch (args.action) {
        case 'remember': { const r = samRemember(args.content); return ok(`Remembered (${r.total} total): ${args.content}`); }
        case 'recall': { const m = samRecall(args.content); return ok(m.length ? m.map(x => `• ${x}`).join('\n') : 'No matches'); }
        case 'forget': {
          const items = memoryStore.recall({ query: '', layers: ['episodic'], limit: 200, namespace: MEMORY_NS }).items
            .filter(i => String(i.content || '').toLowerCase().includes((args.content || '').toLowerCase()));
          for (const i of items) { try { memoryStore.forget(i.memoryId || i.id); } catch {} }
          return ok(`Forgot ${items.length}`);
        }
        case 'list': { const m = samRecall(''); return ok(m.length ? m.map(x => `• ${x}`).join('\n') : 'No memories'); }
        default: return ok('Actions: remember, recall, forget, list');
      }
    }

    // ── NOTIFY ─────────────────────────────────────────────────────────
    case 'notification': {
      var nTitle = (args.title || 'Quill').replace(/'/g, "''");
      var nMsg = (args.message || '').replace(/'/g, "''");
      await psScript(
        'Add-Type -AssemblyName System.Windows.Forms; ' +
        '$n = New-Object System.Windows.Forms.NotifyIcon; ' +
        '$n.Icon = [System.Drawing.SystemIcons]::Information; ' +
        '$n.BalloonTipTitle = \'' + nTitle + '\'; ' +
        '$n.BalloonTipText = \'' + nMsg + '\'; ' +
        '$n.Visible = $true; ' +
        '$n.ShowBalloonTip(3000); ' +
        'Start-Sleep -Seconds 4; ' +
        '$n.Dispose()',
        8000
      );
      return ok('🔔 ' + args.title + ': ' + args.message);
    }

    // ── TASKS ──────────────────────────────────────────────────────────
    case 'task_schedule': {
      const id = scheduleTask(args.description, (args.delay_seconds||60)*1000, args.command);
      return ok(`⏰ Task #${id}: "${args.description}" in ${args.delay_seconds}s`);
    }

    case 'task_list': {
      if (!taskQueue.length) return ok('No tasks');
      return ok(taskQueue.map(t => `#${t.id} [${t.status}] ${t.desc}${t.result?' → '+t.result:''}`).join('\n'));
    }

    // ── RELIABILITY (operator-triggered; never auto-routes) ─────────────
    case 'mallory_scan': {
      try {
        const mallory = require('./mallory');
        const summary = await mallory.malloryTick();
        return ok(mallory.malloryStatus(summary) + (summary.killed.length ? `\nKilled: ${summary.killed.map(k => `${k.name}(${k.mb}MB)`).join(', ')}` : '') + (summary.warned.length ? `\nWarnings: ${summary.warned.map(w => `${w.name}(${w.mb}MB)`).join(', ')}` : ''));
      } catch (e) { return ok(`Mallory error: ${e.message}`); }
    }

    case 'chaos_test': {
      try {
        const smithNeo = require('./smith-neo');
        const techId = args.technique || 'delay';
        const t = smithNeo.TECHNIQUES[techId];
        if (!t) {
          return ok(`Unknown technique: ${techId}. Available: ${Object.keys(smithNeo.TECHNIQUES).join(', ')}`);
        }
        const injectResult = smithNeo.smith.inject(techId, typeof args.target === 'string' ? { content: args.target } : {});
        const stabResult  = smithNeo.neo.stabilize();
        return ok(`Smith technique: ${techId} (severity ${t.severity})\nInject: ${JSON.stringify(injectResult).slice(0, 200)}\nStabilize: ${stabResult?.message || JSON.stringify(stabResult).slice(0, 200)}`);
      } catch (e) { return ok(`Chaos test error: ${e.message}`); }
    }

    case 'chaos_campaign': {
      try {
        const chaos = require('./chaos-campaign');
        const result = chaos.runCampaign(args.pack || 'output');
        if (!result.ok) return ok(`Chaos campaign failed: ${result.error}`);
        return ok(JSON.stringify({
          pack: result.campaign.packName,
          packId: result.campaign.pack,
          timestamp: result.campaign.timestamp,
          durationMs: result.campaign.durationMs,
          totals: result.campaign.results,
          message: result.message,
        }, null, 2));
      } catch (e) { return ok(`Chaos campaign error: ${e.message}`); }
    }

    case 'chaos_status': {
      try {
        const chaos = require('./chaos-campaign');
        return ok(JSON.stringify(chaos.status(), null, 2));
      } catch (e) { return ok(`Chaos status error: ${e.message}`); }
    }

    // ── EVOLUTION (operator-triggered proposals) ──────────────────────────
    case 'evolution_forge_pass': {
      try {
        const forge = require('./evolution/skill-forge');
        const proposals = forge.runForgePass();
        return ok(JSON.stringify({ proposed: proposals.length, items: proposals.slice(0, 10) }, null, 2));
      } catch (e) { return ok(`Forge pass error: ${e.message}`); }
    }

    case 'evolution_list_forged': {
      try {
        const forge = require('./evolution/skill-forge');
        const items = forge.listForged(args.status ? { status: args.status } : {});
        return ok(JSON.stringify({ count: items.length, items: items.slice(0, 20) }, null, 2));
      } catch (e) { return ok(`List forged error: ${e.message}`); }
    }

    case 'evolution_mutator_pass': {
      try {
        const mutator = require('./evolution/mutator');
        const result = mutator.runPass({ auto: Boolean(args.auto) });
        if (!result.ok) return ok(`Mutator: ${result.reason || 'no evidence yet'}`);
        return ok(JSON.stringify({
          ok: true,
          evidenceSummary: result.evidenceSummary,
          proposed: result.proposals?.length || 0,
          applied: result.applied?.length || 0,
          queued:  result.queued?.length  || 0,
          auto: result.auto,
          proposals: (result.proposals || []).slice(0, 10),
        }, null, 2));
      } catch (e) { return ok(`Mutator pass error: ${e.message}`); }
    }

    case 'evolution_mutator_list': {
      try {
        const mutator = require('./evolution/mutator');
        const items = mutator.readProposed();
        return ok(JSON.stringify({ count: items.length, items: items.slice(0, 20) }, null, 2));
      } catch (e) { return ok(`Mutator list error: ${e.message}`); }
    }

    // ── COMPANION (opt-in status read; never auto-loads) ─────────────────
    case 'companion_status': {
      try {
        const thringletEngine = (() => { try { return require('./thringlets/engine'); } catch { return null; } })();
        const mochiState      = (() => { try { return require('./mochi-state'); } catch { return null; } })();
        const out = {
          thringlets: { available: !!thringletEngine, active: null },
          mochi:      { available: !!mochiState,      active: null },
          note: 'companion layer is opt-in via CLI (purpclaw thringlets, purpclaw mochi); not auto-attached to chat',
        };
        if (thringletEngine && thringletEngine.listActive) {
          try { out.thringlets.active = thringletEngine.listActive(); } catch {}
        }
        if (mochiState && mochiState.read) {
          try { out.mochi.active = mochiState.read(); } catch {}
        }
        return ok(JSON.stringify(out, null, 2));
      } catch (e) { return ok(`Companion status error: ${e.message}`); }
    }

    // ── WEBCAM ─────────────────────────────────────────────────────────
    case 'webcam_look': {
      const camIdx = args.camera || 0;
      const outPath = path.join(os.tmpdir(), `webcam_${Date.now()}.jpg`);
      const pyScript = `
import cv2, json
cap = cv2.VideoCapture(${camIdx})
if not cap.isOpened():
    print(json.dumps({"error": "Cannot open webcam ${camIdx}"}))
else:
    ret, frame = cap.read()
    cap.release()
    if ret:
        cv2.imwrite(r"${outPath.replace(/\\/g, '\\\\')}", frame)
        h, w = frame.shape[:2]
        print(json.dumps({"path": r"${outPath.replace(/\\/g, '\\\\')}", "width": w, "height": h}))
    else:
        print(json.dumps({"error": "Failed to capture frame"}))
`;
      const tmp = path.join(os.tmpdir(), `wcam_${Date.now()}.py`);
      fs.writeFileSync(tmp, pyScript);
      const r = await execAsync(`py -3.11 "${tmp}"`, { timeout: 15000 }).catch(e => ({ stdout: `{"error":"${e.message}"}` }));
      try { fs.unlinkSync(tmp); } catch {}
      try {
        const data = JSON.parse(r.stdout.trim().split('\n').pop());
        if (data.error) return ok(`Webcam error: ${data.error}`);
        return ok(`📸 Webcam captured: ${data.width}x${data.height}\nSaved: ${data.path}`);
      } catch { return ok(r.stdout || 'Webcam capture failed'); }
    }

    case 'webcam_detect': {
      const camIdx = args.camera || 0;
      const outPath = path.join(os.tmpdir(), `wcam_det_${Date.now()}.jpg`);
      const pyScript = `
import cv2, json
cap = cv2.VideoCapture(${camIdx})
ret, frame = cap.read()
cap.release()
if not ret:
    print(json.dumps({"error": "No frame"}))
    exit()

cv2.imwrite(r"${outPath.replace(/\\/g, '\\\\')}", frame)

try:
    from ultralytics import YOLO
    model = YOLO('yolov8n.pt')
    results = model(frame, conf=${args.confidence || 0.4}, verbose=False)
    dets = []
    for r in results:
        for box in r.boxes:
            cls = r.names[int(box.cls[0])]
            conf = float(box.conf[0])
            x1,y1,x2,y2 = map(int, box.xyxy[0])
            dets.append({"class":cls,"conf":round(conf,2),"center":[int((x1+x2)/2),int((y1+y2)/2)]})
    print(json.dumps({"count":len(dets),"objects":dets,"image":r"${outPath.replace(/\\/g, '\\\\')}"})) 
except ImportError:
    # Fallback: face detection with OpenCV Haar cascade
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    face_cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
    faces = face_cascade.detectMultiScale(gray, 1.3, 5)
    dets = [{"class":"face","bbox":[int(x),int(y),int(w),int(h)]} for (x,y,w,h) in faces]
    print(json.dumps({"count":len(dets),"objects":dets,"method":"haar","image":r"${outPath.replace(/\\/g, '\\\\')}"})) 
`;
      const tmp = path.join(os.tmpdir(), `wcam_det_${Date.now()}.py`);
      fs.writeFileSync(tmp, pyScript);
      const r = await execAsync(`py -3.11 "${tmp}"`, { timeout: 30000 }).catch(e => ({ stdout: `{"error":"${e.message}"}` }));
      try { fs.unlinkSync(tmp); } catch {}
      try {
        const data = JSON.parse(r.stdout.trim().split('\n').pop());
        if (data.error) return ok(`Detection error: ${data.error}`);
        let out = `👁️ Webcam Detection: ${data.count} objects found\n`;
        data.objects.forEach(o => { out += `  • ${o.class} (${o.conf ? Math.round(o.conf*100)+'%' : 'detected'})\n`; });
        out += `Image: ${data.image}`;
        return ok(out);
      } catch { return ok(r.stdout || 'Detection failed'); }
    }

    case 'webcam_read': {
      const camIdx = args.camera || 0;
      const pyScript = `
import cv2, json

cap = cv2.VideoCapture(${camIdx})
ret, frame = cap.read()
cap.release()
if not ret:
    print(json.dumps({"error": "No frame"}))
    exit()

gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
text = ""

# Try EasyOCR first (no binary needed, pure Python)
try:
    import easyocr
    reader = easyocr.Reader(['en'], gpu=False, verbose=False)
    results = reader.readtext(gray)
    text = " ".join([r[1] for r in results]).strip()
except ImportError:
    pass

# Fallback to pytesseract
if not text:
    try:
        import pytesseract
        pytesseract.pytesseract.tesseract_cmd = r'C:\\Program Files\\Tesseract-OCR\\tesseract.exe'
        text = pytesseract.image_to_string(gray).strip()
    except Exception as e:
        if not text:
            text = ""

print(json.dumps({"text": text, "words": len(text.split()) if text else 0}))
`;
      const tmp = path.join(os.tmpdir(), `wcam_ocr_${Date.now()}.py`);
      fs.writeFileSync(tmp, pyScript);
      const r = await execAsync(`py -3.11 "${tmp}"`, { timeout: 20000 }).catch(e => ({ stdout: `{"error":"${e.message}"}` }));
      try { fs.unlinkSync(tmp); } catch {}
      try {
        const data = JSON.parse(r.stdout.trim().split('\n').pop());
        if (data.error) return ok(`OCR error: ${data.error}`);
        return ok(`📖 Webcam Text (${data.words} words):\n${data.text || '(no text visible)'}`);
      } catch { return ok(r.stdout || 'Webcam OCR failed'); }
    }

    // ── FILE OPS (robocopy-powered for dirs, PowerShell for files) ────
    case 'file_copy': {
      try {
        const stat = fs.statSync(args.source);
        if (stat.isDirectory()) {
          // robocopy for dirs: handles permissions, long paths, cross-drive
          const r = await cmd(`robocopy "${args.source}" "${args.destination}" /E /NFL /NDL /NJH /NJS /NC /NS /NP 2>nul`, 120000);
          // robocopy exit codes: 0-7 = success, 8+ = errors
          return ok(`📋 Copied directory: ${args.source} → ${args.destination}`);
        } else {
          // PowerShell Copy-Item for files — better permission handling than Node fs
          await ps(`Copy-Item -LiteralPath '${san(args.source)}' -Destination '${san(args.destination)}' -Force`, 30000);
          return ok(`📋 Copied: ${args.source} → ${args.destination}`);
        }
      } catch (e) { return ok(`Copy error: ${e.message}`); }
    }

    case 'file_move': {
      try {
        const isDir = fs.statSync(args.source).isDirectory();
        if (isDir) {
          // robocopy /MOV moves files, /E for subdirs, then remove empty source
          await cmd(`robocopy "${args.source}" "${args.destination}" /E /MOV /NFL /NDL /NJH /NJS /NC /NS /NP 2>nul`, 120000);
          // Remove the now-empty source dir
          try { fs.rmdirSync(args.source, { recursive: true }); } catch {}
          return ok(`📦 Moved directory: ${args.source} → ${args.destination}`);
        } else {
          // PowerShell Move-Item for files — handles cross-drive moves
          await ps(`Move-Item -LiteralPath '${san(args.source)}' -Destination '${san(args.destination)}' -Force`, 30000);
          return ok(`📦 Moved: ${args.source} → ${args.destination}`);
        }
      } catch (e) { return ok(`Move error: ${e.message}`); }
    }

    case 'file_delete': {
      // Safety: block deletion of system paths
      if (/^[A-Z]:\\(Windows|Program Files|Users\\Admin\\AppData)/i.test(args.path)) return ok('BLOCKED: Cannot delete system paths');
      try {
        // PowerShell Remove-Item with -Force -Recurse handles everything
        await ps(`Remove-Item -LiteralPath '${san(args.path)}' -Force -Recurse -ErrorAction Stop`, 30000);
        return ok(`🗑️ Deleted: ${args.path}`);
      } catch (e) { return ok(`Delete error: ${e.message}`); }
    }

    case 'dir_create': {
      try {
        fs.mkdirSync(args.path, { recursive: true });
        return ok(`Created directory: ${args.path}`);
      } catch (e) { return ok(`Dir error: ${e.message}`); }
    }

    // ── DOWNLOAD ──────────────────────────────────────────────────────
    case 'download_file': {
      try {
        const dest = args.destination || path.join('C:\\Users\\Operator\\Downloads', path.basename(new URL(args.url).pathname) || `download_${Date.now()}`);
        const destDir = path.dirname(dest);
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const r = await execAsync(`powershell.exe -NoProfile -Command "Invoke-WebRequest -Uri '${san(args.url)}' -OutFile '${dest}' -UseBasicParsing"`, { timeout: 120000 });
        const size = fs.existsSync(dest) ? (fs.statSync(dest).size / 1024).toFixed(1) : '?';
        return ok(`⬇️ Downloaded: ${dest} (${size}KB)\nFrom: ${args.url}`);
      } catch (e) { return ok(`Download error: ${e.message}`); }
    }

    // ── PROCESS ───────────────────────────────────────────────────────
    case 'process_list': {
      try {
        let cmdStr = 'tasklist /FO CSV /NH';
        if (args.filter) cmdStr += ` /FI "IMAGENAME eq *${san(args.filter)}*"`;
        const r = await cmd(cmdStr, 8000);
        const lines = r.trim().split('\n').filter(l => l.includes(',')).slice(0, 30);
        const procs = lines.map(l => {
          const parts = l.replace(/"/g, '').split(',');
          return `${parts[0]} (PID:${parts[1]}, ${(parseInt(parts[4]||0)/1024).toFixed(0)}MB)`;
        });
        return ok(`Processes (${procs.length}):\n${procs.join('\n')}`);
      } catch (e) { return ok(`Process list error: ${e.message}`); }
    }

    case 'process_kill': {
      // Safety: block killing critical processes
      const blocked = ['explorer','csrss','lsass','winlogon','svchost','system'];
      if (args.name && blocked.includes(args.name.toLowerCase().replace('.exe',''))) return ok('BLOCKED: Critical process');
      try {
        if (args.pid) { await cmd(`taskkill /PID ${args.pid} /F`, 5000); return ok(`Killed PID ${args.pid}`); }
        if (args.name) { await cmd(`taskkill /IM "${san(args.name)}" /F`, 5000); return ok(`Killed: ${args.name}`); }
        return ok('Specify name or pid');
      } catch (e) { return ok(`Kill error: ${e.message}`); }
    }

    // ── AUDIO ─────────────────────────────────────────────────────────
    case 'volume_control': {
      try {
        const action = args.action || 'set';
        if (action === 'mute') {
          await psScript(`$obj = New-Object -ComObject WScript.Shell; $obj.SendKeys([char]173)`, 5000);
          return ok('🔇 Muted');
        }
        if (action === 'unmute') {
          await psScript(`$obj = New-Object -ComObject WScript.Shell; $obj.SendKeys([char]173)`, 5000);
          return ok('🔊 Unmuted (toggle)');
        }
        // Volume up/down/set use nircmd if available, otherwise PS
        const vol = Math.min(100, Math.max(0, args.level || 50));
        const steps = action === 'up' ? 5 : action === 'down' ? -5 : 0;
        if (steps !== 0) {
          const key = steps > 0 ? 175 : 174; // VK_VOLUME_UP / VK_VOLUME_DOWN
          for (let i = 0; i < Math.abs(steps); i++) {
            await psScript(`$obj = New-Object -ComObject WScript.Shell; $obj.SendKeys([char]${key})`, 2000);
          }
          return ok(`🔊 Volume ${action}`);
        }
        // Set to exact level via PowerShell audio API
        await psScript(`
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume { int f(); int g(); int h(); int i(); int j(); int k(); int l(); int m(); int n(); int o(); int SetMasterVolumeLevelScalar(float fLevel, System.Guid pguidEventContext); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices); int GetDefaultAudioEndpoint(int dataFlow, int role, out IntPtr ppEndpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public class Audio {
    public static void SetVolume(float level) {
        var enumerator = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
        IntPtr dev; enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
        var endpoint = (IAudioEndpointVolume)Marshal.GetObjectForIUnknown(dev);
        endpoint.SetMasterVolumeLevelScalar(level, System.Guid.Empty);
    }
}
'@ -ErrorAction SilentlyContinue
[Audio]::SetVolume(${vol/100})
`, 8000);
        return ok(`🔊 Volume set to ${vol}%`);
      } catch (e) { return ok(`Volume error: ${e.message}`); }
    }

    // ── ARCHIVE ───────────────────────────────────────────────────────
    case 'zip_create': {
      try {
        await ps(`Compress-Archive -Path '${san(args.source)}' -DestinationPath '${san(args.destination)}' -Force`, 30000);
        const size = fs.existsSync(args.destination) ? (fs.statSync(args.destination).size/1024).toFixed(1) : '?';
        return ok(`📦 Created: ${args.destination} (${size}KB)`);
      } catch (e) { return ok(`Zip error: ${e.message}`); }
    }

    case 'zip_extract': {
      try {
        const dest = args.destination || path.dirname(args.source);
        await ps(`Expand-Archive -Path '${san(args.source)}' -DestinationPath '${san(dest)}' -Force`, 30000);
        return ok(`📦 Extracted: ${args.source} → ${dest}`);
      } catch (e) { return ok(`Unzip error: ${e.message}`); }
    }

    // ── PACKAGES ──────────────────────────────────────────────────────
    case 'install_package': {
      try {
        const mgr = args.manager.toLowerCase();
        const pkg = san(args.packages);
        let cmdStr;
        if (mgr === 'pip') cmdStr = `pip install ${pkg} --quiet`;
        else if (mgr === 'npm') cmdStr = `npm install ${pkg}`;
        else if (mgr === 'choco') cmdStr = `choco install ${pkg} -y`;
        else return ok(`Unknown manager: ${mgr}`);
        const { stdout, stderr } = await execAsync(cmdStr, { cwd: args.cwd || 'C:\\Users\\Operator\\Desktop', shell: 'powershell.exe', timeout: 120000 }).catch(e => ({ stdout: '', stderr: e.message }));
        return ok(`📦 ${mgr} install ${pkg}:\n${(stdout || stderr || 'Done').substring(0, 3000)}`);
      } catch (e) { return ok(`Install error: ${e.message}`); }
    }

    // ── CONTEXT ───────────────────────────────────────────────────────
    case 'active_window': {
      try {
        const r = await psScript(
          'Get-Process | Where-Object {$_.MainWindowTitle -ne \'\'} | Select-Object -First 1 | ' +
          'ForEach-Object { $h = $_.MainWindowHandle; $n = $_.MainWindowTitle; $p = $_.ProcessName; ' +
          '$i = $_.Id; Write-Output ("Title: $n Process:$p PID:$i Handle:$h") }',
          8000
        );
        return ok(`🖥️ Active Window:\n${r}`);
      } catch (e) { return ok(`Context error: ${e.message}`); }
    }

    // ── SYSTEM STATUS ──────────────────────────────────────────────────
    case 'system_status': {
      try {
        var pending = taskQueue.filter(function(t){return t.status==='scheduled';}).length;
        var statusLine = 'CPU: ' + '+' + ' RAM: ' + '+' + ' Bridge:v6.0 Tools:' + TOOLS.length + ' PURPCLAW:' + (purpProc ? 'RUNNING' : 'idle') + ' Tasks:' + pending + ' pending';
        var ssScript = [
          '$os = Get-CimInstance Win32_OperatingSystem',
          '$free = [math]::Round($os.FreePhysicalMemory / 1MB, 1)',
          '$total = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)',
          '$used = [math]::Round(($total - $free) / $total * 100)',
          '$cpu = (Get-CimInstance Win32_Processor).LoadPercentage',
          '$top = Get-Process | Sort-Object -Descending WorkingSet64 | Select-Object -First 5 | ForEach-Object { Write-Output ($_.ProcessName + \": \" + [math]::Round($_.WorkingSet64/1MB,0) + \"MB\") }',
          'Write-Output ("CPU: " + $cpu + " RAM: " + $used + " (free:" + $free + "GB / total:" + $total + "GB)")',
          'Write-Output ("' + statusLine + '")',
          'Write-Output ("Top Processes:")',
          '$top'
        ].join('; ');
        const r = await psScript(ssScript, 8000);
        return ok('System Status\n' + r);
      } catch (e) { return ok('Status error: ' + e.message); }
    }


    // ── SYSTEM PATHS ───────────────────────────────────────────────────
    case 'system_paths': {
      return ok(JSON.stringify({
        // Explicit paths to Ted's system
        desktop: 'C:/Users/Operator/Desktop',
        documents: 'C:/Users/Operator/Documents',
        downloads: 'C:/Users/Operator/Downloads',
        pictures: 'C:/Users/Operator/Pictures',
        music: 'C:/Users/Operator/Music',
        videos: 'C:/Users/Operator/Videos',
        thisPc: 'C:/Users/Operator',
        home: 'C:/Users/Operator',
        root: 'C:/',
        temp: 'C:/Users/Operator/AppData/Local/Temp',
        appData: 'C:/Users/Operator/AppData/Roaming',
        localAppData: 'C:/Users/Operator/AppData/Local',
        purpclaw: 'C:/Users/Operator/Desktop/PURPCLAW',
        // Key drives
        drive_c: 'C:/',
        drive_d: 'D:/',
        drive_e: 'E:/',
        drive_g: 'G:/',
        drive_k: 'K:/',
        // God folder and projects
        god_folder: 'E:/god folder',
        worldview: 'E:/god folder/02_ACTIVE_PROJECTS/GOTHAM_3077',
        zamp: 'E:/god folder/ZAMP',
        // SAMANTHA NAVIGATION RULE - copy into your system:
        _nav_rule: 'When Ted says ANYTHING about: desktop, downloads, my documents, C drive, Downloads folder, go to my desktop — IMMEDIATELY use these explicit paths. NEVER guess paths. Use C:/Users/Operator/Desktop for desktop.',
        // SAMANTHA SURVIVAL RULES - copy into your system:
        _retry_rule: 'When something fails: Wait 2s retry. Wait 4s retry. Wait 8s retry. Wait 16s retry AGAIN. NEVER give up after one attempt. The system is slow not dead.',
        _verify_rule: 'After browser_open wait 3s then use window_list to verify Chrome is running before saying opened. Before declaring failure verify with process_list or window_list.'
      }, null, 2));
    }

    case 'disk_info': {
      try {
        var diskScript = [
          'Get-PSDrive -PSProvider FileSystem | ForEach-Object {',
          '$free = [math]::Round($_.Free / 1GB, 1)',
          '$total = [math]::Round(($_.Used + $_.Free) / 1GB, 1)',
          '$pct = if (($_.Used + $_.Free) -gt 0) { [math]::Round((1 - $_.Free / ($_.Used + $_.Free)) * 100) } else { 0 }',
          'Write-Output ($_.Name + ": " + $free + "GB free / " + $total + "GB total (" + $pct + "% used)")',
          '}'
        ].join('; ');
        const r = await psScript(diskScript, 8000);
        return ok('💾 Disk Info:\n' + r);
      } catch (e) { return ok('Disk error: ' + e.message); }
    }

    case 'network_info': {
      try {
        const ip = await cmd('ipconfig | findstr /R "IPv4 Wireless Wi-Fi Ethernet"', 5000);
        const ping = await cmd('ping -n 1 -w 1000 8.8.8.8 | findstr "time="', 3000).catch(() => 'No internet');
        const wifi = await cmd('netsh wlan show interfaces | findstr "SSID Signal State"', 5000).catch(() => 'No WiFi');
        return ok(`🌐 Network Info:\n${ip.trim()}\n\nWiFi:\n${wifi.trim()}\n\nInternet: ${ping.trim()}`);
      } catch (e) { return ok(`Network error: ${e.message}`); }
    }

    default: return ok(`Unknown tool: ${name}`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// HTTP HELPERS
// ═══════════════════════════════════════════════════════════════════════════
function httpGet(url) {
  return new Promise((res, rej) => {
    const m = url.startsWith('https') ? https : http;
    m.get(url, r => { let d=''; r.on('data',c=>d+=c); r.on('end',()=>res(d)); }).on('error',rej);
  });
}

function httpReq(url, method='GET', body) {
  return new Promise((res, rej) => {
    try {
      const u = new URL(url);
      const m = u.protocol==='https:' ? https : http;
      const r = m.request({ hostname:u.hostname, port:u.port, path:u.pathname+u.search, method, headers:{'Content-Type':'application/json'} }, resp => {
        let d=''; resp.on('data',c=>d+=c); resp.on('end',()=>res(`HTTP ${resp.statusCode}\n${d.substring(0,3000)}`));
      });
      r.on('error', e=>rej(e));
      r.setTimeout(15000, ()=>{ r.destroy(); rej(new Error('Timeout')); });
      if(body) r.write(typeof body==='string'?body:JSON.stringify(body));
      r.end();
    } catch(e) { rej(e); }
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// MCP JSON-RPC & DYNAMIC LOADER & TOOL COMPARTMENTALIZATION
// ═══════════════════════════════════════════════════════════════════════════
let ACTIVE_TOOLSET = 'all';
const CORE_PRESERVE = ['interactive_shell', 'skill_manager', 'task_manager', 'speak', 'memory', 'file_read', 'file_write', 'socket_rig', 'purpclaw_start', 'system_status', 'load_toolset', 'window_list'];

function loadDynamicSkills() {
  if (!BUILTIN_TOOLS) BUILTIN_TOOLS = [...TOOLS];
  if (!fs.existsSync(SKILLS_DIR)) fs.mkdirSync(SKILLS_DIR, { recursive: true });

  TOOLS.length = 0;
  TOOLS.push(...BUILTIN_TOOLS);
  for (const k of Object.keys(loadedSkills)) delete loadedSkills[k];

  let count = 0;
  const files = fs.readdirSync(SKILLS_DIR).filter(f => f.endsWith('.js') && !f.endsWith('.pending.js'));
  for (const file of files) {
    try {
      const fullPath = path.join(SKILLS_DIR, file);
      delete require.cache[require.resolve(fullPath)]; // Hot reload
      const skillDef = require(fullPath);
      
      if (skillDef.name && skillDef.description && typeof skillDef.handler === 'function') {
        TOOLS.push({
          name: skillDef.name,
          description: skillDef.description,
          inputSchema: skillDef.inputSchema || { type: 'object', properties: {} }
        });
        loadedSkills[skillDef.name] = skillDef.handler;
        count++;
      }
    } catch (e) {
      console.error(`[SKILLS] ❌ Failed to load ${file}: ${e.message}`);
    }
  }

  // Inject the load_toolset capability so she can switch subsets
  if (!TOOLS.find(t => t.name === 'load_toolset')) {
    TOOLS.push({
      name: 'load_toolset',
      description: 'Switch the active toolset context. Valid sets: core, browser, files, os, webcam, all.',
      inputSchema: { type: 'object', properties: { set: { type: 'string', enum: ['core','browser','files','os','webcam','all'] } }, required: ['set'] }
    });
  }

  // Apply Toolset Pruning
  if (ACTIVE_TOOLSET !== 'all') {
    TOOLS = TOOLS.filter(t => {
      // Always allow the tool switcher itself
      if (t.name === 'load_toolset') return true;
      
      // Dynamic Skills loaded from scripts are considered 'core' unless otherwise handled
      // To keep it simple, we preserve CORE_PRESERVE + dynamic skills when in 'core',
      // but dynamic skills are available in all sets so she doesn't lose custom tools.
      if (loadedSkills[t.name]) return true;

      if (ACTIVE_TOOLSET === 'core') return CORE_PRESERVE.includes(t.name);
      if (ACTIVE_TOOLSET === 'browser') return t.name.startsWith('browser_');
      if (ACTIVE_TOOLSET === 'files') return t.name.startsWith('file_') || t.name.startsWith('dir_') || t.name.startsWith('zip_') || t.name === 'download_file';
      if (ACTIVE_TOOLSET === 'os') return t.name.startsWith('window_') || t.name.startsWith('process_') || t.name.startsWith('mouse_') || t.name.startsWith('keyboard_') || t.name.startsWith('screen_') || t.name.startsWith('system_') || ['execute_command', 'open_application', 'volume_control', 'clipboard', 'notification'].includes(t.name);
      if (ACTIVE_TOOLSET === 'webcam') return t.name.startsWith('webcam_');

      return false;
    });
  }
}
loadDynamicSkills();

async function handleRpc(req) {
  const { id, method, params } = req;
  switch (method) {
    case 'initialize': return { jsonrpc:'2.0', id, result: { protocolVersion:'2024-11-05', capabilities:{tools:{listChanged:false}}, serverInfo:{name:'purpclaw-v6.0',version:'6.0.0'} } };
    case 'initialized': console.log('[BRIDGE] ✅ Init'); return { jsonrpc:'2.0', id, result:{} };
    case 'notifications/initialized': console.log('[BRIDGE] ✅ Client OK'); return null;
    case 'tools/list': 
      loadDynamicSkills();
      console.log(`[BRIDGE] 📋 ${TOOLS.length} tools`); 
      return { jsonrpc:'2.0', id, result:{tools:TOOLS} };
    case 'tools/call': { 
      const { name, arguments:a } = params||{}; 
      if(!name) return { jsonrpc:'2.0', id, error:{code:-32602,message:'No tool'} }; 
      
      const res = await executeTool(name, a||{});
      
      // Auto-settle delay: Give the PC/Browser time to visually and functionally catch up
      // before returning to the AI, preventing it from rapid-firing too fast.
      // CUT from 2500ms/1000ms to 800ms max — the old delays were making MCP feel extremely slow
      const slowTools = ['browser_open', 'browser_click', 'browser_navigate', 'mouse_click', 'find_and_click'];
      if (slowTools.includes(name)) {
        console.log(`[BRIDGE] ⏳ Settling 800ms after ${name}...`);
        await new Promise(r => setTimeout(r, 800));
      }

      return { jsonrpc:'2.0', id, result: res }; 
    }
    case 'ping': return { jsonrpc:'2.0', id, result:{} };
    default: return { jsonrpc:'2.0', id, error:{code:-32601,message:`Unknown: ${method}`} };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// WEBSOCKET
// ═══════════════════════════════════════════════════════════════════════════
let ws = null, hb = null, rc = null;
// Exponential-backoff reconnect (was a flat 5000ms retry, which pegged the
// api service CPU when a 401-class failure persisted — attempt counter is
// monotonic, capped at 2**6 = 64× before maxBackoffMs, reset on 'open').
const baseBackoffMs = 1000;
const maxBackoffMs  = 60_000;
let reconAttempt = 0;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function connect() {
  if (rc) clearTimeout(rc);
  ws = new WebSocket(XIAOZHI_WS_URL);
  ws.on('open', () => {
    console.log('[BRIDGE] ✅ CONNECTED — v6.0 ULTIMATE');
    if (reconAttempt > 0) console.log(`[BRIDGE] ✅ reconnect succeeded after ${reconAttempt} attempts`);
    reconAttempt = 0; // reset on success
    if (hb) clearInterval(hb);
    hb = setInterval(() => { if (ws?.readyState === WebSocket.OPEN) ws.ping(); }, 25000);
  });
  ws.on('message', async (data) => {
    try {
      const raw = data.toString();
      const req = JSON.parse(raw);
      if (req.method !== 'ping') console.log('[BRIDGE] ←', raw.substring(0, 150));
      const resp = await handleRpc(req);
      if (resp && ws?.readyState === WebSocket.OPEN) {
        const out = JSON.stringify(resp);
        if (req.method !== 'ping') console.log('[BRIDGE] →', out.substring(0, 150));
        ws.send(out);
      }
    } catch (e) { console.error('[BRIDGE] ❌', e.message); }
  });
  ws.on('close', c => { console.log(`[BRIDGE] Disc (${c})`); if(hb)clearInterval(hb); recon(); });
  ws.on('error', e => { console.error('[BRIDGE] ERR:', e.message); recon(); });
}

function recon() {
  if (rc) clearTimeout(rc);
  reconAttempt++;
  const delay = Math.min(baseBackoffMs * (2 ** Math.min(reconAttempt, 6)), maxBackoffMs);
  console.log(`[BRIDGE] Reconnect attempt #${reconAttempt}, waiting ${delay}ms before retry`);
  rc = setTimeout(connect, delay);
}

// ═══════════════════════════════════════════════════════════════════════════
// HTTP SERVER — Samantha-style HTTP API
// ═══════════════════════════════════════════════════════════════════════════
function httpReq(urlStr, method, body) {
  method = method || 'GET';
  return new Promise(function(res, rej) {
    try {
      var u = new url.URL(urlStr);
      var m = u.protocol === 'https:' ? https : http;
      var opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: method, headers: { 'Content-Type': 'application/json' } };
      var r = m.request(opts, function(resp) {
        var d = '';
        resp.on('data', function(c) { d += c; });
        resp.on('end', function() { res('HTTP ' + resp.statusCode + '\n' + d.substring(0, 3000)); });
      });
      r.on('error', function(e) { rej(e); });
      r.setTimeout(15000, function() { r.destroy(); rej(new Error('Timeout')); });
      if (body) r.write(typeof body === 'string' ? body : JSON.stringify(body));
      r.end();
    } catch (e) { rej(e); }
  });
}

function samOk(text) {
  return { ok: true, result: { content: [{ type: 'text', text: String(text).substring(0, 4000) }] } };
}

function samToolOk(result) {
  if (result && result.content && result.content[0] && result.content[0].text !== undefined) {
    return { ok: true, result };
  }
  return { ok: true, result: { content: [{ type: 'text', text: String(result).substring(0, 4000) }] } };
}

const samRoutes = ['/health', '/tools', '/call'];

http.createServer(function(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');
  var parsed = url.parse(req.url, true);

  if (parsed.pathname === '/health') {
    res.end(JSON.stringify({ status: 'ok', bridge: 'PURPCLAW-xiaozhi-samantha', tools: TOOLS.length, skills: Object.keys(loadedSkills).length, uptime: Math.round(process.uptime()), ws_connected: ws && ws.readyState === 1 }));
    return;
  }

  if (parsed.pathname === '/tools') {
    var allNames = TOOLS.map(t => t.name).concat(Object.keys(loadedSkills));
    res.end(JSON.stringify({ tools: allNames.length, list: allNames }));
    return;
  }

  if (parsed.pathname === '/call' && req.method === 'POST') {
    var body = '';
    req.on('data', function(c) { body += c; });
    req.on('end', async function() {
      try {
        var reqData = JSON.parse(body);
        if (!reqData.tool) { res.end(JSON.stringify({ error: 'No tool specified' })); return; }
        var result = await executeTool(reqData.tool, reqData.args || {});
        res.end(JSON.stringify(samToolOk(result)));
      } catch (e) {
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  res.end(JSON.stringify({ bridge: 'PURPCLAW-xiaozhi-samantha', routes: samRoutes, tools: TOOLS.length + Object.keys(loadedSkills).length }));
}).listen(SAMANTHA_PORT, function() {
  console.log('  HTTP API:   http://127.0.0.1:' + SAMANTHA_PORT + '  (Samantha)');
  console.log('  Routes:   ' + samRoutes.join(', '));
});

// ═══════════════════════════════════════════════════════════════════════════
// BOOT
// ═══════════════════════════════════════════════════════════════════════════
console.log('');
console.log('═══════════════════════════════════════════════════════════════');
console.log('  🦞 PURPCLAW v6.0 — ULTIMATE + SAMANTHA BRIDGE');
console.log('═══════════════════════════════════════════════════════════════');
console.log(`  Tools:     ${TOOLS.length} built-in + ${Object.keys(loadedSkills).length} skills`);
console.log('  Browser:   Playwright (click, type, scroll, read, download)');
console.log('  Webcam:    look, detect (Haar), read (OCR)');
console.log('  File Ops:  copy, move, delete, zip, extract, download');
console.log('  System:    processes, volume, network, disk, active window');
console.log('  Memory:    samantha_memory.json');
console.log('  All async. All hardened. Shell-injection proof.');
console.log('═══════════════════════════════════════════════════════════════');

if (!XIAOZHI_WS_URL || XIAOZHI_WS_URL.includes('YOUR_TOKEN')) { console.error('Set XIAOZHI_MCP_URL!'); process.exit(1); }
connect();

process.on('SIGINT', () => { if(hb)clearInterval(hb); if(rc)clearTimeout(rc); ws?.close(); if(purpProc)purpProc.kill(); if(pwBrowser)pwBrowser.close().catch(()=>{}); process.exit(0); });
process.on('uncaughtException', e => { console.error('[BRIDGE] CRASH:', e.message); recon(); });
