import type { PurpClawDriver } from '../sdk/driver.js';
import type {
  ControlSurface, DriverContext, DriverFailure, DriverFailureKind,
  OperationRequest, OperationResult, VerificationResult
} from '../sdk/types.js';
import { asFailure } from '../sdk/errors.js';
import { DriverRegistry } from './registry.js';

const WEIGHT: Record<ControlSurface, number> = {
  NATIVE_CLI: 700,
  NATIVE_SDK: 600,
  NATIVE_API: 500,
  DIRECT_PROCESS: 400,
  DIRECT_FILESYSTEM: 350,
  PURPCLAW_DRIVER: 300,
  MCP: 10
};

const DEFAULT_FALLBACK: DriverFailureKind[] = [
  'CAPABILITY_UNAVAILABLE','TRANSPORT_FAILURE','TIMEOUT',
  'VERSION_MISMATCH','APPLICATION_NOT_RUNNING','PROCESS_CRASH'
];

export interface RouteResult {
  driver: PurpClawDriver;
  result: OperationResult;
  verification: VerificationResult;
  attempts: Array<{ driverId: string; surface: ControlSurface; failure?: DriverFailure }>;
}

export class ControlRouter {
  constructor(private readonly registry: DriverRegistry) {}

  async candidates(op: OperationRequest, ctx: DriverContext): Promise<PurpClawDriver[]> {
    const out: PurpClawDriver[] = [];
    for (const d of this.registry.list(op.application)) {
      const [health, manifest] = await Promise.all([d.health(ctx), d.capabilities(ctx)]);
      const supports = manifest.capabilities.some(c => c.id === op.capability && c.actions.includes(op.action));
      if (supports && (health.status === 'HEALTHY' || health.status === 'DEGRADED')) out.push(d);
    }
    // Surface weight dominates: WEIGHT * 1000 + priority.
    // Rationale: WEIGHT[surface] is the recommended floor; the per-driver
    // `priority` is a tiebreaker within a surface. Multiplying by 1000
    // prevents a high MCP priority (e.g. 999) from outranking a native
    // surface (which floors at 350_000). Per PURPCLAW_INTEGRATION_MANIFEST
    // §0: native CLI > SDK > API > direct > PurpClaw driver > MCP.
    return out.sort((a,b) => (WEIGHT[b.surface] * 1000 + b.priority) - (WEIGHT[a.surface] * 1000 + a.priority));
  }

  private mayFallback(op: OperationRequest, failure: DriverFailure): boolean {
    if (op.fallback?.enabled === false) return false;
    return (op.fallback?.fallbackOn ?? DEFAULT_FALLBACK).includes(failure.kind);
  }

  async execute(op: OperationRequest, ctx: DriverContext = {}): Promise<RouteResult> {
    const drivers = await this.candidates(op, ctx);
    if (!drivers.length) throw new Error(`No healthy driver supports ${op.application}:${op.capability}:${op.action}`);

    const attempts: RouteResult['attempts'] = [];
    for (const d of drivers.slice(0, op.fallback?.maxAttempts ?? drivers.length)) {
      if (op.fallback?.allowedSurfaces && !op.fallback.allowedSurfaces.includes(d.surface)) continue;

      await ctx.emit?.({ type:'control_driver_selected', timestamp:new Date().toISOString(), operationId:op.id, driverId:d.id, surface:d.surface });

      const pre = await d.preflight(op, ctx);
      if (!pre.ok) {
        const failure: DriverFailure = { kind:'STATE_CONFLICT', message:pre.problems.join('; '), operationId:op.id, driverId:d.id };
        attempts.push({ driverId:d.id, surface:d.surface, failure });
        if (!this.mayFallback(op, failure)) throw failure;
        continue;
      }

      try {
        const result = await d.execute(op, ctx);
        const verification = await d.verify(op, result, ctx);
        if (!verification.passed) {
          const failure: DriverFailure = { kind:'VERIFICATION_FAILURE', message:'Behavioural verification failed', operationId:op.id, driverId:d.id };
          attempts.push({ driverId:d.id, surface:d.surface, failure });
          throw failure;
        }
        attempts.push({ driverId:d.id, surface:d.surface });
        return { driver:d, result, verification, attempts };
      } catch (e) {
        const failure = asFailure(e, op.id, d.id);
        if (!attempts.some(a => a.driverId === d.id && a.failure)) attempts.push({ driverId:d.id, surface:d.surface, failure });
        if (!this.mayFallback(op, failure)) throw failure;

        const recovery = await d.recover(failure, ctx);
        if (recovery.recovered && recovery.retrySameDriver) {
          try {
            const result = await d.execute(op, ctx);
            const verification = await d.verify(op, result, ctx);
            if (verification.passed) return { driver:d, result, verification, attempts };
          } catch {}
        }
        await ctx.emit?.({ type:'control_driver_fallback', timestamp:new Date().toISOString(), operationId:op.id, driverId:d.id, surface:d.surface, payload:{kind:failure.kind} });
      }
    }
    throw attempts.at(-1)?.failure ?? new Error(`All drivers failed for ${op.id}`);
  }
}
