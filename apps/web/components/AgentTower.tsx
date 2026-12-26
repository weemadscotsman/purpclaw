// Agent Tower — sidebar registry of all agents with their current status
// PurpClaw 2026-09-01 recovery from WON archive integration

import React from 'react';
import { useMissionData } from '../app/hooks/useMissionData';
import { getSavedSkin } from '../app/ui-shells/03-purple-dawn/SkinToggle';
import { MissionData } from '../app/hooks/useMissionData';

export interface AgentTowerState {
  agents: TowerAgent[];
  loading: boolean;
  lastUpdate: number;
}

export interface TowerAgent {
  id: string;
  name: string;
  role: string;
  division: string;
  status: MissionData['agents'][number]['status'];
  metadata?: Record<string, any>;
}


export function AgentTower() {
  const { agents } = useMissionData();
  const skin = getSavedSkin();
  const state: TowerAgent[] = agents.map(a => ({
    id: a.id, name: a.name, role: a.role, division: a.division,
    status: a.status,
  }));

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
          Agent Tower
        </div>
        <div style={{ fontSize: '12px', color: '#667788', marginTop: '4px' }}>
          {agents?.length || 0} agents loaded
        </div>
      </div>

      <div style={{ marginBottom: '12px' }}>
        <div style={{ fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#556677', marginBottom: '8px' }}>
          Agents
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: '8px' }}>
          {state.map(agent => (
            <div
              key={agent.id}
              style={{
                background: agent.status !== 'error' ? '#1a2230' : '#2a1a10',
                border: `1px solid ${agent.status !== 'error' ? '#334455' : '#442222'}`,
                borderRadius: '6px',
                padding: '8px 4px',
                marginBottom: '4px',
                cursor: 'pointer',
                transition: 'background 0.15s',
              }}
            >
              <div style={{ fontWeight: 'bold', fontSize: '10px', color: '#88aabb', marginBottom: '2px' }}>
                {agent.name}
              </div>
              <div style={{ fontSize: '9px', color: agent.status !== 'error' ? '#66aa88' : '#ff8888' }}>
                {agent.status}
              </div>
              <div style={{ fontSize: '9px', color: '#667788' }}>
                {agent.role}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div style={{ fontSize: '11px', color: '#667788', marginTop: '16px' }}>
        Last update: {new Date().toLocaleTimeString()}
      </div>
    </div>
  );
}
