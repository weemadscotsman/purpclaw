'use strict';
/**
 * lib/commands/settings-privacy.js — `purpclaw settings privacy ...`
 * Stage-3 client subcommand: consent state machine + "view exactly what we send" + rotate anonymous IDs.
 */
const consent = require('../telemetry/consent');
const identity = require('../telemetry/identity');
const queue = require('../telemetry/queue');

function parseFlags(argv) {
  const flags = {};
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const k = (eq > 0 ? arg.slice(2, eq) : arg.slice(2));
    let v = eq > 0 ? arg.slice(eq + 1) : true;
    if (v === 'on' || v === 'true') v = true;
    else if (v === 'off' || v === 'false') v = false;
    flags[k] = v;
  }
  return flags;
}

function show(state) {
  const lines = [
    'Telemetry consent state (stored in .purpclaw/telemetry_consent.json):',
    `  analytics             = ${state.analytics ? 'on' : 'off'}`,
    `  crashReports          = ${state.crashReports ? 'on' : 'off'}`,
    `  extendedDiagnostics   = ${state.extendedDiagnostics ? 'on' : 'off'}`,
    '',
    '  default for fresh installs = ALL OFF (no telemetry ever leaves the device)',
    '  use: purpclaw settings privacy set --analytics=on --crash=on --extended=on',
  ];
  return lines.join('\n');
}

function viewEvents(limit = 10) {
  const items = queue.peek(limit);
  if (!items.length) return 'Local telemetry queue is empty.';
  return 'Next ' + items.length + ' event(s) the uploader would POST (id, queued_at, event_name, surface):\n' +
    items.map((it) => {
      const stripped = { ...it };
      delete stripped.payload;
      return '  ' + JSON.stringify(stripped);
    }).join('\n');
}

function rotate() {
  identity.deleteIdentifier();
  return 'Rotated anonymous install/user IDs. Local queue cleared next upload tick.';
}

function run(args) {
  const sub = args[0];
  if (!sub || sub === 'show' || sub === 'status') {
    return show(consent.getConsent());
  }
  if (sub === 'set') {
    const flags = parseFlags(args.slice(1));
    const patch = {};
    if ('analytics' in flags) patch.analytics = flags.analytics;
    if ('crash' in flags) patch.crashReports = flags.crash;
    if ('crashReports' in flags) patch.crashReports = flags.crashReports;
    if ('extended' in flags) patch.extendedDiagnostics = flags.extended;
    if ('extendedDiagnostics' in flags) patch.extendedDiagnostics = flags.extendedDiagnostics;
    const next = consent.setConsent(patch);
    return 'Updated consent:\n' + show(next);
  }
  if (sub === 'view') {
    return viewEvents(10);
  }
  if (sub === 'delete-id' || sub === 'rotate-id') {
    return rotate();
  }
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return [
      'purpclaw settings privacy',
      '  show                       (default) current consent state',
      '  set --analytics=on|off --crash=on|off --extended=on|off',
      '  view                       show last 10 queued events (what the uploader would send)',
      '  delete-id                  rotate anonymous install + user IDs',
    ].join('\n');
  }
  return 'unknown subcommand: ' + sub + ' — try `purpclaw settings privacy help`';
}

module.exports = { run, parseFlags, viewEvents, rotate };