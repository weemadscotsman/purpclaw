'use strict';

/**
 * lib/control/sdk/types.js
 * ══════════════════════════════════════════════════════
 * Shared type definitions for the PurpClaw Native Driver SDK.
 *
 * JavaScript doesn't have runtime types, but JSDoc here is the contract.
 * TypeScript consumers can convert these to .d.ts files.
 *
 * Reference: PURPCLAW_DRIVER_SDK_SPEC.md
 */

/**
 * @typedef {'NATIVE_CLI'|'NATIVE_SDK'|'NATIVE_API'|'DIRECT_PROCESS'|'DIRECT_FILESYSTEM'|'PURPCLAW_DRIVER'|'MCP'} ControlSurface
 */

/**
 * @typedef {object} OperationMetadata
 * @property {string} goalId
 * @property {string} workflowId
 * @property {string} nodeId
 * @property {number} forgeIteration
 * @property {string} soulId
 * @property {string} providerId
 */

/**
 * @typedef {object} ArtifactRef
 * @property {string} path
 * @property {string} type
 * @property {number} size
 * @property {string} hash
 */

/**
 * @typedef {object} DriverContext
 * @property {string} workspace
 * @property {string} [project]
 * @property {OperationMetadata} metadata
 * @property {object} [logger]
 */

/**
 * @typedef {object} DriverIdentity
 * @property {string} driverId
 * @property {string} application
 * @property {string} version
 * @property {ControlSurface} surface
 * @property {string} detectedAt
 */

/**
 * @typedef {object} Capability
 * @property {string} id
 * @property {string[]} actions
 * @property {boolean} mutating
 * @property {string[]} [destructiveActions]
 * @property {boolean} [requiresRunningApplication]
 * @property {boolean} [requiresInteractiveSession]
 */

/**
 * @typedef {object} CapabilityManifest
 * @property {string} application
 * @property {string} driverId
 * @property {Capability[]} capabilities
 */

/**
 * @typedef {object} HealthProblem
 * @property {string} code
 * @property {string} message
 * @property {string} severity  'info'|'warn'|'error'
 */

/**
 * @typedef {object} HealthReport
 * @property {string} driverId
 * @property {'HEALTHY'|'DEGRADED'|'UNAVAILABLE'|'BROKEN'} status
 * @property {boolean} applicationFound
 * @property {boolean} [applicationRunning]
 * @property {string} [version]
 * @property {number} [capabilityCount]
 * @property {number} [latencyMs]
 * @property {HealthProblem[]} problems
 * @property {string} checkedAt
 */

/**
 * @typedef {object} ProcessState
 * @property {string} processId
 * @property {number} [osPid]
 * @property {string} ownerGoalId
 * @property {string} ownerWorkflowId
 * @property {string} application
 * @property {string} startedByDriver
 * @property {string} [commandHash]
 * @property {string} startedAt
 * @property {'STARTING'|'RUNNING'|'EXITED'|'CRASHED'|'UNKNOWN'} status
 */

/**
 * @typedef {object} FileSnapshot
 * @property {string} path
 * @property {string} hash
 * @property {number} size
 * @property {string} snapshot
 */

/**
 * @typedef {object} DriverSnapshot
 * @property {string} id
 * @property {string} driverId
 * @property {unknown} [applicationState]
 * @property {FileSnapshot[]} [files]
 * @property {ProcessState[]} [processes]
 * @property {string} createdAt
 * @property {boolean} restorable
 */

/**
 * @typedef {object} OperationRequest
 * @property {string} id
 * @property {string} application
 * @property {string} capability
 * @property {string} action
 * @property {object} args
 * @property {string} [workspace]
 * @property {string} [project]
 * @property {number} [timeoutMs]
 * @property {string} [idempotencyKey]
 * @property {boolean} mutatesState
 * @property {boolean} destructive
 * @property {VerificationPolicy} verification
 * @property {FallbackPolicy} [fallback]
 * @property {OperationMetadata} metadata
 */

/**
 * @typedef {object} OperationResult
 * @property {string} operationId
 * @property {string} driverId
 * @property {ControlSurface} surface
 * @property {'SUCCESS'|'FAILURE'|'PARTIAL'|'TIMEOUT'|'CANCELLED'} status
 * @property {number} [exitCode]
 * @property {string} [stdout]
 * @property {string} [stderr]
 * @property {unknown} [data]
 * @property {ArtifactRef[]} artifacts
 * @property {ProcessState} [process]
 * @property {boolean} stateChanged
 * @property {boolean} retryable
 * @property {number} durationMs
 * @property {string} startedAt
 * @property {string} finishedAt
 */

/**
 * @typedef {object} PreflightResult
 * @property {boolean} canExecute
 * @property {string[]} [missingPrerequisites]
 * @property {string[]} [warnings]
 * @property {string} checkedAt
 */

/**
 * @typedef {object} VerificationResult
 * @property {boolean} passed
 * @property {string[]} [failedChecks]
 * @property {string} [evidence]
 * @property {string} verifiedAt
 */

/**
 * @typedef {object} RecoveryResult
 * @property {boolean} recovered
 * @property {string} [strategy]
 * @property {string} [note]
 * @property {string} attemptedAt
 */

/**
 * @typedef {object} RestoreResult
 * @property {boolean} restored
 * @property {string[]} [files]
 * @property {string[]} [processes]
 * @property {string} restoredAt
 */

/**
 * @typedef {object} ShutdownPolicy
 * @property {boolean} [terminateProcesses]
 * @property {number} [gracePeriodMs]
 */

/**
 * @typedef {object} ShutdownResult
 * @property {boolean} shutdown
 * @property {string[]} [terminatedProcesses]
 * @property {string} shutdownAt
 */

/**
 * @typedef {object} InspectRequest
 * @property {string} target
 * @property {object} [filters]
 */

/**
 * @typedef {object} InspectResult
 * @property {unknown} state
 * @property {string} inspectedAt
 */

/**
 * @typedef {object} DriverEvent
 * @property {string} type
 * @property {object} payload
 * @property {string} ts
 */

/**
 * @typedef {object} Transaction
 * @property {string} id
 * @property {DriverSnapshot[]} snapshots
 * @property {string} openedAt
 */

/**
 * @typedef {object} DiscoveredCapability
 * @property {string} id
 * @property {string[]} actions
 * @property {string} source  'static'|'runtime_probe'
 */

/**
 * @typedef {object} VerificationPolicy
 * @property {'NONE'} [mode]  Only one of:
 * @property {'EXIT_CODE'} [mode]
 * @property {string} [query]  Required if mode='QUERY_STATE'
 * @property {string[]} [expected]  Required if mode='ARTIFACT'
 * @property {string} [verifier]  Required if mode='CUSTOM'
 * @property {VerificationPolicy[]} [checks]  Required if mode='MULTI'
 */

/**
 * @typedef {object} FallbackPolicy
 * @property {boolean} enabled
 * @property {string[]} [allowedSurfaces]
 * @property {number} [maxAttempts]
 * @property {string[]} [fallbackOn]
 * @property {boolean} [preserveProcessState]
 * @property {boolean} [preserveCheckpoint]
 */

module.exports = {};
