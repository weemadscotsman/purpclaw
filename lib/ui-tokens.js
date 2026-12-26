/**
 * PURPCLAW UI Design Tokens
 * =========================
 * Single source of truth for CLI, TUI, and Web UI.
 * All three surfaces share the same colour palette, layout grid, and data model.
 *
 * Design reference: "One Mission / Many Lenses" — terminal aesthetic
 *   BG: pure black  |  BLUE: borders, labels, info  |  GREEN: online, success
 *   RED: errors     |  YELLOW: warnings  |  WHITE: primary text
 */

'use strict';

// ── Colour palette ─────────────────────────────────────────────────────────
const C = {
  // Backgrounds
  bg:         '#000000',
  bgDim:      '#050505',
  bgPanel:    '#0a0a0a',
  bgElevated: '#111111',

  // Borders & separators
  border:     '#0000FF',
  borderDim: '#0000AA',
  separator:  '#003300',

  // Accent colours
  blue:    '#0000FF',
  blueDim: '#0000AA',
  green:   '#00FF00',
  greenDim:'#00CC00',
  red:     '#FF0000',
  redDim:  '#CC0000',
  yellow:  '#FFFF00',
  yellowDim:'#CCCC00',
  cyan:    '#00FFFF',
  magenta: '#FF00FF',

  // Text
  white:   '#F0F0F0',
  gray:    '#888888',
  dim:     '#444444',

  // Status
  online:  '#00FF00',
  offline: '#FF0000',
  warning: '#FFFF00',
  info:    '#0000FF',
};

// ── Layout grid ─────────────────────────────────────────────────────────────
const LAYOUT = {
  headerHeight:  3,   // lines / rows
  footerHeight: 1,   // lines / rows
  leftPanelWid: 26,  // columns / chars
  rightPanelWid: 0,  // 0 = fills remaining width
  middlePanelX: 27,  // left + 1 separator
};

// ── Mock data shape ────────────────────────────────────────────────────────
// All three UIs consume the same MissionData object shape.
const MISSION_DATA_SHAPE = {
  version:  'v0.5.0',
  uptime:   '0d 0h 0m',
  timestamp: new Date().toISOString(),

  header: {
    title:    'PURPCLAW',
    subtitle: 'ONE MISSION / MANY LENSES',
    nav:      ['MISSION CONTROL', 'COMMAND ROOM', 'MOCHI // COMPANION'],
  },

  operation: {
    name:  'PURPLE DAWN',
    state: 'STANDBY',
    agents: 'Agents hungry.',
    directive: 'Expand truth. Extract signal. Protect sovereignty.',
    focus: 'Build + Defend + Evolve',
  },

  systemStats: {
    agents:    { value: 27, online: 27 },
    tools:     { value: 6 },
    services:  { total: 32, online: 32 },
    events:    { count: 1842 },
    errors:    { count: 0 },
    memory:    { used: '1.24 TB', pct: 62 },
    truthScore:{ value: 93.7 },
    reliability:{ value: 99.986 },
    stress:    { value: 18 },
  },

  companionChorus: {
    harmony: 87,
    online:   true,
    species:  'Mochi',
    tagline:  "It's watching.",
    weather:  '18°C',
  },

  mode: {
    current:    'OPERATIONAL',
    route:      'Optimized',
    operational: true,
  },

  activityStream: [
    // { time: '21:41', type: 'agent', message: 'Hoshi: Launched auto research cycle' },
    // { time: '21:39', type: 'heist', message: 'DataHoard_77: Ready when you are, boss.' },
    // { time: '21:36', type: 'heist', message: 'Approved heist: Darkvault_90' },
  ],

  commandHistory: [
    // { time: '21:41', message: 'What is the status of the memory spine?' },
  ],

  navTabs: [
    { key: 'F1', label: 'Help' },
    { key: 'F2', label: 'Mission' },
    { key: 'F3', label: 'Agents' },
    { key: 'F4', label: 'Omni' },
    { key: 'F5', label: 'Memory' },
    { key: 'F6', label: 'Evolution' },
    { key: 'F7', label: 'Awaken' },
    { key: 'F8', label: 'Services' },
    { key: 'F9', label: 'Mochi' },
    { key: 'F10', label: 'Settings' },
    { key: 'Q', label: 'Quit' },
  ],

  bottomBar: {
    hint: 'T/L Navigate  ENTER Select  TAB Next Panel  SPACE Awaken',
    prompt: 'Type Command _? Context Help',
    version: 'PurpClaw TUI v0.5.0',
    tagline: 'Built for Sovereignty.',
  },

  truthCards: [
    { label: 'SOURCE VALIDITY',     value: 95,  grade: 'HIGH' },
    { label: 'DATA PROVENANCE',     value: 91,  grade: 'HIGH' },
    { label: 'CONTEXT ALIGNMENT',   value: 94,  grade: 'HIGH' },
    { label: 'BIAS DETECTION',      value: 12,  grade: 'LOW' },
    { label: 'SYNTHESIS QUALITY',   value: 92,  grade: 'EXCELLENT' },
    { label: 'OVERALL TRUTH SCORE', value: 93.7, grade: 'HIGH INTEGRITY' },
  ],

  jobs: [
    // { id: '4521', type: 'Heist',   target: 'Darkvault_90', time: '21:42' },
    // { id: '4522', type: 'Research', target: 'SignalFuze',    time: '21:43' },
    // { id: '4523', type: 'Model Eval', target: 'Omega',     time: '21:44' },
  ],

  services: [
    // { name: 'Core Services', count: 9 },
    // { name: 'Data Services', count: 7 },
    // { name: 'Edge Services', count: 4 },
  ],
};

module.exports = { C, LAYOUT, MISSION_DATA_SHAPE };
