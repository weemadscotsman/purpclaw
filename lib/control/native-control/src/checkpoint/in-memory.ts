export interface ControlCheckpoint {
  goalId: string;
  workflowId: string;
  nodeId: string;
  forgeIteration: number;
  soulId: string;
  providerId: string;
  driverId?: string;
  controlSurface?: string;
  operationId?: string;
  idempotencyKey?: string;
  mutationCommitted?: boolean;
  verified?: boolean;
  timestamp: string;
}

export class InMemoryCheckpointStore {
  private records: ControlCheckpoint[] = [];
  save(c: ControlCheckpoint): void { this.records.push(structuredClone(c)); }
  latest(goalId: string): ControlCheckpoint | undefined {
    return [...this.records].reverse().find(c => c.goalId === goalId);
  }
}
