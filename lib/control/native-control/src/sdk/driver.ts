import type {
  CapabilityManifest, ControlSurface, DriverContext, DriverFailure,
  HealthReport, OperationRequest, OperationResult, VerificationResult
} from './types.js';

export interface PurpClawDriver {
  readonly id: string;
  readonly application: string;
  readonly surface: ControlSurface;
  readonly version: string;
  readonly priority: number;

  capabilities(ctx: DriverContext): Promise<CapabilityManifest>;
  health(ctx: DriverContext): Promise<HealthReport>;
  preflight(operation: OperationRequest, ctx: DriverContext): Promise<{ ok: boolean; problems: string[] }>;
  execute(operation: OperationRequest, ctx: DriverContext): Promise<OperationResult>;
  verify(operation: OperationRequest, result: OperationResult, ctx: DriverContext): Promise<VerificationResult>;
  recover(failure: DriverFailure, ctx: DriverContext): Promise<{ recovered: boolean; retrySameDriver: boolean; detail?: string }>;
}
