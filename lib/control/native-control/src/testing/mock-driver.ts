import type { PurpClawDriver } from '../sdk/driver.js';
import type {
  CapabilityManifest, ControlSurface, DriverContext, DriverFailure,
  HealthReport, OperationRequest, OperationResult, VerificationResult
} from '../sdk/types.js';

export class MockDriver implements PurpClawDriver {
  readonly version = 'test';
  executionCount = 0;

  constructor(
    readonly id: string,
    readonly application: string,
    readonly surface: ControlSurface,
    readonly priority: number,
    private readonly manifest: CapabilityManifest,
    private readonly status: HealthReport['status'] = 'HEALTHY',
    private readonly executeFn?: (op: OperationRequest) => Promise<OperationResult>,
    private readonly verifyFn?: (op: OperationRequest, result: OperationResult) => Promise<VerificationResult>
  ) {}

  async capabilities(_ctx: DriverContext): Promise<CapabilityManifest> { return this.manifest; }

  async health(_ctx: DriverContext): Promise<HealthReport> {
    return { driverId:this.id, status:this.status, applicationFound:true, applicationRunning:true, problems:[], checkedAt:new Date().toISOString() };
  }

  async preflight(_op: OperationRequest, _ctx: DriverContext): Promise<{ok:boolean; problems:string[]}> {
    return { ok:true, problems:[] };
  }

  async execute(op: OperationRequest, _ctx: DriverContext): Promise<OperationResult> {
    this.executionCount++;
    if (this.executeFn) return this.executeFn(op);
    const now = new Date().toISOString();
    return {
      operationId:op.id, driverId:this.id, surface:this.surface, status:'SUCCESS',
      exitCode:0, artifacts:[], stateChanged:op.mutatesState, retryable:false,
      durationMs:1, startedAt:now, finishedAt:now
    };
  }

  async verify(op: OperationRequest, result: OperationResult, _ctx: DriverContext): Promise<VerificationResult> {
    return this.verifyFn ? this.verifyFn(op, result) : { passed:result.status === 'SUCCESS', checks:[{name:'status',passed:result.status === 'SUCCESS'}] };
  }

  async recover(_failure: DriverFailure, _ctx: DriverContext) {
    return { recovered:false, retrySameDriver:false };
  }
}
