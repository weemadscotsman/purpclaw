// Agent WorkDock — pinned agents at the bottom of the sidebar
// PurpClaw 2026-09-01 recovery

import React, { useState } from 'react';

export interface WorkDockAgent {
  id: string;
  name: string;
  role: string;
  pinned: boolean;
}

const DEFAULT_DOCK: WorkDockAgent[] = [
  { id: 'planner', name: 'Planner', role: 'Strategist', pinned: true },
  { id: 'builder', name: 'Builder', role: 'Executor', pinned: true },
];

export function AgentWorkDock() {
  const [dock, setDock] = useState<WorkDockAgent[]>(DEFAULT_DOCK);

  const togglePin = (id: string) => {
    setDock(prev => prev.map(a => a.id === id ? { ...a, pinned: !a.pinned } : a));
  };

  return (
    <div style={{
      borderTop: '1px solid #334455',
      background: '#0a0e17',
      padding: '12px 16px',
      color: '#c0c0d0',
      fontFamily: 'system-ui, sans-serif',
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
    }}>
      <div style={{ display: 'flex', gap: '12px' }}>
        {dock.map(agent => (
          <div
            key={agent.id}
            style={{
              background: agent.pinned ? '#1a2a20' : '#151a10',
              border: '1px solid #2a2a2a',
              borderRadius: '5px',
              padding: '4px 8px',
              fontSize: '10px',
              color: agent.pinned ? '#66cc88' : '#888888',
              cursor: 'pointer',
              transition: 'background 0.15s',
              ':hover': { background: agent.pinned ? '#182518' : '#151510' },
            }}
          >
            <span style={{ fontWeight: 'bold' }}>{agent.name}</span>
            <span style={{ fontSize: '8px', marginLeft: '4px' }}>{agent.role}</span>
          </div>
        ))}
      </div>

      <div style={{ fontSize: '10px', color: '#667788' }}>
        {dock.length} pinned
      </div>
    </div>
  );
}
