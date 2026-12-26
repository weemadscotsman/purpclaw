'use client';

/**
 * UI SHELL 3 — PURPLE DAWN (Claude Design skin), WIRED TO LIVE DATA.
 * =================================================================
 * Opt-in via /mission?ui=dawn (or Settings → Interface · UI Theme).
 * This is a COMPLETE, self-contained shell: top status strip + sub-tabs + full
 * work area + status ribbon. It is rendered BARE by ShellRouter (NOT wrapped in
 * CockpitShell), so it never nests inside another shell.
 *
 * Every number comes from useMissionData / the live API — never a hardcoded
 * fake. The work area hosts the real CommandPanel command deck at FULL SIZE
 * (boxing it caused the unstyled-text-collapse bug).
 *
 * Theme tokens are scoped to .dawn-root so this skin can't leak into other
 * shells. When the Claude Design HTML lands, its :root block replaces the
 * values here 1:1 (same token names).
 */

import { useEffect, useState } from 'react';
import type { MissionData } from '../../hooks/useMissionData';
import { CommandPanel } from '../../components/CommandPanel';

// ── token scope ─────────────────────────────────────────────────────────────
const DAWN_TOKENS = `
.dawn-root {
  --pc-bg-void:#0a0612; --pc-bg-panel:#140b20; --pc-bg-raised:#1b1030;
  --pc-border:rgba(168,85,247,0.18); --pc-border-strong:rgba(217,70,239,0.4);
  --pc-accent:#a855f7; --pc-accent-2:#d946ef;
  --pc-success:#34d399; --pc-warning:#fbbf24; --pc-danger:#fb7185; --pc-info:#22d3ee;
  --pc-text:#f5f0ff; --pc-text-muted:rgba(245,240,255,0.5); --pc-text-terminal:#c4b5fd;
  --pc-chip-active:rgba(217,70,239,0.22); --pc-glow:rgba(217,70,239,0.5);
  --pc-font-ui:'Inter',system-ui,sans-serif; --pc-font-mono:'JetBrains Mono',monospace;
}
.dawn-root, .dawn-root * { box-sizing:border-box; }
.dawn-card{ background:var(--pc-bg-panel); border:1px solid var(--pc-border);
  border-radius:10px; padding:12px; }
.dawn-card-h{ font-family:var(--pc-font-mono); font-size:9px; letter-spacing:1.5px;
  text-transform:uppercase; color:var(--pc-text-muted); margin-bottom:8px;
  display:flex; align-items:center; justify-content:space-between; }
.dawn-metric{ font-family:var(--pc-font-mono); font-weight:800; }
.dawn-scroll{ overflow-y:auto; scrollbar-width:thin; }
.dawn-dead{ color:var(--pc-danger); font-family:var(--pc-font-mono); font-size:10px; }
.dawn-empty{ color:var(--pc-text-muted); font-family:var(--pc-font-mono); font-size:10px; }
`;

// ── helpers ─────────────────────────────────────────────────────────────────
function reachable(status?: string) {
  return status === 'online' || status === 'healthy' || status === 'ok' || status === 'degraded';
}

function StatCard({ label, value, sub, color = 'var(--pc-info)' }:
  { label: string; value: React.ReactNode; sub?: string; color?: string }) {
  return (
    <div className="dawn-card" style={{ flex: 1, minWidth: 120 }}>
      <div className="dawn-card-h">{label}</div>
      <div className="dawn-metric" style={{ fontSize: 26, color, textShadow: `0 0 12px ${color}55` }}>{value}</div>
      {sub && <div style={{ fontSize: 9, color: 'var(--pc-text-muted)', fontFamily: 'var(--pc-font-mono)', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function StatusPill({ icon, label, value, tone = 'var(--pc-info)' }:
  { icon: string; label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 14px',
      borderRight: '1px solid var(--pc-border)', minWidth: 0 }}>
      <span style={{ color: tone, fontSize: 14 }}>{icon}</span>
      <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.1 }}>
        <span style={{ fontSize: 8, letterSpacing: 1, color: 'var(--pc-text-muted)', fontFamily: 'var(--pc-font-mono)' }}>{label}</span>
        <span style={{ fontSize: 12, fontWeight: 800, color: 'var(--pc-text)', fontFamily: 'var(--pc-font-mono)' }}>{value}</span>
      </div>
    </div>
  );
}

const SUB_TABS: { id: string; label: string; icon: string; href?: string; focus?: string }[] = [
  { id: 'overview',  label: 'Overview',      icon: '▪', href: '/mission?ui=dawn&tab=overview' },
  { id: 'feed',      label: 'Live Feed',     icon: '≋', focus: 'terminal' },
  { id: 'commands',  label: 'Commands',      icon: '▸', focus: 'composer' },
  { id: 'missions',  label: 'Missions',      icon: '⇉', href: '/mission?ui=dawn&tab=harness' },
  { id: 'heist',     label: 'Heist Reports', icon: '◈', href: '/mission?ui=dawn&tab=pipeline' },
  { id: 'insights',  label: 'Insights',      icon: '◎', href: '/mission?ui=dawn&tab=timeline' },
];

export function DawnControlRoom({ data }: { data: MissionData }) {
  const [now, setNow] = useState('');
  const [activeSubTab, setActiveSubTab] = useState('overview');

  useEffect(() => {
    const t = () => setNow(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    t(); const i = setInterval(t, 1000); return () => clearInterval(i);
  }, []);

  // ── derived live numbers (real, from mission data / manifest) ──────────────
  const svcTotal = data.manifest?.services ?? data.services.length;
  const svcUp = data.services.filter(s => reachable(s.status)).length;
  const agentsActive = data.agents.filter(a => a.status === 'working').length;
  const toolsTotal = data.manifest?.tools ?? null;
  const errors = data.logs.filter(l => l.type === 'error').length;
  const eventsCount = data.logs.length;

  const omni = data.omnicodeStatus?.proof;
  const truthPct = typeof omni?.sourceCoveragePercent === 'number' ? omni.sourceCoveragePercent : null;

  const jobsRunning = data.kernelJobs.filter(j => ['running', 'delegated', 'active'].includes(j.state)).length;
  const jobsQueued = data.kernelJobs.filter(j => j.state === 'queued').length;

  const focusZone = (zone: string) => {
    if (zone === 'composer') document.querySelector('.dawn-console textarea')?.scrollIntoView({ behavior: 'smooth' });
    if (zone === 'terminal') document.querySelector('.dawn-console')?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <div className="dawn-root" style={{ height: '100%', display: 'flex', flexDirection: 'column',
      background: 'var(--pc-bg-void)', color: 'var(--pc-text)', fontFamily: 'var(--pc-font-ui)', overflow: 'hidden' }}>
      <style>{DAWN_TOKENS}</style>

      {/* ── TOP STATUS STRIP ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 0, padding: '8px 12px',
        borderBottom: '1px solid var(--pc-border)', background: 'var(--pc-bg-panel)', flexShrink: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', paddingRight: 16, marginRight: 8, borderRight: '1px solid var(--pc-border)' }}>
          <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: 1, color: 'var(--pc-accent-2)' }}>MISSION CONTROL / COMMAND ROOM</span>
          <span style={{ fontSize: 9, color: 'var(--pc-text-muted)', fontFamily: 'var(--pc-font-mono)' }}>OP: PURPLE DAWN · <span style={{ color: 'var(--pc-success)' }}>Active</span></span>
        </div>
        <StatusPill icon="◆" label="SERVICES" value={`${svcUp}/${svcTotal}`} tone={svcUp === svcTotal ? 'var(--pc-success)' : 'var(--pc-warning)'} />
        <StatusPill icon="◉" label="AGENTS" value={`${agentsActive} ACT`} tone="var(--pc-info)" />
        <StatusPill icon="✳" label="TOOLS" value={toolsTotal ?? '—'} tone="var(--pc-accent)" />
        <StatusPill icon="⛨" label="EVENTS" value={eventsCount.toLocaleString()} tone="var(--pc-info)" />
        <StatusPill icon="⊘" label="ERRORS" value={errors} tone={errors ? 'var(--pc-danger)' : 'var(--pc-text-muted)'} />
        <div style={{ flex: 1 }} />
        <a href="/awaken" style={{ padding: '5px 14px', border: '1px solid var(--pc-danger)', borderRadius: 6,
          color: 'var(--pc-danger)', fontFamily: 'var(--pc-font-mono)', fontSize: 11, fontWeight: 800, textDecoration: 'none' }}>AWAKEN</a>
        <span style={{ marginLeft: 14, fontFamily: 'var(--pc-font-mono)', fontSize: 12, color: 'var(--pc-text)' }}>{now}</span>
        <span style={{ marginLeft: 6, fontSize: 8, color: 'var(--pc-text-muted)', fontFamily: 'var(--pc-font-mono)' }}>LOCAL</span>
      </div>

      {/* ── SUB-TAB ROW ── */}
      <div style={{ display: 'flex', gap: 4, padding: '6px 12px', borderBottom: '1px solid var(--pc-border)', flexShrink: 0 }}>
        {SUB_TABS.map(t => {
          const active = activeSubTab === t.id;
          const content = (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 12px', borderRadius: 6,
              fontSize: 11, fontFamily: 'var(--pc-font-mono)', cursor: 'pointer',
              background: active ? 'var(--pc-chip-active)' : 'transparent',
              color: active ? 'var(--pc-text)' : 'var(--pc-text-muted)',
              border: `1px solid ${active ? 'var(--pc-border-strong)' : 'transparent'}` }}>
              <span style={{ color: 'var(--pc-accent-2)' }}>{t.icon}</span>{t.label}
            </span>
          );
          if (t.href) return <a key={t.id} href={t.href} onClick={() => setActiveSubTab(t.id)} style={{ textDecoration: 'none' }}>{content}</a>;
          return <button key={t.id} onClick={() => { setActiveSubTab(t.id); if (t.focus) focusZone(t.focus); }}
            style={{ background: 'none', border: 'none', padding: 0 }}>{content}</button>;
        })}
      </div>

      {/* ── STAT STRIP (thin, above the work area) ── */}
      <div style={{ display: 'flex', gap: 8, padding: '8px 10px 0', flexShrink: 0 }}>
        <StatCard label="Agent Swarm" value={agentsActive} sub="ACTIVE" color="var(--pc-info)" />
        <StatCard label="Truth Score" value={truthPct != null ? `${truthPct}%` : '—'} sub={truthPct != null ? 'INTEGRITY' : 'no omni data'} color="var(--pc-success)" />
        <StatCard label="Reliability" value={data.harnessBenchmarks?.summary?.completionRate != null ? `${Math.round((data.harnessBenchmarks.summary.completionRate) * 100)}%` : '—'} sub="HARNESS" color="var(--pc-accent)" />
        <StatCard label="LLM Calls" value={data.llmLedger?.totalCalls ?? '—'} sub="LEDGER" color="var(--pc-warning)" />
        <StatCard label="Memory" value={data.hostTelemetry?.ramPct != null ? `${data.hostTelemetry.ramPct}%` : '—'} sub="HOST RAM" color="var(--pc-accent-2)" />
      </div>

      {/* ── MAIN WORK AREA = the real command deck, FULL SIZE ──
          Do NOT cram CommandPanel into a small card — it is a full command deck
          (chat + sessions + companion + trace). Given a proper full-height host
          it lays out correctly; boxed, it collapses into an unstyled text dump.
          That collapse WAS the "old UI stacked in the chat box" bug. */}
      <div className="dawn-console" style={{ flex: 1, minHeight: 0, margin: 10, borderRadius: 10,
        border: '1px solid var(--pc-border)', overflow: 'hidden', display: 'flex' }}>
        <CommandPanel data={data} />
      </div>

      {/* ── BOTTOM RIBBON ── */}
      <div style={{ display: 'flex', gap: 0, padding: '6px 12px', borderTop: '1px solid var(--pc-border)',
        background: 'var(--pc-bg-panel)', flexShrink: 0, fontFamily: 'var(--pc-font-mono)', fontSize: 10 }}>
        <RibbonItem icon="⚙" label="Jobs" value={`${jobsRunning} RUNNING`} />
        <RibbonItem icon="≡" label="Queue" value={`${jobsQueued} PENDING`} />
        <RibbonItem icon="⛨" label="Events" value={`${eventsCount} · live`} />
        <RibbonItem icon="⚠" label="Alerts" value={`${errors} ${errors === 1 ? 'WARNING' : 'WARNINGS'}`} tone={errors ? 'var(--pc-danger)' : 'var(--pc-text-muted)'} />
        <div style={{ flex: 1 }} />
        <span style={{ color: 'var(--pc-text-muted)', alignSelf: 'center' }}>
          {data.apiConnected ? <span style={{ color: 'var(--pc-success)' }}>stack online</span> : <span style={{ color: 'var(--pc-danger)' }}>stack offline — chat uses local fallback</span>}
        </span>
      </div>
    </div>
  );
}

function RibbonItem({ icon, label, value, tone = 'var(--pc-text)' }:
  { icon: string; label: string; value: string; tone?: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 16px', borderRight: '1px solid var(--pc-border)' }}>
      <span style={{ color: 'var(--pc-accent-2)' }}>{icon}</span>
      <span style={{ color: 'var(--pc-text-muted)' }}>{label}</span>
      <span style={{ color: tone, fontWeight: 700 }}>{value}</span>
    </div>
  );
}
