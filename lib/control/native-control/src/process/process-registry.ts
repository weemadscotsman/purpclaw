export interface OwnedProcess {
  processId: string;
  osPid?: number;
  ownerGoalId: string;
  ownerWorkflowId: string;
  application: string;
  startedByDriver: string;
  startedAt: string;
  status: 'STARTING' | 'RUNNING' | 'EXITED' | 'CRASHED' | 'UNKNOWN';
}

export class ProcessRegistry {
  private states = new Map<string, OwnedProcess>();

  register(state: OwnedProcess): void { this.states.set(state.processId, state); }

  findHealthyOwned(application: string, goalId: string): OwnedProcess | undefined {
    return [...this.states.values()].find(p =>
      p.application === application && p.ownerGoalId === goalId && p.status === 'RUNNING'
    );
  }

  list(application?: string): OwnedProcess[] {
    const all = [...this.states.values()];
    return application ? all.filter(p => p.application === application) : all;
  }
}
