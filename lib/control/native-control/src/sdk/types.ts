export type ControlSurface =
  | 'NATIVE_CLI' | 'NATIVE_SDK' | 'NATIVE_API'
  | 'DIRECT_PROCESS' | 'DIRECT_FILESYSTEM'
  | 'PURPCLAW_DRIVER' | 'MCP';

export type DriverFailureKind =
  | 'CAPABILITY_UNAVAILABLE' | 'APPLICATION_NOT_FOUND'
  | 'APPLICATION_NOT_RUNNING' | 'INVALID_ARGUMENT'
  | 'AUTHENTICATION_REQUIRED' | 'PERMISSION_DENIED'
  | 'TRANSPORT_FAILURE' | 'PROCESS_CRASH' | 'TIMEOUT'
  | 'VERSION_MISMATCH' | 'OUTPUT_PARSE_FAILURE'
  | 'STATE_CONFLICT' | 'VERIFICATION_FAILURE' | 'UNKNOWN';

export interface OperationMetadata {
  goalId: string;
  workflowId: string;
  nodeId: string;
  forgeIteration: number;
  soulId: string;
  providerId: string;
}

export type VerificationPolicy =
  | { mode: 'NONE' }
  | { mode: 'EXIT_CODE' }
  | { mode: 'QUERY_STATE'; query: string }
  | { mode: 'ARTIFACT'; expected: string[] }
  | { mode: 'CUSTOM'; verifier: string }
  | { mode: 'MULTI'; checks: VerificationPolicy[] };

export interface FallbackPolicy {
  enabled: boolean;
  allowedSurfaces?: ControlSurface[];
  maxAttempts: number;
  fallbackOn: DriverFailureKind[];
  preserveProcessState: boolean;
  preserveCheckpoint: boolean;
}

export interface OperationRequest {
  id: string;
  application: string;
  capability: string;
  action: string;
  args: Record<string, unknown>;
  workspace?: string;
  project?: string;
  timeoutMs?: number;
  idempotencyKey?: string;
  mutatesState: boolean;
  destructive: boolean;
  verification: VerificationPolicy;
  fallback?: FallbackPolicy;
  metadata: OperationMetadata;
}

export interface OperationResult {
  operationId: string;
  driverId: string;
  surface: ControlSurface;
  status: 'SUCCESS' | 'FAILURE' | 'PARTIAL' | 'TIMEOUT' | 'CANCELLED';
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  data?: unknown;
  artifacts: Array<{ path: string; kind?: string; hash?: string }>;
  stateChanged: boolean;
  retryable: boolean;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
}

export interface VerificationResult {
  passed: boolean;
  checks: Array<{ name: string; passed: boolean; detail?: string }>;
}

export interface CapabilityManifest {
  application: string;
  driverId: string;
  capabilities: Array<{
    id: string;
    actions: string[];
    mutating: boolean;
    destructiveActions?: string[];
    requiresRunningApplication?: boolean;
    requiresInteractiveSession?: boolean;
  }>;
}

export interface DriverFailure {
  kind: DriverFailureKind;
  message: string;
  operationId: string;
  driverId?: string;
  retryable?: boolean;
  cause?: unknown;
}

export interface HealthReport {
  driverId: string;
  status: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'BROKEN';
  applicationFound: boolean;
  applicationRunning?: boolean;
  version?: string;
  problems: Array<{ code: string; detail: string; retryable?: boolean }>;
  checkedAt: string;
}

export interface DriverContext {
  emit?: (event: ControlEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface ControlEvent {
  type: string;
  timestamp: string;
  operationId: string;
  driverId?: string;
  surface?: ControlSurface;
  payload?: Record<string, unknown>;
}
