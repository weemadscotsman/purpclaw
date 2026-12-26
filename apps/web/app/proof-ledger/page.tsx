'use client';

import React, { useEffect, useState, useCallback } from 'react';

// ── Types ─────────────────────────────────────────────────────────────────────

interface ProofReceipt {
  id: string;
  at: string;
  ts: number;
  agent: string;
  tool: string;
  action: string;
  project: string;
  taskId: string;
  sessionId: string;
  supersedes: string;
  risk: 'none' | 'low' | 'medium' | 'high' | 'critical';
  claim: string;
  evidence: string[];
  filesTouched: string[];
  verification: {
    ran: string;
    result: 'pass' | 'fail' | 'partial' | 'skipped' | 'unknown';
    detail: string;
  };
  rollback: string;
  proofLink: string;
  model: string;
  provider: string;
  tokensEstimate: number | null;
  status: 'proposed' | 'applied' | 'verified' | 'failed' | 'rolled-back' | 'rejected' | 'info';
}

interface LedgerStats {
  total: number;
  byStatus: Record<string, number>;
  byRisk: Record<string, number>;
  byVerification: Record<string, number>;
  byProject: Record<string, number>;
  verified: number;
  failed: number;
  rolledBack: number;
  fakeGreens: number;
  tokensEstimate: number;
}

type FilterStatus = '' | 'verified' | 'failed' | 'applied' | 'proposed' | 'rolled-back' | 'rejected' | 'info';

// ── Constants ─────────────────────────────────────────────────────────────────

const STATUS_COLORS: Record<string, string> = {
  verified: 'text-emerald-400',
  failed: 'text-rose-400',
  'rolled-back': 'text-amber-400',
  applied: 'text-cyan-400',
  proposed: 'text-violet-400',
  rejected: 'text-red-400',
  info: 'text-white/40',
};

const RISK_COLORS: Record<string, string> = {
  none: 'text-white/30',
  low: 'text-emerald-400',
  medium: 'text-amber-400',
  high: 'text-orange-400',
  critical: 'text-red-400',
};

const VERIFY_COLORS: Record<string, string> = {
  pass: 'text-emerald-400',
  fail: 'text-rose-400',
  partial: 'text-amber-400',
  skipped: 'text-white/30',
  unknown: 'text-white/20',
};

// ── Helpers ────────────────────────────────────────────────────────────────────

function apiUrl(params: Record<string, string | number | boolean>) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== '' && v !== null && v !== undefined) sp.set(k, String(v));
  }
  return `/api/proof-ledger?${sp.toString()}`;
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function shortId(id: string): string {
  return id.length > 16 ? id.slice(0, 16) + '…' : id;
}

function JsonPanel({ data }: { data: unknown }) {
  return (
    <pre className="max-h-96 overflow-auto rounded border border-white/10 bg-black/60 p-3 text-xs text-white/65 whitespace-pre-wrap">
      {JSON.stringify(data, null, 2)}
    </pre>
  );
}

// ── Stats Bar ─────────────────────────────────────────────────────────────────

function StatsBar({ stats }: { stats: LedgerStats | null }) {
  if (!stats) return null;
  return (
    <div className="flex flex-wrap gap-3">
      {[
        ['Total', stats.total, 'text-white/70'],
        ['Verified', stats.verified, 'text-emerald-400'],
        ['Failed', stats.failed, 'text-rose-400'],
        ['Rolled Back', stats.rolledBack, 'text-amber-400'],
        ['Fake Greens', stats.fakeGreens, 'text-red-400'],
      ].map(([label, value, color]) => (
        <div key={label as string} className="flex items-center gap-2 rounded-lg border border-white/8 bg-white/[0.025] px-3 py-1.5">
          <span className="text-[9px] font-mono uppercase tracking-widest text-white/30">{label}</span>
          <span className={`text-sm font-black font-mono ${color}`}>{value as number}</span>
        </div>
      ))}
    </div>
  );
}

// ── Receipt Row ───────────────────────────────────────────────────────────────

function ReceiptRow({ row, selected, onClick }: { row: ProofReceipt; selected: boolean; onClick: () => void }) {
  const statusColor = STATUS_COLORS[row.status] ?? 'text-white/40';
  const riskColor = RISK_COLORS[row.risk] ?? 'text-white/30';
  const verifyColor = VERIFY_COLORS[row.verification.result] ?? 'text-white/20';

  return (
    <tr
      onClick={onClick}
      className={`cursor-pointer border-t border-white/5 transition-colors hover:bg-white/[0.03] ${selected ? 'bg-cyan-400/10' : ''}`}
    >
      {/* Timestamp */}
      <td className="px-3 py-2 text-[10px] font-mono text-white/35 whitespace-nowrap">
        <div title={row.at}>{timeAgo(row.at)}</div>
      </td>
      {/* Agent + Tool */}
      <td className="px-3 py-2">
        <div className="text-xs font-bold text-white/70">{row.agent}</div>
        <div className="text-[10px] font-mono text-cyan-400/60">{row.tool}</div>
      </td>
      {/* Operation / Claim */}
      <td className="px-3 py-2 max-w-xs">
        <div className="text-xs text-white/60 truncate" title={row.claim}>{row.claim || '—'}</div>
        {row.project && <div className="text-[9px] font-mono text-white/25">{row.project}</div>}
      </td>
      {/* Status */}
      <td className="px-3 py-2 whitespace-nowrap">
        <span className={`text-[10px] font-mono font-bold uppercase tracking-wider ${statusColor}`}>
          {row.status}
        </span>
      </td>
      {/* Verify */}
      <td className="px-3 py-2 whitespace-nowrap">
        <span className={`text-[10px] font-mono ${verifyColor}`}>
          {row.verification.result}
        </span>
      </td>
      {/* Risk */}
      <td className="px-3 py-2 whitespace-nowrap">
        <span className={`text-[10px] font-mono ${riskColor}`}>{row.risk}</span>
      </td>
      {/* Files */}
      <td className="px-3 py-2">
        <div className="flex flex-wrap gap-1">
          {row.filesTouched.slice(0, 2).map(f => (
            <span key={f} className="max-w-24 truncate rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[9px] font-mono text-white/40" title={f}>{f}</span>
          ))}
          {row.filesTouched.length > 2 && (
            <span className="text-[9px] font-mono text-white/20">+{row.filesTouched.length - 2}</span>
          )}
        </div>
      </td>
      {/* ID */}
      <td className="px-3 py-2 text-[9px] font-mono text-white/20 whitespace-nowrap">
        {shortId(row.id)}
      </td>
    </tr>
  );
}

// ── Timeline View ─────────────────────────────────────────────────────────────

function TimelineView({ rows }: { rows: ProofReceipt[] }) {
  // Group by date
  const groups: Record<string, ProofReceipt[]> = {};
  for (const row of rows) {
    const date = new Date(row.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    if (!groups[date]) groups[date] = [];
    groups[date].push(row);
  }

  const statusDot: Record<string, string> = {
    verified: 'bg-emerald-400',
    failed: 'bg-rose-400',
    'rolled-back': 'bg-amber-400',
    applied: 'bg-cyan-400',
    proposed: 'bg-violet-400',
    rejected: 'bg-red-400',
    info: 'bg-white/20',
  };

  return (
    <div className="space-y-6">
      {Object.entries(groups).map(([date, groupRows]) => (
        <div key={date}>
          <div className="mb-2 text-[9px] font-mono uppercase tracking-widest text-white/25">{date}</div>
          <div className="relative border-l border-white/10 pl-5 space-y-4">
            {groupRows.map(row => (
              <div key={row.id} className="relative">
                {/* Dot */}
                <div className={`absolute -left-[21px] top-1.5 h-2 w-2 rounded-full ${statusDot[row.status] ?? 'bg-white/20'}`} />
                <div className="rounded-lg border border-white/8 bg-white/[0.025] p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="text-[10px] font-mono text-cyan-400/70">{row.agent}/{row.tool}</span>
                      <div className="mt-0.5 text-xs text-white/70">{row.claim || '—'}</div>
                    </div>
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <span className={`text-[9px] font-mono font-bold uppercase ${STATUS_COLORS[row.status] ?? 'text-white/40'}`}>{row.status}</span>
                      <span className="text-[9px] font-mono text-white/25">{timeAgo(row.at)}</span>
                    </div>
                  </div>
                  {row.verification.ran && (
                    <div className="mt-2 text-[9px] font-mono text-white/30">
                      verify: <span className={VERIFY_COLORS[row.verification.result] ?? 'text-white/20'}>{row.verification.result}</span>
                      {' — '}{row.verification.ran}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Detail Panel ─────────────────────────────────────────────────────────────

function DetailPanel({ row, onClose }: { row: ProofReceipt; onClose: () => void }) {
  return (
    <div className="rounded-xl border border-cyan-300/15 bg-black/40 p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="rounded border border-cyan-300/20 bg-black/40 px-2 py-1 text-[9px] font-mono text-cyan-100/65">PROOF</span>
          <span className="text-xs font-bold text-white/70">{row.agent}</span>
          <span className="text-xs text-white/30">/</span>
          <span className="text-xs font-mono text-cyan-400">{row.tool}</span>
        </div>
        <button onClick={onClose} className="text-lg font-mono text-white/30 hover:text-white/60 transition-colors">×</button>
      </div>

      {/* Key fields */}
      <div className="grid grid-cols-2 gap-2 mb-4">
        {[
          ['Status', <span key="s" className={STATUS_COLORS[row.status] ?? 'text-white/40'}>{row.status}</span>],
          ['Verify', <span key="v" className={VERIFY_COLORS[row.verification.result] ?? 'text-white/20'}>{row.verification.result}</span>],
          ['Risk', <span key="r" className={RISK_COLORS[row.risk] ?? 'text-white/30'}>{row.risk}</span>],
          ['Project', row.project || '—'],
          ['Model', row.model || '—'],
          ['Provider', row.provider || '—'],
        ].map(([label, value]) => (
          <div key={label as string} className="rounded border border-white/8 bg-white/[0.025] px-3 py-2">
            <div className="text-[8px] font-mono uppercase tracking-widest text-white/25">{label}</div>
            <div className="mt-0.5 text-xs font-mono text-white/70">{value}</div>
          </div>
        ))}
      </div>

      {/* Claim */}
      <div className="mb-4">
        <div className="mb-1 text-[8px] font-mono uppercase tracking-widest text-white/25">Claim</div>
        <div className="rounded border border-white/8 bg-white/[0.025] p-2 text-xs text-white/70">{row.claim || '—'}</div>
      </div>

      {/* Verification */}
      {row.verification.ran && (
        <div className="mb-4">
          <div className="mb-1 text-[8px] font-mono uppercase tracking-widest text-white/25">Verification</div>
          <div className="space-y-1">
            <div className="text-[10px] font-mono text-white/40">ran: <span className="text-white/60">{row.verification.ran}</span></div>
            {row.verification.detail && (
              <div className="text-[10px] font-mono text-white/40">detail: <span className="text-white/60">{row.verification.detail}</span></div>
            )}
          </div>
        </div>
      )}

      {/* Evidence */}
      {row.evidence.length > 0 && (
        <div className="mb-4">
          <div className="mb-1 text-[8px] font-mono uppercase tracking-widest text-white/25">Evidence ({row.evidence.length})</div>
          <div className="space-y-1">
            {row.evidence.map((e, i) => (
              <div key={i} className="rounded border border-white/8 bg-white/[0.025] p-1.5 text-[10px] font-mono text-white/50">{e}</div>
            ))}
          </div>
        </div>
      )}

      {/* Files touched */}
      {row.filesTouched.length > 0 && (
        <div className="mb-4">
          <div className="mb-1 text-[8px] font-mono uppercase tracking-widest text-white/25">Files Touched ({row.filesTouched.length})</div>
          <div className="flex flex-wrap gap-1">
            {row.filesTouched.map(f => (
              <span key={f} className="rounded border border-white/10 bg-white/[0.04] px-2 py-1 text-[10px] font-mono text-cyan-400/60">{f}</span>
            ))}
          </div>
        </div>
      )}

      {/* Rollback */}
      {row.rollback && (
        <div className="mb-4">
          <div className="mb-1 text-[8px] font-mono uppercase tracking-widest text-white/25">Rollback Recipe</div>
          <div className="rounded border border-amber-400/10 bg-amber-400/5 p-2 text-[10px] font-mono text-amber-300/70">{row.rollback}</div>
        </div>
      )}

      {/* Full JSON */}
      <details className="group">
        <summary className="cursor-pointer text-[9px] font-mono uppercase tracking-widest text-white/25 hover:text-white/40 transition-colors">
          Full Receipt JSON
        </summary>
        <div className="mt-2">
          <JsonPanel data={row} />
        </div>
      </details>
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────

export default function ProofLedgerPage() {
  const [rows, setRows] = useState<ProofReceipt[]>([]);
  const [stats, setStats] = useState<LedgerStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [filterStatus, setFilterStatus] = useState<FilterStatus>('');
  const [searchOp, setSearchOp] = useState('');
  const [view, setView] = useState<'table' | 'timeline'>('table');

  // Selection
  const [selected, setSelected] = useState<ProofReceipt | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params: Record<string, string | number> = { limit: 200 };
      if (filterStatus) params.status = filterStatus;
      const res = await fetch(apiUrl(params));
      const data = await res.json();
      if (data.ok) {
        // Client-side search filter
        let receipts: ProofReceipt[] = data.rows || [];
        if (searchOp.trim()) {
          const q = searchOp.toLowerCase();
          receipts = receipts.filter(r =>
            r.tool.toLowerCase().includes(q) ||
            r.action.toLowerCase().includes(q) ||
            r.agent.toLowerCase().includes(q) ||
            r.claim.toLowerCase().includes(q)
          );
        }
        setRows(receipts);
      } else {
        setError(data.error || 'Failed to load ledger');
      }
      // Load stats in parallel
      const statsRes = await fetch(apiUrl({ stats: 1 }));
      const statsData = await statsRes.json();
      if (statsData.ok) setStats(statsData.stats);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [filterStatus, searchOp]);

  useEffect(() => { loadData(); }, [loadData]);

  const statusOptions: { value: FilterStatus; label: string }[] = [
    { value: '', label: 'All Statuses' },
    { value: 'verified', label: 'Verified' },
    { value: 'applied', label: 'Applied' },
    { value: 'failed', label: 'Failed' },
    { value: 'rolled-back', label: 'Rolled Back' },
    { value: 'proposed', label: 'Proposed' },
    { value: 'rejected', label: 'Rejected' },
    { value: 'info', label: 'Info' },
  ];

  return (
    <div className="min-h-full bg-[#05070c] p-5 text-white">
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-lg font-black uppercase tracking-[0.18em] text-cyan-100">Proof Ledger</div>
          <div className="mt-1 max-w-2xl text-sm leading-6 text-white/40">
            Append-only evidence trail: every state-changing action recorded with claim, proof, verification result, and rollback recipe.
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={loadData} className="rounded border border-white/10 px-3 py-1.5 text-xs font-bold text-white/60 hover:text-white/90 hover:border-white/20 transition-all">
            Refresh
          </button>
        </div>
      </div>

      {/* Stats */}
      <div className="mb-4">
        <StatsBar stats={stats} />
      </div>

      {/* Filters */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <select
          value={filterStatus}
          onChange={e => setFilterStatus(e.target.value as FilterStatus)}
          className="rounded border border-white/10 bg-black/60 px-3 py-1.5 text-xs font-mono text-white/70 outline-none focus:border-cyan-400/40"
        >
          {statusOptions.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <input
          type="text"
          value={searchOp}
          onChange={e => setSearchOp(e.target.value)}
          placeholder="Search agent, tool, operation…"
          className="flex-1 min-w-48 rounded border border-white/10 bg-black/60 px-3 py-1.5 text-xs font-mono text-white/70 placeholder:text-white/25 outline-none focus:border-cyan-400/40"
        />
        <div className="flex rounded-lg border border-white/10 bg-white/[0.025] overflow-hidden">
          {([['table', 'Table'], ['timeline', 'Timeline']] as const).map(([v, label]) => (
            <button
              key={v}
              onClick={() => setView(v)}
              className={`px-3 py-1.5 text-[10px] font-mono font-bold uppercase tracking-wider transition-all ${view === v ? 'bg-cyan-400/20 text-cyan-300 border-x border-white/10' : 'text-white/30 hover:text-white/60'}`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="text-[10px] font-mono text-white/25">{rows.length} receipts</span>
      </div>

      {/* Error */}
      {error && (
        <div className="mb-4 rounded-xl border border-rose-400/20 bg-rose-400/10 p-4 text-sm text-rose-300">
          {error}
        </div>
      )}

      {/* Loading */}
      {loading && !rows.length && (
        <div className="flex items-center justify-center py-20 text-xs font-mono text-white/30 uppercase tracking-widest">
          Loading ledger…
        </div>
      )}

      {/* Empty state */}
      {!loading && !error && rows.length === 0 && (
        <div className="flex flex-col items-center justify-center py-20 space-y-2">
          <div className="text-3xl">📋</div>
          <div className="text-sm text-white/30">No receipts found</div>
          <div className="text-xs text-white/20">Actions recorded by agents appear here</div>
        </div>
      )}

      {/* Content */}
      {!loading && !error && rows.length > 0 && (
        <div className="grid grid-cols-12 gap-4">
          {/* Table / Timeline */}
          <div className={`col-span-12 xl:col-span-${selected ? '7' : '12'}`}>
            {view === 'table' ? (
              <div className="rounded-xl border border-white/8 bg-white/[0.02] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-white/8 bg-white/[0.03]">
                        {['When', 'Agent / Tool', 'Operation / Claim', 'Status', 'Verify', 'Risk', 'Files', 'ID'].map(h => (
                          <th key={h} className="px-3 py-2 text-left text-[8px] font-mono uppercase tracking-widest text-white/25 font-normal">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(row => (
                        <ReceiptRow
                          key={row.id}
                          row={row}
                          selected={selected?.id === row.id}
                          onClick={() => setSelected(prev => prev?.id === row.id ? null : row)}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-white/8 bg-white/[0.02] p-4">
                <TimelineView rows={rows} />
              </div>
            )}
          </div>

          {/* Detail panel */}
          {selected && (
            <div className="col-span-12 xl:col-span-5">
              <DetailPanel row={selected} onClose={() => setSelected(null)} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
