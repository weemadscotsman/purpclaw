'use client';

/**
 * UI SHELL 3 — Purple Dawn skin switch (Default / Purple Dawn).
 * ============================================================
 * Persists the choice in localStorage ('pc-skin') so it survives reloads, and
 * navigates to /mission with the matching state. The mission page reads BOTH
 * the ?ui=dawn param and this localStorage key, so the toggle is a durable
 * preference, not just a one-shot URL. Lives in the purple-dawn shell folder.
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

export type SkinId = 'classic' | 'dawn';

export function getSavedSkin(): SkinId {
  if (typeof window === 'undefined') return 'classic';
  return (localStorage.getItem('pc-skin') as SkinId) || 'classic';
}

const SKINS: { id: SkinId; label: string; desc: string; icon: string }[] = [
  { id: 'classic', label: 'Classic Cockpit', desc: 'The original Mission Control shell.', icon: '◉' },
  { id: 'dawn',    label: 'Purple Dawn',      desc: 'The Claude Design skin — live-wired.', icon: '✦' },
];

export function SkinToggle() {
  const router = useRouter();
  const [skin, setSkin] = useState<SkinId>('classic');

  useEffect(() => { setSkin(getSavedSkin()); }, []);

  const choose = (id: SkinId) => {
    setSkin(id);
    try { localStorage.setItem('pc-skin', id); } catch {}
    // Navigate to the mission surface so the change is visible immediately.
    router.push(id === 'dawn' ? '/mission?ui=dawn' : '/mission');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 0' }}>
      <div style={{ fontSize: 10, letterSpacing: 1.5, textTransform: 'uppercase',
        color: 'rgba(245,240,255,0.5)', fontFamily: 'JetBrains Mono, monospace' }}>UI Theme</div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {SKINS.map(s => {
          const active = skin === s.id;
          return (
            <button
              key={s.id}
              onClick={() => choose(s.id)}
              style={{
                flex: '1 1 200px', textAlign: 'left', cursor: 'pointer',
                padding: '12px 14px', borderRadius: 10,
                background: active ? 'rgba(217,70,239,0.14)' : 'rgba(255,255,255,0.02)',
                border: `1px solid ${active ? 'rgba(217,70,239,0.5)' : 'rgba(168,85,247,0.18)'}`,
                color: '#f5f0ff',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 18, color: active ? '#d946ef' : 'rgba(168,85,247,0.6)' }}>{s.icon}</span>
                <span style={{ fontWeight: 700, fontSize: 13 }}>{s.label}</span>
                {active && <span style={{ marginLeft: 'auto', fontSize: 9, color: '#34d399', fontFamily: 'JetBrains Mono, monospace' }}>ACTIVE</span>}
              </div>
              <div style={{ marginTop: 4, fontSize: 11, color: 'rgba(245,240,255,0.5)' }}>{s.desc}</div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
