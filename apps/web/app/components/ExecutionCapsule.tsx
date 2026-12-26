'use client';

/**
 * ExecutionCapsule — compact, collapsible execution trace viewer.
 *
 * Appears directly beneath a completed assistant message when a runId is available.
 * Default state: collapsed one-liner.
 *
 * ┌─────────────────────────────────────────────────────────┐
 * │ 🟢 Trace · 47 calls · 3m 18s · MiniMax-M2.7 · VERIFIED │
 * └─────────────────────────────────────────────────────────┘
 *
 * Click → expanded with 4 views:
 *
 * [Summary] [Timeline] [Changes] [Failures]
 *
 * Summary: key stats (calls, files read/changed, tests, extensions, duration)
 * Timeline: every tool invocation in chronological order
 * Changes: only writes/edits/deletes/config mutations
 * Failures: failed, blocked, retried, timed-out calls only
 *
 * Source: GET /api/turns/trace?runId=<runId>
 * Falls back to inline traceStats from the SSE done event if fetch fails.
 */

import { useState, useEffect, useCallback } from 'react';

// ── Types ────────────────────────────────────────────────────────────────────────

interface TraceStats {
  totalCalls: number;
  toolCalls: number;
  filesRead: string[];
  filesChanged: string[];
  testsRun: number;
  testsPassed: number;
  testsFailed: number;
  budgetExtensions: number;
  blocked: number;
  retries: number;
}

interface ToolEvent {
  type: 'tool_call';
  seq: number;
  runId: string;
  timestamp: string;
  tool: string;
  target: string | null;
  operation: string;
  status: string;       // RUNNING | SUCCESS | FAILED | BLOCKED | TIMED_OUT | LOOPING
  durationMs: number;
  resultSummary: string | null;
  errorClass: string | null;
}

interface StateTransitionEvent {
  type: 'state_transition';
  seq: number;
  runId: string;
  timestamp: string;
  from: string;
  to: string;
}

interface BudgetExtendedEvent {
  type: 'budget_extended';
  seq: number;
  runId: string;
  timestamp: string;
  reason: string;
  newLimit: number;
  totalExtensions: number;
}

interface SessionEndEvent {
  type: 'session_end';
  seq: number;
  runId: string;
  timestamp: string;
  status: string;
  reason: string;
  durationMs: number;
}

type TraceEvent = ToolEvent | StateTransitionEvent | BudgetExtendedEvent | SessionEndEvent;

interface TraceData {
  runId: string;
  turnId: string | null;
  intentId: string | null;
  model: string | null;
  provider: string | null;
  startedAt: string;
  endedAt: string | null;
  status: string;
  endReason: string | null;
  durationMs: number | null;
  stats: TraceStats;
  stateTransitions: string[];
  events: TraceEvent[];
}

interface ExecutionCapsuleProps {
  runId: string;
  // Inline stats from SSE done event — used if API fetch fails or is pending
  inlineStats?: TraceStats | null;
  // From done event
  status?: string;
  durationMs?: number | null;
  model?: string | null;
  turns?: number;
}

// ── Constants ────────────────────────────────────────────────────────────────────

const STATUS_CONFIG: Record<string, { label: string; dot: string; text: string; bg: string; border: string }> = {
  SUCCESS:       { label: 'VERIFIED',  dot: 'bg-emerald-400',   text: 'text-emerald-300',   bg: 'bg-emerald-500/10',  border: 'border-emerald-500/30' },
  PARTIAL:       { label: 'PARTIAL',   dot: 'bg-amber-400',     text: 'text-amber-300',    bg: 'bg-amber-500/10',    border: 'border-amber-500/30' },
  FAILED:        { label: 'FAILED',    dot: 'bg-rose-500',      text: 'text-rose-300',     bg: 'bg-rose-500/10',    border: 'border-rose-500/30' },
  CANCELLED:     { label: 'CANCELLED', dot: 'bg-slate-400',     text: 'text-slate-300',    bg: 'bg-slate-500/10',   border: 'border-slate-500/30' },
  SUPERSEDED:    { label: 'SUPERSEDED',dot: 'bg-purple-400',   text: 'text-purple-300',   bg: 'bg-purple-500/10',  border: 'border-purple-500/30' },
  BLOCKED:       { label: 'BLOCKED',   dot: 'bg-orange-400',   text: 'text-orange-300',   bg: 'bg-orange-500/10',  border: 'border-orange-500/30' },
  RUNNING:       { label: 'RUNNING',   dot: 'bg-blue-400',     text: 'text-blue-300',     bg: 'bg-blue-500/10',    border: 'border-blue-500/30' },
};

const DEFAULT_STATUS = { label: 'UNKNOWN', dot: 'bg-slate-500', text: 'text-slate-400', bg: 'bg-slate-500/10', border: 'border-slate-500/30' };

const OPERATION_ICONS: Record<string, string> = {
  read:    '📄',
  write:   '✍',
  search:  '🔎',
  execute: '⚡',
  list:    '📋',
  other:   '⚙',
};

const TOOL_STATUS_ICONS: Record<string, string> = {
  SUCCESS:    '✓',
  FAILED:     '✗',
  BLOCKED:    '⊘',
  TIMED_OUT:  '⏱',
  LOOPING:    '↻',
  RUNNING:    '…',
};

// ── Helpers ─────────────────────────────────────────────────────────────────────

function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

function formatTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch { return '??:??"'; }
}

function getStatusConfig(status: string) {
  return STATUS_CONFIG[status] || DEFAULT_STATUS;
}

function isToolEvent(ev: TraceEvent): ev is ToolEvent {
  return ev.type === 'tool_call';
}

// ── Sub-views ───────────────────────────────────────────────────────────────────

function SummaryView({ trace }: { trace: TraceData }) {
  const { stats, status, durationMs, model, startedAt, endedAt, endReason } = trace;
  const cfg = getStatusConfig(status);
  return (
    <div className="space-y-2 p-3 text-xs font-mono">
      <div className="grid grid-cols-2 gap-x-4 gap-y-1">
        <div>
          <span className="text-slate-500">calls      </span>
          <span className="text-slate-200">{stats.totalCalls}</span>
        </div>
        <div>
          <span className="text-slate-500">tool calls </span>
          <span className="text-slate-200">{stats.toolCalls}</span>
        </div>
        <div>
          <span className="text-slate-500">files read </span>
          <span className="text-slate-200">{stats.filesRead.length}</span>
        </div>
        <div>
          <span className="text-slate-500">files changed </span>
          <span className="text-emerald-300">{stats.filesChanged.length}</span>
        </div>
        <div>
          <span className="text-slate-500">tests      </span>
          <span className="text-slate-200">{stats.testsRun} <span className="text-slate-600">({stats.testsPassed}✓ {stats.testsFailed}✗)</span></span>
        </div>
        <div>
          <span className="text-slate-500">retries    </span>
          <span className={stats.retries > 0 ? 'text-amber-300' : 'text-slate-200'}>{stats.retries}</span>
        </div>
        <div>
          <span className="text-slate-500">blocked    </span>
          <span className={stats.blocked > 0 ? 'text-rose-300' : 'text-slate-200'}>{stats.blocked}</span>
        </div>
        <div>
          <span className="text-slate-500">extensions </span>
          <span className={stats.budgetExtensions > 0 ? 'text-blue-300' : 'text-slate-200'}>{stats.budgetExtensions}</span>
        </div>
        <div>
          <span className="text-slate-500">duration   </span>
          <span className="text-slate-200">{formatDuration(durationMs)}</span>
        </div>
        <div>
          <span className="text-slate-500">model      </span>
          <span className="text-slate-200">{model || '—'}</span>
        </div>
        <div>
          <span className="text-slate-500">status     </span>
          <span className={`${cfg.text} font-semibold`}>{cfg.label}</span>
        </div>
        <div>
          <span className="text-slate-500">end reason </span>
          <span className="text-slate-400">{endReason || '—'}</span>
        </div>
      </div>
      {stats.filesChanged.length > 0 && (
        <div className="border-t border-white/10 pt-2 mt-1">
          <div className="text-slate-500 mb-1">changed files</div>
          {stats.filesChanged.map(f => (
            <div key={f} className="text-emerald-300 truncate pl-2">{f}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function TimelineView({ events }: { events: TraceEvent[] }) {
  const toolEvents = events.filter(isToolEvent);
  if (toolEvents.length === 0) {
    return <div className="p-3 text-xs text-slate-500 font-mono">No tool events recorded.</div>;
  }
  return (
    <div className="space-y-0.5 p-2 max-h-64 overflow-y-auto">
      {toolEvents.map((ev, i) => {
        const icon = OPERATION_ICONS[ev.operation] || OPERATION_ICONS.other;
        const statusIcon = TOOL_STATUS_ICONS[ev.status] || '?';
        const statusColor = ev.status === 'SUCCESS' ? 'text-emerald-300'
          : ev.status === 'FAILED' ? 'text-rose-300'
          : ev.status === 'BLOCKED' ? 'text-orange-300'
          : ev.status === 'LOOPING' ? 'text-purple-300'
          : 'text-slate-400';
        const targetDisplay = ev.target
          ? ev.target.length > 48 ? ev.target.slice(0, 48) + '…' : ev.target
          : '';
        return (
          <div key={i} className="flex items-center gap-2 text-xs font-mono">
            <span className="text-slate-600 w-16 shrink-0">{formatTimestamp(ev.timestamp)}</span>
            <span className="text-slate-500 w-4 text-center">{icon}</span>
            <span className={`w-3 text-center ${statusColor}`}>{statusIcon}</span>
            <span className="text-cyan-300 w-20 shrink-0 truncate">{ev.tool}</span>
            <span className="text-slate-400 truncate flex-1">{targetDisplay}</span>
            <span className="text-slate-600 w-12 text-right shrink-0">{ev.durationMs ? `${Math.round(ev.durationMs)}ms` : ''}</span>
          </div>
        );
      })}
    </div>
  );
}

function ChangesView({ events }: { events: TraceEvent[] }) {
  // P0 — Operation-class driven, not tool-name driven. The operation field is the
  // canonical mutation class emitted by the execution-trace layer. Tool names drift
  // (a future native driver mutates state without ever touching "bash"); the
  // operation class does not. Falls back to the old tool-name list only when the
  // event has no operation field (backwards compat for traces emitted before this fix).
  const changes = events.filter(isToolEvent).filter(ev => {
    if (ev.operation && ev.operation !== 'read') return true;
    // Legacy fallback: traces emitted before operation field was added
    return ['edit', 'write', 'delete', 'move', 'copy', 'bash'].includes(ev.tool);
  });
  if (changes.length === 0) {
    return <div className="p-3 text-xs text-slate-500 font-mono">No file changes recorded.</div>;
  }
  return (
    <div className="space-y-1 p-2 max-h-64 overflow-y-auto">
      {changes.map((ev, i) => {
        // P0 — Use operation class, fall back to tool name for legacy events.
        const isWrite = (ev.operation ? ['write'].includes(ev.operation) : ['edit', 'write', 'move', 'copy'].includes(ev.tool));
        return (
          <div key={i} className="flex items-start gap-2 text-xs font-mono p-1.5 rounded bg-white/5">
            <span className={isWrite ? 'text-emerald-300 mt-0.5' : 'text-orange-300 mt-0.5'}>
              {isWrite ? '✍' : '⚡'}
            </span>
            <div className="flex-1 min-w-0">
              <div className="text-slate-200">{ev.tool}</div>
              {ev.target && <div className="text-slate-400 truncate">{ev.target}</div>}
            </div>
            <span className={ev.status === 'SUCCESS' ? 'text-emerald-300' : 'text-rose-300'}>{ev.status}</span>
          </div>
        );
      })}
    </div>
  );
}

function FailuresView({ events }: { events: TraceEvent[] }) {
  const failures = events.filter(isToolEvent).filter(ev =>
    ['FAILED', 'BLOCKED', 'TIMED_OUT', 'LOOPING'].includes(ev.status)
  );
  if (failures.length === 0) {
    return <div className="p-3 text-xs text-slate-500 font-mono">No failures. 🎉</div>;
  }
  return (
    <div className="space-y-1 p-2 max-h-64 overflow-y-auto">
      {failures.map((ev, i) => (
        <div key={i} className="flex items-start gap-2 text-xs font-mono p-1.5 rounded bg-rose-500/10 border border-rose-500/20">
          <span className="text-rose-300 mt-0.5">✗</span>
          <div className="flex-1 min-w-0">
            <div className="text-rose-300">{ev.tool} <span className="text-slate-500">· {ev.status}</span></div>
            {ev.target && <div className="text-slate-400 truncate">{ev.target}</div>}
            {ev.errorClass && <div className="text-orange-400 text-[10px]">{ev.errorClass}</div>}
            {ev.resultSummary && <div className="text-slate-500 truncate mt-0.5">{ev.resultSummary}</div>}
          </div>
          <span className="text-slate-600 shrink-0">{ev.durationMs ? `${Math.round(ev.durationMs)}ms` : ''}</span>
        </div>
      ))}
    </div>
  );
}

// ── Main component ──────────────────────────────────────────────────────────────

const TABS = ['Summary', 'Timeline', 'Changes', 'Failures'] as const;
type Tab = typeof TABS[number];

export function ExecutionCapsule({ runId, inlineStats, status, durationMs, model, turns }: ExecutionCapsuleProps) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<Tab>('Summary');
  const [trace, setTrace] = useState<TraceData | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Fetch trace data when expanded and runId is available
  useEffect(() => {
    if (!expanded || !runId) return;
    // Skip fetch if we already have trace data
    if (trace && trace.runId === runId) return;

    setLoading(true);
    setFetchError(null);
    const controller = new AbortController();
    fetch(`/api/turns/trace?runId=${encodeURIComponent(runId)}`, { signal: controller.signal })
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then(data => {
        if (data.ok !== false) setTrace(data);
        else setFetchError(data.error || 'trace fetch failed');
      })
      .catch(err => {
        if (err.name === 'AbortError') return;
        setFetchError(err.message);
      })
      .finally(() => setLoading(false));

    return () => controller.abort();
  }, [expanded, runId, trace]);

  // Resolve display data: trace from API > inlineStats > done-event fields
  const displayStats = trace?.stats || inlineStats;
  const displayStatus = trace?.status || status || 'UNKNOWN';
  const displayDuration = trace?.durationMs ?? durationMs ?? null;
  const displayModel = trace?.model || model || null;
  const displayEvents = trace?.events || [];
  const cfg = getStatusConfig(displayStatus);

  const callCount = displayStats?.totalCalls ?? 0;

  const headerLabel = `Trace · ${callCount} call${callCount !== 1 ? 's' : ''} · ${formatDuration(displayDuration)}`;

  return (
    <div className={`mt-2 rounded-lg border ${cfg.border} ${cfg.bg} overflow-hidden`}>
      {/* Collapsed header — always visible, click to expand */}
      <button
        onClick={() => setExpanded(v => !v)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs font-mono hover:bg-white/5 transition-colors text-left"
        aria-expanded={expanded}
      >
        {/* Status dot */}
        <span className={`w-2 h-2 rounded-full shrink-0 ${cfg.dot}`} />

        {/* Label */}
        <span className="text-slate-300">{headerLabel}</span>

        {/* Model */}
        {displayModel && (
          <span className="text-slate-500">· {displayModel}</span>
        )}

        {/* Status badge */}
        <span className={`ml-auto text-[10px] font-bold tracking-wider ${cfg.text} uppercase`}>
          {cfg.label}
        </span>

        {/* Expand indicator */}
        <span className="text-slate-600 ml-1 text-[10px]">{expanded ? '▲' : '▶'}</span>
      </button>

      {/* Expanded content */}
      {expanded && (
        <div className="border-t border-white/10">
          {/* Tab strip */}
          <div className="flex border-b border-white/10">
            {(TABS as readonly string[]).map(tab => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab as Tab)}
                className={`px-3 py-1 text-[10px] font-mono uppercase tracking-wider transition-colors ${
                  activeTab === tab
                    ? 'text-slate-200 border-b-2 border-current'
                    : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {tab}
                {tab === 'Failures' && displayStats && displayStats.blocked > 0 && (
                  <span className="ml-1 text-rose-400">({displayStats.blocked})</span>
                )}
                {tab === 'Summary' && displayStats && displayStats.testsFailed > 0 && (
                  <span className="ml-1 text-rose-400">({displayStats.testsFailed}✗)</span>
                )}
              </button>
            ))}
          </div>

          {/* Tab content */}
          {loading && (
            <div className="p-4 text-xs text-slate-500 font-mono text-center">Fetching trace…</div>
          )}
          {fetchError && !trace && (
            <div className="p-3 text-xs text-slate-500 font-mono">
              <span className="text-amber-400">trace fetch failed: </span>
              {fetchError}
              {inlineStats && (
                <span className="text-slate-600 block mt-1">Showing inline stats only.</span>
              )}
            </div>
          )}
          {!loading && !fetchError && (
            <>
              {activeTab === 'Summary' && (
                displayStats
                  ? <SummaryView trace={{ ...(trace || {}), stats: displayStats, status: displayStatus, durationMs: displayDuration, model: displayModel } as TraceData} />
                  : <div className="p-3 text-xs text-slate-500 font-mono">No trace stats available.</div>
              )}
              {activeTab === 'Timeline' && (
                <TimelineView events={displayEvents} />
              )}
              {activeTab === 'Changes' && (
                <ChangesView events={displayEvents} />
              )}
              {activeTab === 'Failures' && (
                <FailuresView events={displayEvents} />
              )}
            </>
          )}

          {/* Footer: runId */}
          <div className="px-3 py-1 border-t border-white/5 text-[9px] text-slate-700 font-mono">
            runId: {runId}
            {trace?.endReason && <span> · {trace.endReason}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
