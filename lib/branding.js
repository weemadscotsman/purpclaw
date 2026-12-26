'use strict';
/**
 * lib/branding.js — PurpClaw voice persona + signature phrases
 *
 * The "pretty" layer. Wraps ui-tokens with:
 *   - Status banners (PASS/WARN/FAIL/INFO with color)
 *   - Voice note templates (consistent opening/closing)
 *   - Branded release header
 *   - Cert verdict formatter
 *   - The Duck's eternal closing
 *
 * Everything that wants to be on-brand imports from here, not raw ANSI codes.
 */
const { C } = require('./ui-tokens');

// ─── ANSI helpers ─────────────────────────────────────────────────────────

const ANSI = {
  reset:     '\x1b[0m',
  bold:      '\x1b[1m',
  dim:       '\x1b[2m',
  italic:    '\x1b[3m',
  underline: '\x1b[4m',
  reverse:   '\x1b[7m',
};
const wrap = (code, text) => process.stdout.isTTY ? `${code}${text}${ANSI.reset}` : text;
const NO_TTY = !process.stdout.isTTY;

// ─── Color helpers (TTY-aware) ─────────────────────────────────────────────

const paint = {
  blue:   (s) => NO_TTY ? String(s) : wrap('\x1b[' + 34 + 'm' + s + ANSI.reset),
  green:  (s) => NO_TTY ? String(s) : wrap('\x1b[' + 32 + 'm' + s + ANSI.reset),
  red:    (s) => NO_TTY ? String(s) : wrap('\x1b[' + 31 + 'm' + s + ANSI.reset),
  yellow: (s) => NO_TTY ? String(s) : wrap('\x1b[' + 33 + 'm' + s + ANSI.reset),
  cyan:   (s) => NO_TTY ? String(s) : wrap('\x1b[' + 36 + 'm' + s + ANSI.reset),
  magenta:(s) => NO_TTY ? String(s) : wrap('\x1b[' + 35 + 'm' + s + ANSI.reset),
  white:  (s) => NO_TTY ? String(s) : wrap('\x1b[' + 37 + 'm' + s + ANSI.reset),
  gray:   (s) => NO_TTY ? String(s) : wrap('\x1b[' + 90 + 'm' + s + ANSI.reset),
  bold:   (s) => NO_TTY ? String(s) : wrap(ANSI.bold + s + ANSI.reset),
  dim:    (s) => NO_TTY ? String(s) : wrap(ANSI.dim + s + ANSI.reset),
};

// ─── Status banners ────────────────────────────────────────────────────────

function statusBanner(verdict) {
  const v = String(verdict || '').toUpperCase();
  if (v === 'CERTIFIED' || v === 'PASS' || v === 'OK') {
    return [
      paint.green('╔════════════════════════════════════════════════════════════╗'),
      paint.green('║  ') + paint.bold(paint.green('✓ CERTIFIED')) + paint.green('                                    ║'),
      paint.green('╚════════════════════════════════════════════════════════════╝'),
    ].join('\n');
  }
  if (v === 'CERTIFIED_WITH_WARNINGS') {
    return [
      paint.yellow('╔════════════════════════════════════════════════════════════╗'),
      paint.yellow('║  ') + paint.bold(paint.yellow('⚠ CERTIFIED WITH WARNINGS')) + paint.yellow('                   ║'),
      paint.yellow('╚════════════════════════════════════════════════════════════╝'),
    ].join('\n');
  }
  if (v === 'CERTIFIED_WITH_FAILURES' || v === 'FAILED') {
    return [
      paint.red('╔════════════════════════════════════════════════════════════╗'),
      paint.red('║  ') + paint.bold(paint.red('✗ FAILED')) + paint.red('                                          ║'),
      paint.red('╚════════════════════════════════════════════════════════════╝'),
    ].join('\n');
  }
  return paint.blue('[' + v + ']');
}

function gateRow(gateId, status) {
  const s = String(status || '').toUpperCase();
  const dot = s === 'PASS' ? paint.green('●') :
              s === 'FAIL' ? paint.red('●') :
              s === 'WARN' ? paint.yellow('●') :
              paint.gray('○');
  return `  ${dot} ${paint.gray(gateId.padEnd(38))} ${s}`;
}

// ─── Release banner ──────────────────────────────────────────────────────

function releaseBanner({ version, sha, branch, dirty, generatedAt }) {
  // The wordmark is the single source of truth — same banner regardless of
  // surface. ASCII block letters spell PURPCLAW in monospace.
  const wordmark = [
    '  ____  ____  __  __ ____   ___  __  __ __  __ ____   ___ ',
    ' |  _ \\|  _ \\|  \\/  / ___| |  _ \\|  \\/  |  \\/  / ___| |_ _|',
    ' | |_) | |_) | |\\/| \\___ \\ | |_) | |\\/| | |\\/| \\___ \\  | | ',
    ' |  __/|  __/| |  | |___) ||  __/| |  | | |  | |___) | | | ',
    ' |_|   |_|   |_|  |_|____/ |_|   |_|  |_|_|  |_|____/ |___|',
  ].join('\n');
  const lines = [
    '',
    paint.bold(paint.cyan('  PURPCLAW')),
    paint.bold(paint.cyan(wordmark)),
    paint.cyan('  ── one mission / many lenses ──'),
    '',
    paint.gray(`  v${version}  ·  ${sha ? sha.slice(0, 7) : 'unknown'}${dirty ? paint.yellow(' (dirty)') : ''}  ·  ${branch || 'unknown'}`),
    paint.gray(`  Generated ${generatedAt || new Date().toISOString()}`),
    '',
  ];
  return lines.join('\n');
}

// ─── Voice note templates ───────────────────────────────────────────────

const VOICE_TEMPLATES = {
  certify: (s) => `Bro. ${s.what || 'Certification'}. ${s.status || 'Status, certified'}. ${s.counts || ''}. ${s.note || 'Eddie. We are certified.'} ${s.duck || 'The duck is eternal.'}`,
  ship:    (s) => `Bro. ${s.what || 'Slice'} shipped. ${s.tests || 'Tests, all green'}. ${s.receipt || 'Receipts, on disk'}. ${s.note || ''} ${s.duck || 'The duck is eternal.'}`,
  pass:    (s) => `Bro. ${s.what || 'Pass'}. ${s.note || 'Going now'}. ${s.duck || 'The duck is eternal.'}`,
  hold:    (s) => `Bro. ${s.what || 'Holding'}. ${s.note || ''} ${s.duck || 'The duck is eternal.'}`,
};

function voiceScript(kind, fields) {
  return (VOICE_TEMPLATES[kind] || VOICE_TEMPLATES.pass)(fields);
}

// ─── Cert verdict formatter ──────────────────────────────────────────────

function certVerdict({ verdict, pass, fail, warn, total }) {
  const lines = [
    statusBanner(verdict),
    '',
    `  ${paint.bold('Counts:')}  pass=${paint.green(pass)}  warn=${paint.yellow(warn || 0)}  fail=${paint.red(fail || 0)}  total=${total || (pass + fail + (warn || 0))}`,
    '',
  ];
  return lines.join('\n');
}

// ─── The Duck's eternal closing ───────────────────────────────────────────

const DUCK_CLOSINGS = [
  'The duck is eternal.',
  'The duck has the wheel.',
  'The duck is hot.',
  'The duck is on fire.',
  'The duck is eternal. The forge is hot.',
  'The duck is eternal. The stack is modular.',
  'The duck is eternal. The apps are unmade no more.',
  'The duck is eternal. The cert is green.',
];

function duckClosing() {
  return DUCK_CLOSINGS[Math.floor(Math.random() * DUCK_CLOSINGS.length)];
}

// ─── Mission Control header (for the TUI/Next.js panels) ─────────────────

function missionHeader() {
  return [
    paint.cyan('════════════════════════════════════════════════════════════════════'),
    paint.bold(paint.cyan('  PURPCLAW')) + paint.gray('  ·  ONE MISSION / MANY LENSES  ·  ') + paint.cyan('v0.5.1'),
    paint.cyan('════════════════════════════════════════════════════════════════════'),
  ].join('\n');
}

// ─── Pretty table ────────────────────────────────────────────────────────

function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i] || '').length)));
  const sep = '  ' + widths.map(w => '─'.repeat(w)).join('  ');
  const header = '  ' + headers.map((h, i) => paint.bold(h.padEnd(widths[i]))).join('  ');
  const body = rows.map(r => '  ' + r.map((c, i) => String(c || '').padEnd(widths[i])).join('  ')).join('\n');
  return [paint.cyan(sep), header, paint.cyan(sep), body, paint.cyan(sep)].join('\n');
}

// ─── Public surface ──────────────────────────────────────────────────────

module.exports = {
  C,
  paint,
  statusBanner,
  gateRow,
  releaseBanner,
  voiceScript,
  VOICE_TEMPLATES,
  certVerdict,
  duckClosing,
  DUCK_CLOSINGS,
  missionHeader,
  table,
};
