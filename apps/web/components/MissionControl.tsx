// Mission Control — main mission dashboard sidebar
// PurpClaw 2026-09-01 recovery from WON archive integration

import React from 'react';
import { useMissionData } from '../app/hooks/useMissionData';
import { getSavedSkin } from '../app/ui-shells/03-purple-dawn/SkinToggle';

export interface MissionInfo {
  id: string;
  title: string;
  status: 'active' | 'paused' | 'completed' | 'error';
  progress: number;
  startedAt: string;
}

const MISSION_PLACEHOLDERS: MissionInfo[] = [
  { id: 'm1', title: 'Chat Session', status: 'active', progress: 0, startedAt: new Date().toISOString() },
  { id: 'm2', title: 'Council Podcast', status: 'paused', progress: 0, startedAt: '' },
  { id: 'm3', title: 'Research Task', status: 'active', progress: 15, startedAt: '' },
];

export function MissionControl() {
  const { missions, setMissions } = useMissionData();
  const skin = getSavedSkin();

  useEffect(() => {
    if (missions && missions.length > 0) {
      setMissions(missions);
    }
  }, [missions]);

  return (
    <div style={{
      borderRight: '1px solid #445566',
      background: '#0a0e17',
      height: 'calc(100vh - 32px)',
      overflowY: 'auto',
      padding: '20px 16px',
      color: '#c0c0d0',
      fontFamily: 'system-ui, sans-serif',
    }}>
      <div style={{ marginBottom: '20px', paddingBottom: '12px', borderBottom: '1px solid #334455' }}>
        <div style={{ fontWeight: 'bold', fontSize: '14px', color: '#88aacc' }}>
          Missions
        </div>
        <div style={{ fontSize: '12px', color: '#667788', marginTop: '4px' }}>
          {missions?.length || 0} missions
        </div>
      </div>

      <div>
        <div style={{ fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#556677', marginBottom: '8px' }}>
          Active
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {missions?.map(m => (
            <div
              key={m.id}
              style={{
                background: m.status === 'active' ? '#1a2a25' : '#151512',
                border: `1px solid ${m.status === 'active' ? '#334455' : '#2a1a12'}`,
                borderRadius: '6px',
                padding: '8px',
                marginBottom: '4px',
                cursor: 'pointer',
                transition: 'background 0.15s',
                ':hover': { background: m.status === 'active' ? '#18251d' : '#151210' },
              }}
            >
              <div style={{ fontWeight: 'bold', fontSize: '10px', color: '#88aacc', marginBottom: '2px' }}>
                {m.title}
              </div>
              <div style={{ fontSize: '9px', color: m.status === 'active' ? '#66aa88' : '#ff8888' }}>
                {m.status}
              </div>
              <div style={{ fontSize: '9px', color: '#667788' }}>
                Progress: {Math.round(m.progress)}%
              </div>
            </div>
          ))}
        </div>
      </div>

      <div style={{ marginTop: '20px', paddingTop: '12px', borderTop: '1px solid #334455' }}>
        <div style={{ fontSize: '11px', color: '#667788' }}>
          Last update: {new Date().toLocaleTimeString()}
        </div>
      </div>
    </div>
  );
}
