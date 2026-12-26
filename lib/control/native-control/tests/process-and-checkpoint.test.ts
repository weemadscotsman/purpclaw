import { describe, expect, it } from 'vitest';
import { ProcessRegistry } from '../src/process/process-registry.js';
import { InMemoryCheckpointStore } from '../src/checkpoint/in-memory.js';

describe('process ownership and recovery state', () => {
  it('reuses one healthy owned process', () => {
    const p = new ProcessRegistry();
    p.register({
      processId:'unreal-1', osPid:123, ownerGoalId:'goal',
      ownerWorkflowId:'wf', application:'unreal',
      startedByDriver:'unreal-process', startedAt:new Date().toISOString(),
      status:'RUNNING'
    });
    expect(p.findHealthyOwned('unreal','goal')?.processId).toBe('unreal-1');
    expect(p.list('unreal')).toHaveLength(1);
  });

  it('preserves operation lineage across provider change', () => {
    const s = new InMemoryCheckpointStore();
    const first = {
      goalId:'goal', workflowId:'wf', nodeId:'IMPLEMENTATION',
      forgeIteration:7, soulId:'engineer', providerId:'provider-a',
      driverId:'native', controlSurface:'NATIVE_CLI',
      operationId:'op-42', idempotencyKey:'idem-42',
      mutationCommitted:true, verified:false, timestamp:new Date().toISOString()
    };
    s.save(first);
    s.save({...first, providerId:'provider-b', timestamp:new Date().toISOString()});
    const resumed = s.latest('goal')!;
    expect(resumed.soulId).toBe('engineer');
    expect(resumed.operationId).toBe('op-42');
    expect(resumed.idempotencyKey).toBe('idem-42');
    expect(resumed.providerId).toBe('provider-b');
  });
});
