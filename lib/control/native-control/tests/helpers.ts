import type { OperationRequest } from '../src/sdk/types.js';
export function op(extra: Partial<OperationRequest> = {}): OperationRequest {
  return {
    id: extra.id ?? 'op-1',
    application: extra.application ?? 'demo',
    capability: extra.capability ?? 'project.build',
    action: extra.action ?? 'run',
    args: extra.args ?? {},
    mutatesState: extra.mutatesState ?? true,
    destructive: extra.destructive ?? false,
    verification: extra.verification ?? { mode:'EXIT_CODE' },
    idempotencyKey: extra.idempotencyKey ?? 'idem-1',
    fallback: extra.fallback ?? {
      enabled:true, maxAttempts:5,
      fallbackOn:['CAPABILITY_UNAVAILABLE','TRANSPORT_FAILURE','TIMEOUT','VERSION_MISMATCH','APPLICATION_NOT_RUNNING','PROCESS_CRASH'],
      preserveProcessState:true, preserveCheckpoint:true
    },
    metadata: extra.metadata ?? {
      goalId:'goal-1', workflowId:'wf-1', nodeId:'IMPLEMENTATION',
      forgeIteration:1, soulId:'engineer', providerId:'provider-a'
    }
  };
}
