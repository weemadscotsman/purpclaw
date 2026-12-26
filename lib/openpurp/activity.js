// OpenPurp — Live Activity (Phase C).
// Spec §8 "Headless, not invisible": compact live capsule + bounded events +
// raw trace access. No terminal required; everything derives from the run
// record produced by openclaude-runner.js. Never invents state — fields render
// only what the record actually carries.
'use strict';
const fs = require('fs');

function fmtElapsed(ms) {
  if (ms == null || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

// §8 capsule. route shows MANUAL only when a model pin was requested;
// AUTO otherwise. servedModel renders only when truthfully known.
function capsule(run, now) {
  const t = now || Date.now();
  const elapsed = run.startedAt ? t - new Date(run.startedAt).getTime() : null;
  const lines = [
    'OPENPURP · ' + (run.status || 'UNKNOWN'),
    'Job        ' + (run.jobName || run.runId),
    'Runner     OpenClaude',
    'PID        ' + (run.pid != null ? run.pid : '—'),
    'Model      ' + (run.servedModel && run.servedModel !== 'UNKNOWN' ? run.servedModel : 'pending'),
    'Route      ' + ((run.requestedModel) ? 'MANUAL' : 'AUTO'),
    'Tools      ' + (run.toolCalls || 0),
    'Elapsed    ' + fmtElapsed(elapsed),
  ];
  // Actions only where real (§8): STEER requires stream-input support (proven
  // for the CLI, wired Phase D); STOP real once pid exists.
  const actions = [];
  if (run.status === 'RUNNING' && run.pid) actions.push('STOP');
  return lines.join('\n') + (actions.length ? '\n\n' + actions.map(a => '`' + a + '`').join(' · ') : '');
}

// Bounded recent-events view for the activity surface. Returns last N canonical
// events, newest last; each trimmed to one line (§9 no raw terminal dump).
function recentEvents(run, n) {
  const cap = n || 20;
  return (run.events || []).slice(-cap).map(e => {
    const d = e.data || {};
    switch (e.type) {
      case 'RUN_STARTED': return 'RUN_STARTED pid=' + d.pid;
      case 'TOOL_CALL':   return 'TOOL_CALL ' + d.tool + ' ' + (d.inputPreview || '').slice(0, 80);
      case 'TOOL_RESULT': return 'TOOL_RESULT id=' + d.id + (d.isError ? ' [ERROR]' : '');
      case 'PROGRESS_TEXT': return 'PROGRESS ' + String(d.text || '').slice(0, 80);
      case 'FINAL':       return 'FINAL ' + String(d.result || '').slice(0, 120);
      case 'ERROR':       return 'ERROR ' + JSON.stringify(d).slice(0, 120);
      case 'RAW':         return 'RAW ' + String(d.line || '').slice(0, 80);
      default:            return e.type;
    }
  });
}

// Raw Trace: tail of the on-disk stdout ndjson (never held in heap beyond tail).
function rawTraceTail(run, maxBytes) {
  const p = run.tracePaths && run.tracePaths.stdout;
  if (!p || !fs.existsSync(p)) return '(no trace)';
  const sz = fs.statSync(p).size;
  const read = Math.min(sz, maxBytes || 8000);
  const start = sz - read;
  // Borrow one byte before the window so mid-line starts are detectable
  // deterministically (never guess from the fragment's first char — a partial
  // line can legitimately begin with '{').
  const borrow = start > 0 ? 1 : 0;
  const buf = Buffer.alloc(read + borrow);
  const fd = fs.openSync(p, 'r');
  try { fs.readSync(fd, buf, 0, buf.length, borrow ? start - 1 : 0); } finally { fs.closeSync(fd); }
  let s = buf.toString('utf8');
  if (borrow) {
    if (s.startsWith('\n') || s.startsWith('\r')) {
      s = s.slice(1).replace(/^\r/, ''); // window began on a line boundary
    } else {
      const nl = s.indexOf('\n');        // window began mid-line: drop it whole
      s = nl === -1 ? '' : s.slice(nl + 1);
    }
  }
  return s;
}

module.exports = { capsule, recentEvents, rawTraceTail, fmtElapsed };
