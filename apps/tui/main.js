'use strict';
/**
 * apps/tui/main.js — PURPCLAW TUI
 * ===============================
 * Phase 4: Another renderer/controller of the same event stream.
 * Uses the SAME spine packages as CLI (session-runtime, event-contract,
 * task-runner, memory-gateway, permissions).
 *
 * Key screens:
 *   [1] Dashboard  — live service status + event stream
 *   [2] Task List  — all sessions with status, branch, pause/resume
 *   [3] Task View  — detailed view of one task's events
 *   [4] Memory     — memory gateway recall/record
 *   [5] Run New    — run a new task through the spine
 *
 * Keyboard:
 *   1-5    — switch screens
 *   q      — quit
 *   r      — refresh (on dashboard/task list)
 *   Enter  — select (on task list)
 *   p      — pause selected task
 *   c      — cancel selected task
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');

// Load spine packages (same as CLI task-runner)
let SessionRuntime, MemoryGateway, EventBus, PermissionEngine;
try {
  SessionRuntime = require('../../packages/session-runtime').SessionRuntime;
  MemoryGateway = require('../../packages/memory/gateway').MemoryGateway;
  EventBus = require('../../packages/event-contract').EventBus;
  PermissionEngine = require('../../packages/permissions').PermissionEngine;
} catch (e) {
  console.error('[TUI] Failed to load spine packages:', e.message);
  process.exit(1);
}

// Try blessed for fancy TUI, fall back to console mode
let blessed, screen, layout;
let usingBlessed = false;
try {
  blessed = require('blessed');
  usingBlessed = true;
} catch (e) {
  // Console mode — will print screens as text
}

// ── State ──────────────────────────────────────────────────────────────────

let currentScreen = 1; // 1=dashboard, 2=task list, 3=task view, 4=memory, 5=run new
let selectedTask = null;
let sessions = [];
let events = [];
let eventBus = null;
let sessionRuntime = null;
let memoryGw = null;
let permissionEng = null;
let statusLines = [];

// ── Color helpers ───────────────────────────────────────────────────────────

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  magenta: '\x1b[35m',
};

function col(color, text) {
  return process.env.NO_COLOR !== undefined || (!usingBlessed && !process.stdout.isTTY)
    ? text : color + text + C.reset;
}
function sessionState(status) {
  const label = String(status || 'unknown').replace(/[\u0000-\u001f\u007f]/g, '');
  const tone = { running: C.cyan, failed: C.red, passed: C.green, blocked: C.yellow, paused: C.yellow, cancelled: C.dim };
  return col(tone[label] || C.dim, label.padEnd(9));
}

// ── Data loading ────────────────────────────────────────────────────────────

function loadSessions() {
  const db = process.env.PURPCLAW_SESSION_DB;
  try {
    sessionRuntime = new SessionRuntime();
    const all = sessionRuntime.list();
    return all;
  } catch (e) {
    return [];
  }
}

function refreshData() {
  sessions = loadSessions();
  statusLines = [
    col(C.cyan, 'PURPCLAW') + ' ' + col(C.dim, 'TUI') + ' — ' + new Date().toLocaleTimeString(),
    col(C.white, sessions.length + ' session(s)'),
    col(C.dim, 'Press 1-5 to switch screens | q to quit | r to refresh'),
  ];
}

// ── Screen renderers ────────────────────────────────────────────────────────

function renderDashboard() {
  const lines = [];
  lines.push('');
  lines.push(col(C.bold + C.cyan, '  PURPCLAW TUI — DASHBOARD'));
  lines.push(col(C.dim, '  ─────────────────────────────────────────────────────────────'));
  lines.push('');
  lines.push(col(C.bold, '  Sessions:'));
  if (sessions.length === 0) {
    lines.push(col(C.dim, '    (no sessions — run `purpclaw task` to create one)'));
  } else {
    for (const s of sessions.slice(0, 10)) {
      lines.push('  ' + sessionState(s.status) + ' ' + col(C.white, (s.id || '?').slice(0, 20))
        + '  ' + col(C.dim, (s.goal || '').slice(0, 50)));
    }
    if (sessions.length > 10) lines.push(col(C.dim, '  ... and ' + (sessions.length - 10) + ' more'));
  }
  lines.push('');
  lines.push(col(C.bold, '  Live Events:'));
  const recent = events.slice(-8);
  if (recent.length === 0) {
    lines.push(col(C.dim, '    (no events yet — run a task to see events)'));
  } else {
    for (const evt of recent) {
      const icon = evt.type === 'run.completed' ? col(C.green, '\u2714')
        : evt.type === 'run.failed' ? col(C.red, '\u2718')
        : evt.type === 'task.created' ? col(C.cyan, '\u2691')
        : col(C.dim, '\u25cf');
      lines.push('  ' + icon + ' ' + col(C.white, (evt.type || '?').padEnd(25)) + col(C.dim, (evt.taskId || '').slice(0, 15)));
    }
  }
  lines.push('');
  lines.push(col(C.dim, '  [1] Dashboard  [2] Tasks  [3] Task View  [4] Memory  [5] New Task  [q] Quit'));
  return lines.join('\n');
}

function renderTaskList() {
  const lines = [];
  lines.push('');
  lines.push(col(C.bold + C.cyan, '  PURPCLAW TUI — TASK LIST'));
  lines.push(col(C.dim, '  ─────────────────────────────────────────────────────────────'));
  lines.push('');
  if (sessions.length === 0) {
    lines.push(col(C.dim, '  No sessions. Press [5] to run a new task.'));
  } else {
    lines.push(col(C.bold, '  ID                  STATUS    GOAL'));
    lines.push(col(C.dim, '  ' + '─'.repeat(70)));
    for (const s of sessions) {
      const sel = (selectedTask && selectedTask.id === s.id) ? col(C.yellow, '> ') : '  ';
      lines.push(sel + col(C.white, (s.id || '?').slice(0, 18).padEnd(18))
        + ' ' + sessionState(s.status)
        + ' ' + col(C.dim, (s.goal || '').slice(0, 40)));
    }
  }
  lines.push('');
  lines.push(col(C.dim, '  [Enter] View  [p] Pause  [c] Cancel  [r] Refresh  [q] Quit'));
  return lines.join('\n');
}

function renderTaskView() {
  if (!selectedTask) return col(C.yellow, '  No task selected — press [2] to select one.');
  const lines = [];
  lines.push('');
  lines.push(col(C.bold + C.cyan, '  TASK — ' + (selectedTask.id || '?').slice(0, 20)));
  lines.push(col(C.dim, '  ─────────────────────────────────────────────────────────────'));
  lines.push('');
  lines.push(col(C.bold, '  Status: ') + sessionState(selectedTask.status));
  lines.push(col(C.bold, '  Goal:   ') + col(C.white, selectedTask.goal || ''));
  lines.push(col(C.bold, '  Created:') + col(C.dim, selectedTask.createdAt || ''));
  lines.push(col(C.bold, '  Parent:  ') + col(C.dim, selectedTask.parentSessionId || '(root)'));
  lines.push('');
  lines.push(col(C.bold, '  Events:'));
  const taskEvents = events.filter(e => !selectedTask || e.taskId === selectedTask.id);
  if (taskEvents.length === 0) {
    lines.push(col(C.dim, '    (no events for this task)'));
  } else {
    for (const evt of taskEvents.slice(-15)) {
      const icon = evt.type === 'run.completed' ? col(C.green, '\u2714')
        : evt.type === 'run.failed' ? col(C.red, '\u2718')
        : col(C.dim, '\u25cf');
      const t = evt.timestamp ? new Date(evt.timestamp).toISOString().slice(11, 23) : '';
      lines.push('  ' + icon + ' ' + col(C.dim, t) + ' ' + col(C.white, evt.type));
    }
  }
  lines.push('');
  lines.push(col(C.dim, '  [2] Back to list  [q] Quit'));
  return lines.join('\n');
}

function renderMemory() {
  const lines = [];
  lines.push('');
  lines.push(col(C.bold + C.cyan, '  PURPCLAW TUI — MEMORY'));
  lines.push(col(C.dim, '  ─────────────────────────────────────────────────────────────'));
  lines.push('');
  lines.push(col(C.bold, '  Memory Gateway — scopes available: cli, session, organisation'));
  lines.push('');
  lines.push(col(C.dim, '  Use CLI for memory operations:'));
  lines.push(col(C.white, '    purpclaw memory <query>'));
  lines.push('');
  lines.push(col(C.bold, '  Recent Memory Records:'));
  lines.push(col(C.dim, '    (run tasks to record memory)'));
  lines.push('');
  lines.push(col(C.dim, '  [1] Dashboard  [2] Tasks  [5] New Task  [q] Quit'));
  return lines.join('\n');
}

function renderRunNew() {
  const lines = [];
  lines.push('');
  lines.push(col(C.bold + C.cyan, '  PURPCLAW TUI — RUN NEW TASK'));
  lines.push(col(C.dim, '  ─────────────────────────────────────────────────────────────'));
  lines.push('');
  lines.push(col(C.bold, '  Use the CLI to run tasks:'));
  lines.push('');
  lines.push(col(C.white, '    purpclaw task "<goal>"'));
  lines.push(col(C.dim, '    purpclaw task "<goal>" --no-verify'));
  lines.push(col(C.dim, '    purpclaw task "<goal>" --json'));
  lines.push(col(C.dim, '    purpclaw task "<goal>" --harness claude'));
  lines.push('');
  lines.push(col(C.bold, '  Or from TUI:'));
  lines.push(col(C.dim, '    Not yet implemented — connect stdin reader here.'));
  lines.push('');
  lines.push(col(C.dim, '  [1] Dashboard  [2] Tasks  [q] Quit'));
  return lines.join('\n');
}

function renderScreen() {
  switch (currentScreen) {
    case 1: return renderDashboard();
    case 2: return renderTaskList();
    case 3: return renderTaskView();
    case 4: return renderMemory();
    case 5: return renderRunNew();
    default: return renderDashboard();
  }
}

// ── Blessed TUI (if available) ──────────────────────────────────────────────

function initBlessed() {
  if (!usingBlessed) return;
  screen = blessed.screen({ smartCSR: true, title: 'PURPCLAW TUI' });
  layout = blessed.box({ parent: screen, width: '100%', height: '100%', scrollable: true });
  screen.key(['q', 'C-c'], () => process.exit(0));
  screen.key(['1'], () => { currentScreen = 1; refreshData(); renderBlessed(); });
  screen.key(['2'], () => { currentScreen = 2; renderBlessed(); });
  screen.key(['3'], () => { currentScreen = 3; renderBlessed(); });
  screen.key(['4'], () => { currentScreen = 4; renderBlessed(); });
  screen.key(['5'], () => { currentScreen = 5; renderBlessed(); });
  screen.key(['r'], () => { refreshData(); renderBlessed(); });
  screen.key(['enter'], () => {
    if (currentScreen === 2 && sessions.length > 0) {
      selectedTask = sessions[0];
      currentScreen = 3;
      renderBlessed();
    }
  });
  refreshData();
  renderBlessed();
}

function renderBlessed() {
  if (!usingBlessed || !layout) return;
  layout.setContent(renderScreen());
  screen.render();
}

// ── Console mode (fallback) ─────────────────────────────────────────────────

function runConsoleMode() {
  console.clear();
  console.log(col(C.bold + C.cyan, '\n  PURPCLAW TUI [console mode]'));
  console.log(col(C.dim, '  Blessed not available — run in a proper terminal for full TUI.\n'));
  refreshData();
  console.log(renderDashboard());
  console.log(col(C.yellow, '\n  [r] refresh  [q] quit'));
  process.stdin.setRawMode = false;
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (key) => {
    if (key === 'q' || key === '\u0003') { console.log(col(C.dim, '\n  Goodbye.\n')); process.exit(0); }
    if (key === 'r') { console.clear(); refreshData(); console.log(renderDashboard()); }
    if (key === '1') { currentScreen = 1; console.clear(); console.log(renderDashboard()); }
    if (key === '2') { currentScreen = 2; console.clear(); console.log(renderTaskList()); }
    if (key === '3') { currentScreen = 3; console.clear(); console.log(renderTaskView()); }
    if (key === '4') { currentScreen = 4; console.clear(); console.log(renderMemory()); }
    if (key === '5') { currentScreen = 5; console.clear(); console.log(renderRunNew()); }
  });
}

// ── Main ────────────────────────────────────────────────────────────────────

if (usingBlessed) {
  initBlessed();
} else {
  runConsoleMode();
}
