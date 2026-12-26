import type { DriverFailure, DriverFailureKind } from './types.js';

export class ControlError extends Error {
  readonly failure: DriverFailure;
  constructor(kind: DriverFailureKind, message: string, operationId: string, driverId?: string) {
    super(message);
    this.failure = { kind, message, operationId, driverId };
  }
}

export function asFailure(error: unknown, operationId: string, driverId?: string): DriverFailure {
  if (error instanceof ControlError) return error.failure;
  if (typeof error === 'object' && error && 'kind' in error && 'message' in error) {
    return error as DriverFailure;
  }
  return {
    kind: 'UNKNOWN',
    message: error instanceof Error ? error.message : String(error),
    operationId,
    driverId
  };
}
