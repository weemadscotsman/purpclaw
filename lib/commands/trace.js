'use strict';

/**
 * lib/commands/trace.js
 * purpclaw trace — inspect the causal trace spine
 * ════════════════════════════════════════════════════════════════════════
 *
 * Surfaces the existing TRACES module (lib/trace-manager.js) so operators
 * can see what the runtime actually did, why it diverged, and where the
 * first fault lives.
 *
 * Subcommands:
 *   purpclaw trace list [N]              — recent traces (newest first)
 *   purpclaw trace last                  — show the most recent trace tree
 *   purpclaw trace get <traceId>         — show one trace tree
 *   purpclaw trace --failures            — list traces whose status='error'
 *   purpclaw trace --json <...>          — emit raw JSON (pipe-friendly)
 *
 * The trace store is SQLite-backed (state.db, .purpclaw/) so this works
 * even when the runtime services are down — that is the point.
 */

const TRACES = require('../trace-manager');

function color(ctx, name) {
  if (!ctx || !ctx.col) return (s) => s;
  const c = ctx.C[name] || ctx.C.white;
  return (s) => ctx.col(c, s);
}

function pad(s, w) {
  s = String(s);
  if (s.length >= w) return s;
  return s + ' '.repeat(w - s.length);
}

function fmtDuration(start, end) {
  if (!start || !end) return '—';
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`;
}

function statusGlyph(ctx, status) {
  const c = color(ctx, 'green');
  if (status === 'complete') return c('✓');
  if (status === 'error')    return (ctx && ctx.col ? ctx.col(ctx.C.red, '✗') : '✗');
  if (status === 'running')  return (ctx && ctx.col ? ctx.col(ctx.C.yellow, '◐') : '◐');
  return status;
}

function renderTrace(ctx, trace, opts = {}) {
  const c = color(ctx, 'cyan');
  const dim = color(ctx, 'gray');
  const bold = color(ctx, 'bold');
  const out = [];
  const dur = fmtDuration(trace.started_at, trace.ended_at);
  out.push('');
  out.push(`  ${bold('TRACE')}  ${c(trace.trace_id)}`);
  out.push(`  ${dim('─'.repeat(72))}`);
  out.push(`  ${dim('name     :')} ${trace.name}`);
  out.push(`  ${dim('status   :')} ${trace.status}`);
  out.push(`  ${dim('started  :')} ${trace.started_at}`);
  out.push(`  ${dim('ended    :')} ${trace.ended_at || '—'}`);
  out.push(`  ${dim('duration :')} ${dur}`);
  if (trace.metadata && Object.keys(trace.metadata).length) {
    out.push(`  ${dim('metadata :')} ${JSON.stringify(trace.metadata)}`);
  }
  out.push('');

  if (!trace.spans || trace.spans.length === 0) {
    out.push(`  ${dim('(no spans)')}`);
    return out.join('\n');
  }

  // Build parent → children map for tree rendering
  const childrenOf = new Map();
  for (const span of trace.spans) {
    const list = childrenOf.get(span.parent_id) || [];
    list.push(span);
    childrenOf.set(span.parent_id, list);
  }

  // Render recursively. The trace has no parent_id entries; roots = parent_id==null
  const roots = childrenOf.get(null) || [];
  const visit = (span, depth) => {
    const indent = '  '.repeat(depth + 1);
    const sym = statusGlyph(ctx, span.status);
    const name = span.name;
    const kind = span.kind ? dim('[' + span.kind + ']') : '';
    const ms = fmtDuration(span.started_at, span.ended_at);
    out.push(`${indent}${sym} ${bold(span.span_id)}  ${name} ${kind} ${dim(ms)}`);
    if (span.error) {
      const errCol = ctx && ctx.col ? ctx.col(ctx.C.red, span.error) : span.error;
      out.push(`${indent}    ${dim('error:')} ${errCol}`);
    }
    const kids = childrenOf.get(span.span_id) || [];
    for (const k of kids) visit(k, depth + 1);
  };

  for (const r of roots) visit(r, 0);

  // First-fault pointer
  const errSpan = trace.spans.find(s => s.status === 'error');
  if (errSpan && !opts.json) {
    out.push('');
    out.push(`  ${(ctx && ctx.col ? ctx.col(ctx.C.red, '✗ FIRST FAULT') : (s) => s)('✗ FIRST FAULT')}: ${errSpan.span_id}  ${bold(errSpan.name)}`);
    if (errSpan.error) out.push(`    ${errSpan.error}`);
  }
  out.push('');
  return out.join('\n');
}

async function run(args, ctx) {
  const C = (ctx && ctx.C) || {};
  const col = (ctx && ctx.col) || ((c, s) => s);
  const jsonMode = args.includes('--json');
  const failuresMode = args.includes('--failures') || args.includes('--errors');
  const rest = args.filter(a => !a.startsWith('--'));
  const sub = (rest[0] || 'last').toLowerCase();

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log('');
    console.log(col(C.bold || C.white, '  purpclaw trace — inspect the causal trace spine'));
    console.log('');
    console.log(col(C.gray, '  USAGE'));
    console.log(`    ${col(C.cyan, 'purpclaw trace list [N]')}           recent traces (default 20)`);
    console.log(`    ${col(C.cyan, 'purpclaw trace last')}               show the most recent trace tree`);
    console.log(`    ${col(C.cyan, 'purpclaw trace get <traceId>')}      show one trace tree`);
    console.log(`    ${col(C.cyan, 'purpclaw trace failures')}           list traces whose status='error'`);
    console.log(`    ${col(C.cyan, 'purpclaw trace --json <...>')}       emit raw JSON`);
    console.log('');
    console.log(col(C.gray, '  The trace store survives runtime outages — it lives in state.db'));
    console.log('');
    return;
  }

  if (sub === 'list') {
    const n = Math.max(1, Math.min(parseInt(rest[1] || '20', 10) || 20, 500));
    const items = failuresMode ? TRACES.list(500).filter(t => t.status === 'error').slice(0, n)
                               : TRACES.list(n);
    if (jsonMode) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    console.log('');
    console.log(`  ${col(C.bold, 'TRACES')}  ${col(C.gray, `(showing ${items.length}${failuresMode ? ', failures only' : ''})`)}`);
    console.log('');
    console.log(`  ${col(C.gray, pad('STATUS', 8))}${col(C.gray, pad('TRACE ID', 36))}${col(C.gray, pad('NAME', 26))}${col(C.gray, 'STARTED')}`);
    console.log(`  ${col(C.gray, '─'.repeat(96))}`);
    for (const t of items) {
      const sym = statusGlyph(ctx, t.status);
      console.log(`  ${sym}     ${pad(t.trace_id, 36)}${pad(t.name, 26)}${t.started_at}`);
    }
    console.log('');
    return;
  }

  if (sub === 'recent') {
    // Alias of `list` with default N=10. Mobile parity: "give me the fresh traces".
    const n = Math.max(1, Math.min(parseInt(rest[1] || '10', 10) || 10, 500));
    const items = TRACES.list(n);
    if (jsonMode) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    console.log('');
    console.log(`  ${col(C.bold, 'TRACES (recent)')}  ${col(C.gray, `(showing ${items.length})`)}`);
    console.log('');
    console.log(`  ${col(C.gray, pad('STATUS', 8))}${col(C.gray, pad('TRACE ID', 36))}${col(C.gray, pad('NAME', 26))}${col(C.gray, 'STARTED')}`);
    console.log(`  ${col(C.gray, '─'.repeat(96))}`);
    for (const t of items) {
      const sym = statusGlyph(ctx, t.status);
      console.log(`  ${sym}     ${pad(t.trace_id, 36)}${pad(t.name, 26)}${t.started_at}`);
    }
    console.log('');
    return;
  }

  if (sub === 'turn') {
    // Resolve turnId -> trace via trace.metadata.turnId linkage.
    // Walk enough history to cover the session; the runtime does NOT maintain a
    // separate turn index by design (TRACES.list + metadata is canonical).
    const turnId = rest[1];
    if (!turnId) {
      console.log(col(C.red, '\n  usage: purpclaw trace turn <turnId>\n'));
      return;
    }
    const window = Math.max(50, Math.min(parseInt(rest[2] || '500', 10) || 500, 5000));
    const candidates = TRACES.list(window);
    const hit = candidates.find(t => {
      const md = t && t.metadata;
      return md && (md.turnId === turnId || md.turn_id === turnId || md.turnID === turnId);
    });
    if (!hit) {
      console.log(col(C.red, `\n  no trace found for turnId: ${turnId} (window=${window})\n`));
      return;
    }
    if (jsonMode) {
      const full = TRACES.get(hit.trace_id);
      console.log(JSON.stringify(full || hit, null, 2));
      return;
    }
    const full = TRACES.get(hit.trace_id) || hit;
    console.log(renderTrace(ctx, full));
    return;
  }

  if (sub === 'get') {
    const traceId = rest[1];
    if (!traceId) {
      console.log(col(C.red, '\n  usage: purpclaw trace get <traceId>\n'));
      return;
    }
    const trace = TRACES.get(traceId);
    if (!trace) {
      console.log(col(C.red, `\n  trace not found: ${traceId}\n`));
      return;
    }
    if (jsonMode) {
      console.log(JSON.stringify(trace, null, 2));
      return;
    }
    console.log(renderTrace(ctx, trace));
    return;
  }

  // default: 'last' — show most recent trace tree
  const recent = TRACES.list(1);
  if (!recent.length) {
    console.log(col(C.gray, '\n  (no traces recorded yet — run a chat, tool, or agent request first)\n'));
    return;
  }
  const trace = TRACES.get(recent[0].trace_id);
  if (jsonMode) {
    console.log(JSON.stringify(trace, null, 2));
    return;
  }
  console.log(renderTrace(ctx, trace));
}

module.exports = { run };
