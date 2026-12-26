/**
 * PURPCLAW TUI — lib/tui/index.js
 * ================================
 * Blessed-based terminal UI matching the "One Mission / Many Lenses" mockup.
 *
 * Layout:
 *   [HEADER — 3 rows]
 *   [OPERATION BANNER — 4 rows]
 *   [STATS BAR — 1 row]
 *   [LEFT SIDEBAR 26ch] | [MAIN CONTENT AREA] | [RIGHT SIDEBAR 22ch]
 *   [ACTIVITY STREAM + COMMAND CONSOLE — bottom 8 rows]
 *   [STATUS BAR — 1 row]
 *
 * Keybindings:
 *   F1-F10    switch panels
 *   Tab       cycle panels
 *   Enter     select / activate
 *   /         focus command console
 *   Q         quit
 *   ↑↓        scroll activity stream
 */

'use strict';

const { C, LAYOUT } = require('../ui-tokens');

// ── ANSI helpers (no blessed colour support for arbitrary hex) ───────────────
function col(fg, s) {
  if (!process.stdout.isTTY) return s;
  // Map hex fg → ANSI 16-colour
  const MAP = {
    '#000000': '0', '#0000FF': '4', '#00FF00': '2', '#FF0000': '1',
    '#FFFF00': '3', '#FF00FF': '5', '#00FFFF': '6', '#F0F0F0': '7',
    '#888888': '8', '#444444': '7', '#005500': '2', '#003300': '2',
    '#0000AA': '4', '#00CC00': '2', '#CC0000': '1', '#CCCC00': '3',
  };
  const c = MAP[fg] || '7';
  return `\x1b[38;5;${c}m${s}\x1b[0m`;
}

function col256(r, g, b, s) {
  if (!process.stdout.isTTY) return s;
  const ri = Math.round(r / 51);
  const gi = Math.round(g / 51);
  const bi = Math.round(b / 51);
  const idx = 16 + ri * 36 + gi * 6 + bi;
  return `\x1b[38;5;${idx}m${s}\x1b[0m`;
}

const F = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  cyan:   '\x1b[36m',
  green:  '\x1b[32m',
  yellow: '\x1b[33m',
  red:    '\x1b[31m',
  blue:   '\x1b[34m',
  magenta:'\x1b[35m',
  white:  '\x1b[37m',
  gray:   '\x1b[90m',
};

const t = (c, s) => process.stdout.isTTY ? `${F[c]}${s}${F.reset}` : s;
const tb = (c, s) => process.stdout.isTTY ? `${F.bold}${F[c]}${s}${F.reset}` : s;

// ── Box drawing ───────────────────────────────────────────────────────────
const B = {
  tl: '╔', tr: '╗', bl: '╚', br: '╝',
  h:  '═', v: '║',
  jt: '╠', jb: '╣',
  lh: '╟', rh: '╢',
  hd: '┄', vd: '┊',
};

function boxTop(w)    { return `${t('magenta',B.tl)}${t('magenta',B.h.repeat(w-2))}${t('magenta',B.tr)}`; }
function boxBot(w)   { return `${t('magenta',B.bl)}${t('magenta',B.h.repeat(w-2))}${t('magenta',B.br)}`; }
function boxMid(w)   { return `${t('magenta',B.jt)}${t('magenta',B.h.repeat(w-2))}${t('magenta',B.jt)}`; }
function boxRow(w, content, lpad=0, rpad=0) {
  const bare = content.replace(/\x1b\[[0-9;]*m/g,'');
  const inner = w - 2 - lpad - rpad;
  const padded = content + ' '.repeat(Math.max(0, inner - bare.length - lpad));
  return `${t('magenta',B.v)}${' '.repeat(lpad)}${padded}${' '.repeat(rpad)}${t('magenta',B.v)}`;
}

// ── Data fetcher ───────────────────────────────────────────────────────────
async function fetchMissionData() {
  return new Promise(resolve => {
    const http = require('http');
    const req = http.get({ hostname: '127.0.0.1', port: parseInt(process.env.CONTEXT_PORT || '7881', 10), path: '/api/status', timeout: 2000 }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(2000, () => { req.destroy(); resolve(null); });
  });
}

function fetchMetrics() {
  return new Promise(resolve => {
    const http = require('http');
    const req = http.get({ hostname: '127.0.0.1', port: parseInt(process.env.METRICS_PORT || '7890', 10), path: '/metrics', timeout: 2000 }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(2000, () => { req.destroy(); resolve(null); });
  });
}

// ── Mock data builder ─────────────────────────────────────────────────────
function buildMockData(overrides = {}) {
  const now = new Date();
  const ts = now.toTimeString().slice(0,8);
  return {
    version: 'v0.5.0',
    uptime: '0d 0h 0m',
    timestamp: now.toISOString(),
    header: {
      title: 'PURPCLAW',
      subtitle: 'ONE MISSION / MANY LENSES',
      nav: ['MISSION CONTROL', 'COMMAND ROOM', 'MOCHI // COMPANION'],
    },
    operation: {
      name: 'PURPLE DAWN',
      state: 'ACTIVE',
      agents: 'Agents hungry.',
      directive: 'Expand truth. Extract signal. Protect sovereignty.',
      focus: 'Build + Defend + Evolve',
    },
    systemStats: {
      agents: { value: 27, online: 27 },
      tools: { value: 6 },
      services: { total: 32, online: 32 },
      events: { count: 1842 },
      errors: { count: 0 },
      memory: { used: '1.24 TB', pct: 62 },
      truthScore: { value: 93.7 },
      reliability: { value: 99.986 },
      stress: { value: 18 },
    },
    companionChorus: {
      harmony: 87,
      online: true,
      species: 'Mochi',
      tagline: "It's watching.",
      weather: '18°C',
    },
    mode: {
      current: 'OPERATIONAL',
      route: 'Optimized',
      operational: true,
    },
    activityStream: [
      { time: '21:41', type: 'agent',   message: 'Hoshi: Launched auto research cycle * *' },
      { time: '21:39', type: 'heist',   message: 'DataHoard_77: Ready when you are, boss.' },
      { time: '21:36', type: 'heist',   message: 'Approved heist: Darkvault_90' },
      { time: '21:33', type: 'system',  message: 'Memory compression run 27@ Heist 6' },
      { time: '21:30', type: 'system',  message: 'Updated routing policy' },
      { time: '21:28', type: 'agent',   message: 'Agent online: Raven-9' },
      { time: '21:25', type: 'system',  message: 'Truth check passed' },
      { time: '21:22', type: 'heist',   message: 'Heist successful. Loot acquired.' },
      { time: '21:20', type: 'system',  message: 'Auto-research cycle complete' },
      { time: '21:18', type: 'system',  message: 'Improved 3 modules' },
    ],
    truthCards: [
      { label: 'SOURCE VALIDITY',    value: 95,  grade: 'HIGH', sublabel: 'Data Provenance' },
      { label: 'DATA PROVENANCE',   value: 91,  grade: 'HIGH', sublabel: 'Context Alignment' },
      { label: 'CONTEXT ALIGNMENT', value: 94,  grade: 'HIGH', sublabel: 'Bias Detection' },
      { label: 'BIAS DETECTION',    value: 12,  grade: 'LOW',  sublabel: 'Synthesis Quality' },
      { label: 'SYNTHESIS QUALITY',value: 92,  grade: 'EXCELLENT', sublabel: 'Evolution Path' },
    ],
    jobs: [
      { id: '4521', type: 'Heist',      target: 'Darkvault_90',  status: 'ok',  time: '21:42', owner: 'sov/root',  progress: null },
      { id: '4522', type: 'Research',    target: 'SignalFuze',    status: 'ok',  time: '21:43', owner: 'sov/root',  progress: null },
      { id: '4523', type: 'Model Eval', target: 'Omega',         status: 'ok',  time: '21:44', owner: 'sov/root',  progress: null },
    ],
    services: [
      { name: 'Core Services', count: 9 },
      { name: 'Data Services', count: 7 },
      { name: 'Edge Services', count: 4 },
      { name: 'AI Services',   count: 3 },
    ],
    agentStats: [
      { name: 'Hoshi',    division: 'INTELLIGENCE', status: 'RUNNING', jobs: 3 },
      { name: 'Raven-9',  division: 'INTELLIGENCE', status: 'RUNNING', jobs: 2 },
      { name: 'DataHoard', division: 'OPERATIONS',   status: 'RUNNING', jobs: 1 },
      { name: 'Gary',     division: 'ENGINEERING',   status: 'IDLE',    jobs: 0 },
    ],
    navTabs: [
      { key: 'F1',  label: 'Help' },
      { key: 'F2',  label: 'Mission' },
      { key: 'F3',  label: 'Agents' },
      { key: 'F4',  label: 'Omni' },
      { key: 'F5',  label: 'Memory' },
      { key: 'F6',  label: 'Evolution' },
      { key: 'F7',  label: 'Awaken' },
      { key: 'F8',  label: 'Services' },
      { key: 'F9',  label: 'Mochi' },
      { key: 'F10', label: 'Settings' },
      { key: 'Q',   label: 'Quit' },
    ],
    bottomBar: {
      hint:   'T/L Navigate  ENTER Select  TAB Next Panel  SPACE Awaken',
      prompt: 'Type Command  _? Context Help',
      version: 'PurpClaw TUI v0.5.0',
      tagline: "Built for Sovereignty.",
    },
    currentPanel: 'overview',
    commandInput: '',
    ...overrides,
  };
}

// ── Renderer ───────────────────────────────────────────────────────────────
class TUIRenderer {
  constructor(data) {
    this.data = data;
    this.width  = process.stdout.columns || 120;
    this.height = process.stdout.rows    || 40;
    this.W = this.width;
    this.H = this.height;
  }

  // ── Layout constants ────────────────────────────────────────────────────
  get HDR_H()   { return 3; }  // header
  get OP_H()    { return 4; }  // operation banner
  get STAT_H()  { return 1; }  // stats bar
  get SIDE_W()  { return 26; } // left sidebar
  get RIGHT_W() { return 22; } // right sidebar
  get FOOT_H()  { return 9; }  // activity + console
  get STATBAR_H(){ return 1; }  // status bar
  get MAIN_Y()  { return this.HDR_H + this.OP_H + this.STAT_H; }
  get MAIN_H()  { return this.H - this.MAIN_Y - this.FOOT_H - this.STATBAR_H; }

  // ── Main render ────────────────────────────────────────────────────────
  render() {
    const { W, H } = this;
    const data = this.data;
    const lines = [];

    lines.push(...this.renderHeader());
    lines.push(...this.renderOperationBanner());
    lines.push(...this.renderStatsBar());
    lines.push(...this.renderMainArea());
    lines.push(...this.renderFooter());
    lines.push(...this.renderStatusBar());

    // Pad to terminal height
    while (lines.length < H) lines.push(' '.repeat(W));
    if (lines.length > H) lines.length = H;

    process.stdout.write('\x1b[H'); // home cursor
    process.stdout.write('\x1b[J'); // clear screen from cursor
    for (const line of lines) {
      process.stdout.write(line.slice(0, W) + '\n');
    }
  }

  // ── Header (3 rows) ────────────────────────────────────────────────────
  renderHeader() {
    const W = this.W;
    const row = (content) => t('magenta', B.v) + content + ' '.repeat(Math.max(0, W-1-(content.replace(/\x1b\[[0-9;]*m/g,'').length))) + t('magenta', B.v);
    const div = (c, s) => t(c, s);

    // Row 0: version + nav links + time
    const now = new Date();
    const timeStr = now.toTimeString().slice(0,8);
    const r0 = [
      div('gray', '  PURPCLAW TUI'),
      div('gray', '  v0.5.0'),
      div('gray', '  '),
      div('blue',   'MISSION CONTROL'),
      div('gray',   '  /  '),
      div('blue',   'COMMAND ROOM'),
      div('gray',   '  /  '),
      div('blue',   'MOCHI // COMPANION'),
      div('gray',   '  ONLINE'),
      ' '.repeat(Math.max(1, W - 90 - timeStr.length)),
      div('gray', timeStr),
    ].join('');

    // Row 1: separator line
    const r1 = t('magenta', B.tl) + t('magenta', B.h.repeat(W-2)) + t('magenta', B.tr);

    // Row 2: subtitle / tagline
    const subtitle = '  ONE MISSION / MANY LENSES  ';
    const r2 = [
      div('magenta', B.v),
      div('gray', subtitle),
      ' '.repeat(Math.max(0, W - subtitle.length - 2)),
      div('magenta', B.v),
    ].join('');

    return [
      r0.padEnd(W-1, ' ').slice(0,W-1) + t('magenta', B.v),
      r1,
      r2.slice(0,W-1) + t('magenta', B.v),
    ];
  }

  // ── Operation banner (4 rows) ───────────────────────────────────────────
  renderOperationBanner() {
    const W = this.W;
    const op = this.data.operation;
    const leftW = this.SIDE_W;
    const mainW = W - leftW - this.RIGHT_W - 2; // -2 for separators

    const pad = (s, n) => (s + ' '.repeat(n)).slice(0,n);
    const div = (c, s) => t(c, s);

    const leftLines = [
      pad(`  OPERATION: ${op.name}`, leftW - 2),
      pad(`  STATE: ${op.state}`, leftW - 2),
      pad(`  ${op.agents}`, leftW - 2),
      pad(`  Directive: ${op.directive}`, leftW - 2),
      pad(`  Focus: ${op.focus}`, leftW - 2),
    ];

    const mainLines = [
      pad(`  SYSTEM STATUS`, mainW - 2),
      pad(`  All services operational`, mainW - 2),
      pad(`  Full system activation.`, mainW - 2),
      pad(`  Agents hungry.`, mainW - 2),
    ];

    const rightLines = [
      pad(`  ${this.data.companionChorus.species} Chorus`, this.RIGHT_W - 2),
      pad(`  Harmony: ${this.data.companionChorus.harmony}%`, this.RIGHT_W - 2),
      pad(`  ${this.data.companionChorus.tagline}`, this.RIGHT_W - 2),
      pad(`  ${this.data.companionChorus.weather}`, this.RIGHT_W - 2),
    ];

    const sep = (c) => div(c, B.v);

    const rows = [];
    for (let i = 0; i < 4; i++) {
      const l = leftLines[i] || '';
      const m = mainLines[i] || '';
      const r = rightLines[i] || '';
      const rowStr = [
        div('blue', B.v),
        ' '.repeat(1),
        l,
        ' '.repeat(1),
        sep('blue'),
        ' '.repeat(1),
        m,
        ' '.repeat(1),
        sep('blue'),
        ' '.repeat(1),
        r,
        ' '.repeat(1),
        div('blue', B.v),
      ].join('');
      rows.push(rowStr.slice(0, W-1) + div('blue', B.v));
    }

    // Separator after banner
    rows.push(t('magenta', B.jt) + t('magenta', B.h.repeat(W-2)) + t('magenta', B.jt));
    return rows;
  }

  // ── Stats bar (1 row) ──────────────────────────────────────────────────
  renderStatsBar() {
    const W = this.W;
    const s = this.data.systemStats;
    const stats = [
      { label: 'AGENTS', value: String(s.agents.value), color: 'green' },
      { label: 'TOOLS', value: String(s.tools.value), color: 'green' },
      { label: 'SERVICES', value: `${s.services.online}/${s.services.total}`, color: 'green' },
      { label: 'EVENTS', value: String(s.events.count), color: 'white' },
      { label: 'ERRORS', value: String(s.errors.count), color: 'red' },
      { label: 'MEMORY', value: s.memory.used, color: 'white' },
      { label: 'TRUTH', value: `${s.truthScore.value}%`, color: 'green' },
      { label: 'RELIABILITY', value: `${s.reliability.value}%`, color: 'green' },
      { label: 'STRESS', value: `${s.stress.value}%`, color: s.stress.value > 50 ? 'red' : 'yellow' },
    ];

    const div = (c, s) => t(c, s);
    const parts = [div('blue', B.v) + ' '];

    let pos = 2;
    for (const stat of stats) {
      const label = stat.label.padEnd(10);
      const value = stat.value.padStart(6);
      const cell = `${div('blue', label)}${div('white', value)}`;
      const cellStr = ` ${cell} `;
      if (pos + cellStr.length < W - 30) {
        parts.push(cellStr);
        pos += cellStr.length + 1;
      }
    }

    // Right side: uptime
    const upStr = `UPTIME ${this.data.uptime}`;
    const upPad = Math.max(0, W - pos - upStr.length - 3);
    parts.push(' '.repeat(upPad));
    parts.push(div('gray', upStr));
    parts.push(' ' + div('blue', B.v));

    return [parts.join('').slice(0,W-1) + div('blue', B.v)];
  }

  // ── Main area (sidebar + content + right sidebar) ───────────────────────
  renderMainArea() {
    const W = this.W;
    const H = this.MAIN_H;
    const sideW = this.SIDE_W;
    const rightW = this.RIGHT_W;
    const mainW = W - sideW - rightW - 4;
    const div = (c, s) => t(c, s);

    const lines = [];

    for (let y = 0; y < H; y++) {
      const leftContent  = this.renderSidebarRow(y, sideW);
      const mainContent  = this.renderMainRow(y, mainW);
      const rightContent = this.renderRightRow(y, rightW);

      const line = [
        div('blue', B.v), ' ',
        leftContent.padEnd(sideW - 2),
        ' ', div('blue', B.v), ' ',
        mainContent.padEnd(mainW - 2),
        ' ', div('blue', B.v), ' ',
        rightContent.padEnd(rightW - 2),
        ' ', div('blue', B.v),
      ].join('');

      lines.push(line.slice(0, W-1) + div('blue', B.v));
    }

    // Bottom separator
    lines.push(t('magenta', B.jt) + t('magenta', B.h.repeat(W-2)) + t('magenta', B.jt));
    return lines;
  }

  renderSidebarRow(y, W) {
    const panel = this.data.currentPanel;
    const tabs = this.data.navTabs;
    const panelMap = { overview: 0, agents: 1, tower: 2, omni: 3, memory: 4, evolution: 5, awaken: 6, services: 7, mochi: 8, settings: 9 };
    const activeIdx = panelMap[panel] ?? 0;

    const panelTitles = [
      { key: 'F1',  label: 'Help' },
      { key: 'F2',  label: 'Mission' },
      { key: 'F3',  label: 'Agents' },
      { key: 'F4',  label: 'Omni' },
      { key: 'F5',  label: 'Memory' },
      { key: 'F6',  label: 'Evolution' },
      { key: 'F7',  label: 'Awaken' },
      { key: 'F8',  label: 'Services' },
      { key: 'F9',  label: 'Mochi' },
      { key: 'F10', label: 'Settings' },
      { key: 'Q',   label: 'Quit' },
    ];

    const lineH = Math.floor((this.MAIN_H - 2) / panelTitles.length);

    // Title rows at top of sidebar
    if (y === 0) {
      return t('magenta', '  NAVIGATION');
    }
    if (y === 1) {
      return t('gray', '  ' + '─'.repeat(W-4));
    }

    const tabIdx = y - 2;
    if (tabIdx >= 0 && tabIdx < panelTitles.length) {
      const tab = panelTitles[tabIdx];
      const isActive = tabIdx === activeIdx;
      const marker = isActive ? '▶' : ' ';
      const prefix = `${t('blue', marker)}  ${tab.key.padEnd(4)}`;
      const content = tab.label;
      if (isActive) {
        return `${t('white', prefix)}${t('white', content)}`;
      }
      return `${t('gray', prefix)}${t('gray', content)}`;
    }

    return '';
  }

  renderMainRow(y, W) {
    const panel = this.data.currentPanel;
    const div = (c, s) => t(c, s);

    if (y === 0) {
      return div('magenta', '  ' + (panel.toUpperCase() + '  ').padEnd(W-4, '─'));
    }
    if (y === 1) return '';

    switch(panel) {
      case 'overview': return this.renderOverviewPanel(y - 2, W);
      case 'agents':   return this.renderAgentsPanel(y - 2, W);
      case 'tower':    return this.renderTowerPanel(y - 2, W);
      case 'omni':     return this.renderOmniPanel(y - 2, W);
      case 'memory':   return this.renderMemoryPanel(y - 2, W);
      case 'services': return this.renderServicesPanel(y - 2, W);
      default:         return this.renderDefaultPanel(y - 2, W, panel);
    }
  }

  renderRightRow(y, W) {
    const truthCards = this.data.truthCards;
    const jobs = this.data.jobs;
    const div = (c, s) => t(c, s);

    if (y === 0) {
      return div('magenta', '  TRUTH CARDS'.padEnd(W-2));
    }
    if (y === 1) return div('gray', '  ' + '─'.repeat(W-4));

    const tcIdx = y - 2;
    if (tcIdx >= 0 && tcIdx < truthCards.length) {
      const tc = truthCards[tcIdx];
      const gradeColor = tc.grade === 'HIGH' || tc.grade === 'EXCELLENT' || tc.grade === 'HIGH INTEGRITY'
        ? 'green' : tc.grade === 'LOW' ? 'yellow' : 'white';
      const label = tc.label.slice(0, W - 12);
      const value = String(tc.value).padStart(5);
      return `${t('gray', label)}${t(gradeColor, value)}${t('gray', '%')}`;
    }

    const jobOffset = 2 + truthCards.length;
    if (y === jobOffset) {
      return div('magenta', '  JOBS'.padEnd(W-2));
    }
    if (y === jobOffset + 1) return div('gray', '  ' + '─'.repeat(W-4));

    const ji = y - jobOffset - 2;
    if (ji >= 0 && ji < jobs.length) {
      const job = jobs[ji];
      const typeColor = job.type === 'Heist' ? 'red' : job.type === 'Research' ? 'blue' : 'white';
      return `${t('gray', '#'+job.id+' ')}${t(typeColor, job.type.padEnd(10))}${t('white', job.target.slice(0,W-20))}`;
    }

    return '';
  }

  renderOverviewPanel(y, W) {
    const s = this.data.systemStats;
    const div = (c, s) => t(c, s);
    const rows = [
      { label: 'Cognitive Spine', value: `${s.agents.online}/${s.agents.value} agents online` },
      { label: 'Memory Integrity', value: `${s.truthScore.value}% truth score` },
      { label: 'Data Provenance', value: `${s.reliability.value}% reliable` },
      { label: 'System Stress', value: `${s.stress.value}%` },
      { label: 'Memory Util', value: `${s.memory.pct}% (${s.memory.used})` },
      { label: 'Services', value: `${s.services.online}/${s.services.total} up` },
      { label: 'Events (24H)', value: `${s.events.count}` },
      { label: 'Errors (24H)', value: `${s.errors.count}` },
    ];

    if (y < 0 || y >= rows.length) return '';
    const row = rows[y];
    return `${t('gray', '  '+row.label.padEnd(20))}${t('white', row.value)}`;
  }

  renderAgentsPanel(y, W) {
    const agents = this.data.agentStats;
    const div = (c, s) => t(c, s);
    if (y < 0) return '';
    if (y === 0) return div('magenta', '  NAME'.padEnd(14) + 'DIVISION'.padEnd(14) + 'STATUS'.padEnd(10) + 'JOBS');
    if (y - 1 < agents.length) {
      const a = agents[y - 1];
      const statusColor = a.status === 'RUNNING' ? 'green' : a.status === 'IDLE' ? 'yellow' : 'white';
      return `  ${t('white', a.name.padEnd(12))}${t('gray', a.division.padEnd(14))}${t(statusColor, a.status.padEnd(10))}${t('white', String(a.jobs))}`;
    }
    return '';
  }

  renderTowerPanel(y, W) {
    const div = (c, s) => t(c, s);
    const rows = [
      '  Agent Tower Directive:',
      '  Expand truth. Extract signal.',
      '  Protect sovereignty.',
      '',
      '  TOWER STATE: ACTIVE',
      '  Spawned agents: 4',
      '  Running jobs: 6',
      '',
      '  [Last spawn: Raven-9 21:28]',
      '  [Last job: #4523 Omega eval]',
    ];
    if (y < 0 || y >= rows.length) return '';
    return rows[y] ? t('white', rows[y]) : '';
  }

  renderOmniPanel(y, W) {
    const div = (c, s) => t(c, s);
    const truth = this.data.truthCards;
    if (y === 0) return div('green', '  OMNI TRUTH CHECKS');
    if (y === 1) return '';
    if (y - 2 < truth.length) {
      const tc = truth[y - 2];
      const gradeColor = tc.grade === 'HIGH' || tc.grade === 'EXCELLENT' ? 'green' : tc.grade === 'LOW' ? 'yellow' : 'white';
      return `  ${t('gray', tc.label.padEnd(18))}  ${t(gradeColor, String(tc.value).padStart(5))}${t('gray', '%')}`;
    }
    return '';
  }

  renderMemoryPanel(y, W) {
    const div = (c, s) => t(c, s);
    const rows = [
      '  MEMORY SPINE STATUS',
      '',
      `  Util: ${this.data.systemStats.memory.pct}% (${this.data.systemStats.memory.used})`,
      `  Integrity: ${this.data.systemStats.truthScore.value}%`,
      `  Nodes: 27`,
      `  Sessions: 5 active`,
      '',
      '  [Memory compression: ON]',
      '  [Next cycle: 21:47]',
    ];
    if (y < 0 || y >= rows.length) return '';
    return rows[y] ? t('white', rows[y]) : '';
  }

  renderServicesPanel(y, W) {
    const svcs = this.data.services;
    const div = (c, s) => t(c, s);
    if (y < 0) return '';
    if (y === 0) return div('green', '  SERVICE RADAR');
    if (y === 1) return '';
    if (y - 2 < svcs.length) {
      const svc = svcs[y - 2];
      return `  ${t('white', svc.name.padEnd(16))}  ${t('green', `${svc.count} UP`)}`;
    }
    return '';
  }

  renderDefaultPanel(y, W, panel) {
    const div = (c, s) => t(c, s);
    const rows = [
      `  Panel: ${panel.toUpperCase()}`,
      '',
      '  [F1-F10] Navigate panels',
      '  [TAB]    Next panel',
      '  [Q]      Quit',
      '  [/]      Command console',
      '',
      '  Built for Sovereignty.',
    ];
    if (y < 0 || y >= rows.length) return '';
    return rows[y] ? t('white', rows[y]) : '';
  }

  // ── Footer (activity stream + command console) ─────────────────────────
  renderFooter() {
    const W = this.W;
    const H = this.FOOT_H;
    const streamH = Math.floor(H * 0.65);
    const consoleH = H - streamH - 1;
    const streamW = Math.floor(W * 0.6);
    const consoleW = W - streamW - 1;
    const div = (c, s) => t(c, s);

    const lines = [];

    // Top border of footer
    lines.push(t('magenta', B.jt) + t('magenta', B.h.repeat(W-2)) + t('magenta', B.jt));

    for (let y = 0; y < H; y++) {
      const isStreamArea = y < streamH;
      const isConsoleArea = y === streamH;
      const isInput = y === streamH + consoleH;

      if (isStreamArea) {
        const actIdx = y;
        const acts = this.data.activityStream;
        let leftContent = '';
        if (actIdx < acts.length) {
          const act = acts[actIdx];
          const typeColor = act.type === 'agent' ? 'cyan' : act.type === 'heist' ? 'yellow' : 'gray';
          leftContent = `  ${t('gray', act.time)}  ${t(typeColor, act.message)}`;
        }
        const rightX = streamW + 1;
        const consoleY = y; // 0-indexed within console area
        let rightContent = '';
        if (consoleY < 2) {
          const cmds = this.data.commandHistory || [];
          if (cmds[consoleY]) {
            rightContent = `  ${t('gray', cmds[consoleY].time)}  ${t('white', cmds[consoleY].message)}`;
          } else if (consoleY === 1) {
            rightContent = t('gray', '  Recent commands...');
          }
        }

        const line = [
          div('blue', B.v), ' ',
          leftContent.padEnd(streamW - 2),
          ' ', div('blue', B.v), ' ',
          rightContent.padEnd(consoleW - 2),
          ' ', div('blue', B.v),
        ].join('');
        lines.push(line.slice(0, W-1) + div('blue', B.v));
      } else if (isConsoleArea) {
        // Separator between stream and console
        const streamLabel = div('gray', '  ACTIVITY STREAM [LIVE]');
        const consoleLabel = div('gray', '  COMMAND CONSOLE [TYPE: /HELP]  MODE: COMMAND');
        const line = [
          div('blue', B.v), ' ',
          streamLabel.padEnd(streamW - 2),
          ' ', div('blue', B.v), ' ',
          consoleLabel.padEnd(consoleW - 2),
          ' ', div('blue', B.v),
        ].join('');
        lines.push(line.slice(0, W-1) + div('blue', B.v));
      } else if (isInput) {
        // Command input line
        const prompt = '> ';
        const input = this.data.commandInput + '_';
        const line = [
          div('green', B.v), ' ',
          div('gray', prompt),
          t('white', input),
          ' '.repeat(Math.max(0, W - prompt.length - input.length - 4)),
          ' ', div('blue', B.v),
        ].join('');
        lines.push(line.slice(0, W-1) + div('blue', B.v));
      } else {
        lines.push(div('blue', B.v) + ' '.repeat(W-2) + div('blue', B.v));
      }
    }

    return lines;
  }

  // ── Status bar ─────────────────────────────────────────────────────────
  renderStatusBar() {
    const W = this.W;
    const bb = this.data.bottomBar;
    const div = (c, s) => t(c, s);
    const content = [
      div('gray', bb.hint.padEnd(Math.floor(W * 0.55))),
      div('white', bb.prompt.padEnd(Math.floor(W * 0.25))),
      div('gray', bb.version.padEnd(20)),
      div('magenta', bb.tagline),
    ].join(' ');
    return [content.slice(0, W-1) + div('blue', B.v)];
  }
}

// ── TUI Controller ────────────────────────────────────────────────────────
class PurpClawTUI {
  constructor() {
    this.data = buildMockData();
    this.running = false;
    this.activeTabIndex = 0;
    this.tabOrder = ['overview', 'agents', 'tower', 'omni', 'memory', 'evolution', 'awaken', 'services', 'mochi', 'settings'];
    this.commandInput = '';
  }

  async init() {
    // Try to fetch real data from running services
    try {
      const live = await fetchMissionData();
      if (live) {
        // Merge live data into mock structure
        this.data = buildMockData(live);
      }
    } catch { /* use mock */ }

    // Hide cursor
    process.stdout.write('\x1b[?25l');
    process.stdout.write('\x1b[2J');
    process.stdout.write('\x1b[H');

    this.running = true;
    this.render();

    // Refresh every 5 seconds
    this._refreshInterval = setInterval(() => this.refresh(), 5000);
  }

  render() {
    try {
      const r = new TUIRenderer(this.data);
      r.render();
    } catch(e) {
      // If render fails (e.g. terminal too small), fallback to plain
      process.stdout.write('\x1b[2J');
      process.stdout.write('\x1b[H');
      console.log('PURPCLAW TUI — Press Ctrl+C to exit');
      console.log(`Panel: ${this.data.currentPanel}`);
      console.log(`Agents: ${this.data.systemStats.agents.online}/${this.data.systemStats.agents.value}`);
      console.log(`Services: ${this.data.systemStats.services.online}/${this.data.systemStats.services.total}`);
    }
  }

  async refresh() {
    try {
      const live = await fetchMissionData();
      if (live) {
        this.data = buildMockData(live);
      }
    } catch { /* keep previous */ }
    if (this.running) this.render();
  }

  shutdown() {
    this.running = false;
    if (this._refreshInterval) clearInterval(this._refreshInterval);
    process.stdout.write('\x1b[?25h'); // show cursor
    process.stdout.write('\x1b[2J');
    process.stdout.write('\x1b[H');
    console.log('\n  PURPCLAW TUI — goodbye, sovereign.\n');
  }

  switchPanel(panel) {
    this.data.currentPanel = panel;
    this.render();
  }

  handleKey(key) {
    const keyMap = {
      'f1': 'overview', 'f2': 'mission', 'f3': 'agents', 'f4': 'omni',
      'f5': 'memory', 'f6': 'evolution', 'f7': 'awaken', 'f8': 'services',
      'f9': 'mochi', 'f10': 'settings',
    };

    if (keyMap[key]) {
      this.switchPanel(keyMap[key]);
    } else if (key === 'tab') {
      this.activeTabIndex = (this.activeTabIndex + 1) % this.tabOrder.length;
      this.switchPanel(this.tabOrder[this.activeTabIndex]);
    } else if (key === 'q' || key === 'ctrl-c') {
      this.shutdown();
      process.exit(0);
    } else if (key === 'backspace') {
      this.commandInput = this.commandInput.slice(0, -1);
      this.data.commandInput = this.commandInput;
      this.render();
    } else if (key === 'enter') {
      if (this.commandInput.trim()) {
        // :act <bubbleId> [n|action] — per-bubble action rail picker.
        // tryDispatch returns null when the buffer is NOT an :act command,
        // in which case we fall through to the existing echo behaviour.
        const tuiAct = require('./act');
        tuiAct.tryDispatch(this.commandInput, {
          sessionId: this.data && this.data.sessionId,
          bubbleRole: 'assistant',
          ttsState: 'IDLE',
        }).then(result => {
          if (result === null) {
            // Not an :act command — existing echo + history behaviour.
            this.data.commandHistory = [
              { time: new Date().toTimeString().slice(0,5), message: this.commandInput },
              ...(this.data.commandHistory || []),
            ].slice(0, 10);
          } else {
            // :act path — push the picker/result into the activity stream.
            const stream = (this.data && this.data.activityStream) || [];
            this.data.activityStream = [
              { time: new Date().toTimeString().slice(0,5), kind: result.kind, text: result.text },
              ...stream,
            ].slice(0, 20);
          }
          this.commandInput = '';
          this.data.commandInput = '';
          this.render();
        }).catch(() => {
          this.commandInput = '';
          this.data.commandInput = '';
          this.render();
        });
      } else {
        this.render();
      }
    } else if (key.length === 1) {
      this.commandInput += key;
      this.data.commandInput = this.commandInput;
      this.render();
    }
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────
function launch() {
  const tui = new PurpClawTUI();

  // Setup raw mode for keyboard input
  const readline = require('readline');
  readline.emitKeypressEvents(process.stdin);

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }

  process.stdin.on('keypress', (str, key) => {
    if (key.ctrl && key.name === 'c') {
      tui.shutdown();
      process.exit(0);
      return;
    }
    const k = key.name || str || '';
    if (key.shift && /^[A-Z]$/.test(k)) {
      tui.handleKey('shift-' + k.toLowerCase());
    } else {
      tui.handleKey(k.toLowerCase());
    }
  });

  // Handle resize
  process.on('resize', () => tui.render());

  tui.init().catch(e => {
    console.error('TUI init failed:', e.message);
    process.exit(1);
  });

  return tui;
}

module.exports = { launch, PurpClawTUI, TUIRenderer, buildMockData };
