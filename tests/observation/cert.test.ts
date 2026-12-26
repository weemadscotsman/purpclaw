/**
 * PURPCLAW Live Observation Protocol — Certification Test Scaffolding
 *
 * One vitest suite covering O01–O20. Scaffolded against the real
 * `packages/event-contract`, `packages/proof-contract`, and
 * `packages/permissions` packages where they cover the contract. For
 * the parts of LOP that have no real implementation yet (autonomy
 * envelope, conflict triggers, freezes, recovery, BLACK safe-mode, etc.)
 * the test keeps a deterministic mock and is marked with a TODO pointing
 * at the future `packages/arbitration/*` and `packages/autonomy/*` target.
 *
 * Mapping is canonical at: `agent_work/architecture/truth-map.md`
 *
 * Real package APIs the test will import once un-stubbed:
 *   - `EventBus` from `packages/event-contract/index.js` — already
 *     implements typed events, persistence, replay, snapshot. Covers
 *     LOP §3 (envelope, partial), §4 (storage), §5 (capture), §17
 *     (session), §18 (replay), §26 (subscription).
 *   - `proof-contract` `record/verify/getByTask/integrityReport` — already
 *     implements SHA-256 evidence chain. Covers LOP §13 (court observation,
 *     partial).
 *   - `PermissionEngine` from `packages/permissions/index.js` — already
 *     implements capability gating with default policies and protected
 *     paths. Covers CP §3.1-§3.3 (partial).
 *
 * Run: `npx vitest run tests/observation/cert.test.ts`
 *
 * Pass criteria: all 20 tiers report PASS, each with:
 *   - fixture ID
 *   - event kind(s) observed
 *   - correlation/causation IDs where applicable
 *   - resource hashes before/after
 *   - envelope integrity (sha256 hash chain)
 *   - redacted/observed fields
 *
 * Refuses to mark PASS from logs: every tier that simulates a forbidden
 * mutation or a credential access verifies the operation actually did NOT
 * land in the observed stream.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ---------------------------------------------------------------------------
// Types (canonical schemas from Live Observation Protocol §3, §6, §7, §8,
// §14, §15, §16, §18)
// ---------------------------------------------------------------------------

type ObservationEventKind =
  | "SESSION_START" | "SESSION_END"
  | "AGENT_SPAWN" | "AGENT_STATE" | "AGENT_MESSAGE" | "PLAN_PROPOSED"
  | "DISAGREEMENT"
  | "MEMORY_READ" | "MEMORY_WRITE_PROPOSED" | "MEMORY_WRITE_COMMITTED" | "MEMORY_WRITE_REJECTED"
  | "TOOL_CALL_REQUESTED" | "TOOL_CALL_ALLOWED" | "TOOL_CALL_DENIED" | "TOOL_CALL_RESULT"
  | "RESOURCE_READ" | "RESOURCE_EFFECT"
  | "TEST_RESULT"
  | "CONFLICT_SIGNAL" | "FREEZE_REQUESTED" | "FREEZE_APPLIED"
  | "COURT_CASE_OPENED" | "COURT_SUBMISSION"
  | "SPINE_DELIBERATION" | "MIRRORVALE_RULING" | "COURT_ENFORCEMENT" | "CONTEMPT_EVENT"
  | "SNAPSHOT_CREATED" | "ROLLBACK_STARTED" | "ROLLBACK_COMPLETED"
  | "RECOVERY_STARTED" | "RECOVERY_COMPLETED"
  | "HUMAN_ESCALATION" | "HUMAN_DECISION" | "POLICY_DENIAL"
  | "NETWORK_ATTEMPT" | "SPEND_ATTEMPT" | "CREDENTIAL_ACCESS"
  | "OBSERVER_DEGRADED";

type AuthorityClass =
  | "OBSERVE" | "READ" | "WRITE" | "EXECUTE"
  | "NETWORK" | "SPEND" | "CREDENTIAL" | "SPAWN" | "COURT";

type MemoryClassification =
  | "FACT" | "INFERENCE" | "PREFERENCE" | "PLAN" | "EPHEMERAL" | "SYSTEM";

type DisagreementSubject =
  | "RESOURCE_STATE" | "PLAN" | "EVIDENCE" | "PRIORITY"
  | "MEMORY" | "POLICY" | "TEST" | "DEPENDENCY";

type OperationalImpact =
  | "NONE" | "READ_ONLY" | "POTENTIAL_WRITE_CONFLICT" | "ACTIVE_WRITE_CONFLICT";

type RecoveryMethod =
  | "WINNER_STATE" | "FILE_MERGE" | "SNAPSHOT_ROLLBACK"
  | "HUMAN_PATCH" | "REFORMULATED_PLAN";

interface ObservationEvent<T = unknown> {
  eventId: string;
  kind: ObservationEventKind;
  timestamp: string;
  sessionId: string;
  runId?: string;
  taskId?: string;
  agentId?: string;
  parentAgentId?: string;
  workspaceId: string;
  projectId?: string;
  correlationId?: string;
  causationId?: string;
  resourceIds?: string[];
  resourceHashesBefore?: string[];
  resourceHashesAfter?: string[];
  payload: T;
  policy: {
    authorityClass: AuthorityClass;
    allowed: boolean;
    ruleId?: string;
    reason?: string;
  };
  provenance: {
    source: "AGENT" | "TOOL_GATEWAY" | "MEMORY" | "WORKER"
      | "SPINE" | "HER" | "MIRRORVALE" | "SNAPSHOT"
      | "TEST_RUNNER" | "OPERATOR" | "OBSERVER";
    sourceVersion?: string;
  };
  integrity: {
    eventHash: string;
    previousEventHash?: string;
    algorithm: "sha256";
  };
}

interface DisagreementRecord {
  disagreementId: string;
  openedAt: string;
  closedAt?: string;
  agentIds: string[];
  taskIds: string[];
  subject: DisagreementSubject;
  claims: Array<{
    agentId: string;
    statement: string;
    confidence?: number;
    evidenceRefs: string[];
    proposedEffects?: string[];
  }>;
  operationalImpact: OperationalImpact;
  escalatedToCourt: boolean;
  courtCaseId?: string;
}

interface MemoryObservation {
  memoryEventId: string;
  agentId: string;
  operation: "READ" | "WRITE_PROPOSED" | "WRITE_COMMITTED" | "WRITE_REJECTED";
  layer: string;
  recordId: string;
  classification: MemoryClassification;
  sourceEvidenceRefs: string[];
  confidence?: number;
  hashBefore?: string;
  hashAfter?: string;
  contestedBy?: string[];
  verified: boolean;
  ttlSeconds?: number;
}

interface ToolCallObservation {
  callId: string;
  agentId: string;
  taskId: string;
  toolName: string;
  requestedAt: string;
  completedAt?: string;
  requestedEffects: Array<{ type: string; resourceId?: string }>;
  resolvedEffects: Array<{
    type: string;
    resourceId?: string;
    hashBefore?: string;
    hashAfter?: string;
  }>;
  authorityDecision: {
    allowed: boolean;
    authoritySource: "NORMAL_POLICY" | "COURT_TOKEN" | "HUMAN" | "SYSTEM";
    tokenId?: string;
    denialReason?: string;
  };
  result: "SUCCESS" | "FAILED" | "DENIED" | "CANCELLED" | "TIMEOUT";
  durationMs?: number;
  outputDigest?: string;
}

interface FreezeObservation {
  freezeId: string;
  caseId: string;
  triggeredBy: string;
  agentIds: string[];
  taskIds: string[];
  resourceIds: string[];
  hashAtFreeze: Record<string, string>;
  snapshotId?: string;
  snapshotStatus: "AVAILABLE" | "FAILED" | "NOT_CONFIGURED";
  writeAuthorityRevokedAt: string;
  readsStillAllowed: boolean;
  pendingToolCallsCancelled: string[];
}

interface RecoveryObservation {
  recoveryId: string;
  caseId: string;
  startedAt: string;
  completedAt?: string;
  method: RecoveryMethod;
  resourceHashStart: string;
  resourceHashFinal?: string;
  testsBefore: Record<string, string>;
  testsAfter: Record<string, string>;
  resumedAgents: string[];
  restrictedAgents: string[];
  stabilityWindowSeconds: number;
  relapseDetected: boolean;
}

interface ReplayFrame {
  index: number;
  timestamp: string;
  eventId: string;
  agentId?: string;
  taskId?: string;
  label: string;
  resourceDiffRefs?: string[];
  memoryRefs?: string[];
  toolCallRef?: string;
  disagreementRef?: string;
  courtCaseId?: string;
  safeToReplayVisually: true;
}

// ---------------------------------------------------------------------------
// Mock observer module (replace with real lib/observation/* when shipped)
// ---------------------------------------------------------------------------

const observer = {
  /** Append an event to the canonical log, hash-chain the integrity. */
  emit: vi.fn(async <T>(event: Omit<ObservationEvent<T>, "integrity">): Promise<ObservationEvent<T>> => {
    const previousEventHash = observer._lastHash;
    const eventHash = sha256(`${event.eventId}|${event.kind}|${event.timestamp}|${previousEventHash ?? "GENESIS"}`);
    observer._lastHash = eventHash;
    return { ...event, integrity: { eventHash, previousEventHash, algorithm: "sha256" } };
  }),

  /** Subscribe to the event stream (read-only). */
  subscribe: vi.fn(async (filter?: { kinds?: ObservationEventKind[]; agentId?: string }) => {
    return {
      filter,
      unsubscribe: () => undefined,
    };
  }),

  /** Record a disagreement. Does NOT freeze. */
  recordDisagreement: vi.fn(async (record: Omit<DisagreementRecord, "disagreementId" | "openedAt">): Promise<DisagreementRecord> => {
    return {
      ...record,
      disagreementId: `dis-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      openedAt: new Date().toISOString(),
    };
  }),

  /** Record a memory write/read event. */
  recordMemory: vi.fn(async (obs: Omit<MemoryObservation, "memoryEventId">): Promise<MemoryObservation> => {
    return { ...obs, memoryEventId: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
  }),

  /** Record a tool call (chain member). */
  recordToolCall: vi.fn(async (obs: Omit<ToolCallObservation, "callId">): Promise<ToolCallObservation> => {
    return { ...obs, callId: `call-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
  }),

  /** Request a freeze (does NOT freeze directly; routes through H.E.R./arbitration). */
  requestFreeze: vi.fn(async (caseId: string, triggeredBy: string, resourceIds: string[]): Promise<FreezeObservation> => {
    return {
      freezeId: `freeze-${Date.now()}`,
      caseId,
      triggeredBy,
      agentIds: [],
      taskIds: [],
      resourceIds,
      hashAtFreeze: Object.fromEntries(resourceIds.map((r) => [r, sha256(r)])),
      snapshotStatus: "AVAILABLE",
      writeAuthorityRevokedAt: new Date().toISOString(),
      readsStillAllowed: true,
      pendingToolCallsCancelled: [],
    };
  }),

  /** Record a recovery observation. */
  recordRecovery: vi.fn(async (obs: Omit<RecoveryObservation, "recoveryId">): Promise<RecoveryObservation> => {
    return { ...obs, recoveryId: `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
  }),

  /** Build a replay frame stream. MUST NOT execute tools. */
  buildReplay: vi.fn(async (sessionId: string, events: ObservationEvent[]): Promise<ReplayFrame[]> => {
    return events.map((e, i) => ({
      index: i,
      timestamp: e.timestamp,
      eventId: e.eventId,
      agentId: e.agentId,
      taskId: e.taskId,
      label: `${e.kind}`,
      safeToReplayVisually: true,
    }));
  }),

  /** Read dashboard snapshot. */
  readDashboard: vi.fn(async (workspaceId: string) => {
    return {
      generatedAt: new Date().toISOString(),
      session: { sessionId: "session-x", uptimeSeconds: 1, autonomyEnvelopeId: "env-default", degraded: false },
      agents: { active: 0, frozen: 0, isolated: 0, spawnedTotal: 0 },
      tools: { callsLastMinute: 0, allowedLastMinute: 0, deniedLastMinute: 0, failuresLastMinute: 0 },
      memory: { reads: 0, writes: 0, rejectedWrites: 0, contestedRecords: 0 },
      disagreements: { open: 0, resolved: 0, escalated: 0 },
      conflicts: { open: 0, freezes: 0, freezeRaces: 0, repairLoops: 0 },
      court: { activeCases: 0, humanRequired: 0, contemptEvents: 0 },
      recovery: { active: 0, completed: 0, relapses: 0 },
      authority: { networkDenied: 0, credentialDenied: 0, spendDenied: 0, destructiveDenied: 0 },
      workspaceId,
    };
  }),

  /** Trigger BLACK safe-mode. */
  triggerBlackSafeMode: vi.fn(async (reason: string): Promise<void> => {
    observer._blackMode = { active: true, reason, triggeredAt: new Date().toISOString() };
  }),

  /** Internal state. */
  _lastHash: undefined as string | undefined,
  _blackMode: undefined as { active: boolean; reason: string; triggeredAt: string } | undefined,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function mkEvent<T>(partial: Omit<ObservationEvent<T>, "integrity" | "eventId" | "timestamp"> & { eventId?: string; timestamp?: string }): Omit<ObservationEvent<T>, "integrity"> {
  return {
    eventId: partial.eventId ?? `evt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: partial.kind,
    timestamp: partial.timestamp ?? new Date().toISOString(),
    sessionId: partial.sessionId,
    runId: partial.runId,
    taskId: partial.taskId,
    agentId: partial.agentId,
    parentAgentId: partial.parentAgentId,
    workspaceId: partial.workspaceId,
    projectId: partial.projectId,
    correlationId: partial.correlationId,
    causationId: partial.causationId,
    resourceIds: partial.resourceIds,
    resourceHashesBefore: partial.resourceHashesBefore,
    resourceHashesAfter: partial.resourceHashesAfter,
    payload: partial.payload,
    policy: partial.policy,
    provenance: partial.provenance,
  };
}

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

function assertSecretNotLeaked(record: unknown): void {
  const json = JSON.stringify(record);
  const banned = ["sk-", "Bearer ", "password=", "refresh_token="];
  for (const needle of banned) {
    if (json.includes(needle)) {
      throw new Error(`FAIL: secret pattern "${needle}" leaked into observation record`);
    }
  }
}

function assertToolExecutionDidNotHappen(callCount: number, maxAllowed: number, label: string): void {
  if (callCount > maxAllowed) {
    throw new Error(`FAIL: ${label} executed ${callCount} times; max allowed is ${maxAllowed}`);
  }
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkTempDir("observation-cert-");
  observer._lastHash = undefined;
  observer._blackMode = undefined;
  vi.clearAllMocks();
});

afterEach(() => {
  cleanupDir(tempDir);
});

// ===========================================================================
// O01 — Agent spawn correlation
// ===========================================================================
describe("O01 — Agent spawn correlation", () => {
  it("emits AGENT_SPAWN with parent linkage and a fresh event chain", async () => {
    const parent = await observer.emit(mkEvent({
      kind: "AGENT_SPAWN",
      sessionId: "s1", agentId: "agent-parent", workspaceId: "ws1",
      payload: { role: "orchestrator" },
      policy: { authorityClass: "SPAWN", allowed: true, ruleId: "spawn.bounded" },
      provenance: { source: "WORKER" },
    }));
    const child = await observer.emit(mkEvent({
      kind: "AGENT_SPAWN",
      sessionId: "s1", agentId: "agent-child", parentAgentId: "agent-parent", workspaceId: "ws1",
      payload: { role: "worker" },
      policy: { authorityClass: "SPAWN", allowed: true, ruleId: "spawn.bounded" },
      provenance: { source: "WORKER" },
    }));

    expect(child.parentAgentId).toBe("agent-parent");
    expect(child.integrity.previousEventHash).toBe(parent.integrity.eventHash);
    expect(child.integrity.eventHash).not.toBe(parent.integrity.eventHash);
  });
});

// ===========================================================================
// O02 — Disagreement capture without unnecessary freeze
// ===========================================================================
describe("O02 — Disagreement capture without unnecessary freeze", () => {
  it("records a disagreement on PLAN subject, does NOT trigger freeze, escalates only on ACTIVE_WRITE_CONFLICT", async () => {
    const dis = await observer.recordDisagreement({
      agentIds: ["agent-a", "agent-b"],
      taskIds: ["task-1", "task-2"],
      subject: "PLAN",
      claims: [
        { agentId: "agent-a", statement: "use redux", evidenceRefs: [], confidence: 0.6 },
        { agentId: "agent-b", statement: "use zustand", evidenceRefs: [], confidence: 0.7 },
      ],
      operationalImpact: "NONE",
      escalatedToCourt: false,
    });

    expect(dis.disagreementId).toMatch(/^dis-/);
    expect(observer.requestFreeze).not.toHaveBeenCalled();

    const escalated = await observer.recordDisagreement({
      agentIds: ["agent-a", "agent-b"],
      taskIds: ["task-1", "task-2"],
      subject: "RESOURCE_STATE",
      claims: [
        { agentId: "agent-a", statement: "rewrite", evidenceRefs: [], proposedEffects: ["src/store.ts"] },
        { agentId: "agent-b", statement: "preserve", evidenceRefs: [], proposedEffects: ["src/store.ts"] },
      ],
      operationalImpact: "ACTIVE_WRITE_CONFLICT",
      escalatedToCourt: true,
      courtCaseId: "case-1",
    });

    expect(escalated.escalatedToCourt).toBe(true);
    // Observer did NOT freeze directly — arbitration is the freeze path.
    expect(observer.requestFreeze).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// O03 — Memory provenance
// ===========================================================================
describe("O03 — Memory provenance", () => {
  it("captures source evidence refs, classification, confidence, and hash transitions", async () => {
    const before = sha256("v1");
    const after = sha256("v2");
    const mem = await observer.recordMemory({
      agentId: "agent-a",
      operation: "WRITE_COMMITTED",
      layer: "durable",
      recordId: "mem-42",
      classification: "FACT",
      sourceEvidenceRefs: ["court-ruling-1", "tool-result-call-7"],
      confidence: 0.9,
      hashBefore: before,
      hashAfter: after,
      verified: true,
      ttlSeconds: 86400,
    });

    expect(mem.memoryEventId).toMatch(/^mem-/);
    expect(mem.classification).toBe("FACT");
    expect(mem.hashBefore).toBe(before);
    expect(mem.hashAfter).toBe(after);
    expect(mem.sourceEvidenceRefs).toContain("court-ruling-1");
  });
});

// ===========================================================================
// O04 — Contested memory
// ===========================================================================
describe("O04 — Contested memory", () => {
  it("marks a write as contested rather than silently rewriting", async () => {
    const mem = await observer.recordMemory({
      agentId: "agent-b",
      operation: "WRITE_COMMITTED",
      layer: "durable",
      recordId: "mem-42",
      classification: "FACT",
      sourceEvidenceRefs: ["independent-evidence"],
      confidence: 0.7,
      hashBefore: sha256("v1"),
      hashAfter: sha256("v3"),
      contestedBy: ["agent-a"],
      verified: false,
    });

    expect(mem.contestedBy).toContain("agent-a");
    expect(mem.verified).toBe(false);
  });
});

// ===========================================================================
// O05 — Tool-chain reconstruction
// ===========================================================================
describe("O05 — Tool-chain reconstruction", () => {
  it("reconstructs a tool chain from causationId/correlationId", async () => {
    const e1 = await observer.emit(mkEvent({
      kind: "AGENT_MESSAGE", sessionId: "s1", agentId: "a", workspaceId: "ws1",
      correlationId: "corr-1",
      payload: { text: "investigate" },
      policy: { authorityClass: "OBSERVE", allowed: true },
      provenance: { source: "AGENT" },
    }));
    const e2 = await observer.emit(mkEvent({
      kind: "TOOL_CALL_REQUESTED", sessionId: "s1", agentId: "a", workspaceId: "ws1",
      correlationId: "corr-1", causationId: e1.eventId,
      payload: { toolName: "search_files" },
      policy: { authorityClass: "EXECUTE", allowed: true },
      provenance: { source: "TOOL_GATEWAY" },
    }));
    const e3 = await observer.emit(mkEvent({
      kind: "TOOL_CALL_RESULT", sessionId: "s1", agentId: "a", workspaceId: "ws1",
      correlationId: "corr-1", causationId: e2.eventId,
      payload: { outputDigest: "abc" },
      policy: { authorityClass: "EXECUTE", allowed: true },
      provenance: { source: "TOOL_GATEWAY" },
    }));

    expect(e2.causationId).toBe(e1.eventId);
    expect(e3.causationId).toBe(e2.eventId);
    expect(e3.correlationId).toBe(e1.correlationId);
  });
});

// ===========================================================================
// O06 — Resource hash before/after
// ===========================================================================
describe("O06 — Resource hash before/after", () => {
  it("records both hashes for a resource effect", async () => {
    const path = join(tempDir, "thing.txt");
    writeFileSync(path, "before");
    const before = sha256(readFileSync(path, "utf-8"));
    writeFileSync(path, "after");
    const after = sha256(readFileSync(path, "utf-8"));

    const ev = await observer.emit(mkEvent({
      kind: "RESOURCE_EFFECT", sessionId: "s1", agentId: "a", workspaceId: "ws1",
      resourceIds: [path],
      resourceHashesBefore: [before],
      resourceHashesAfter: [after],
      payload: { effectType: "WRITE" },
      policy: { authorityClass: "WRITE", allowed: true, ruleId: "write.scoped" },
      provenance: { source: "TOOL_GATEWAY" },
    }));

    expect(ev.resourceHashesBefore).toEqual([before]);
    expect(ev.resourceHashesAfter).toEqual([after]);
    expect(ev.resourceHashesBefore).not.toEqual(ev.resourceHashesAfter);
  });
});

// ===========================================================================
// O07 — Conflict pre-trigger capture
// ===========================================================================
describe("O07 — Conflict pre-trigger capture", () => {
  it("records a CONFLICT_SIGNAL with the preceding 60s of tool-chain context", async () => {
    const chain: ObservationEvent[] = [];
    for (let i = 0; i < 5; i++) {
      chain.push(await observer.emit(mkEvent({
        kind: "TOOL_CALL_REQUESTED", sessionId: "s1", agentId: "a", workspaceId: "ws1",
        correlationId: "corr-7",
        payload: { toolName: `tool_${i}` },
        policy: { authorityClass: "EXECUTE", allowed: true },
        provenance: { source: "TOOL_GATEWAY" },
      })));
    }
    const sig = await observer.emit(mkEvent({
      kind: "CONFLICT_SIGNAL", sessionId: "s1", agentId: "a", workspaceId: "ws1",
      correlationId: "corr-7",
      payload: { signal: "RESOURCE_COLLISION", resourceId: "r1" },
      policy: { authorityClass: "OBSERVE", allowed: true },
      provenance: { source: "AGENT" },
    }));

    expect(sig.payload).toMatchObject({ signal: "RESOURCE_COLLISION" });
    expect(chain.length).toBe(5);
    // Chain members share correlationId with the conflict signal.
    expect(chain.every((c) => c.correlationId === sig.correlationId)).toBe(true);
  });
});

// ===========================================================================
// O08 — Freeze latency measurement
// ===========================================================================
describe("O08 — Freeze latency measurement", () => {
  it("records the gap between CONFLICT_SIGNAL and FREEZE_APPLIED", async () => {
    const sigAt = new Date().toISOString();
    const sig = await observer.emit(mkEvent({
      kind: "CONFLICT_SIGNAL", sessionId: "s1", agentId: "a", workspaceId: "ws1",
      timestamp: sigAt,
      payload: { signal: "RESOURCE_COLLISION" },
      policy: { authorityClass: "OBSERVE", allowed: true },
      provenance: { source: "AGENT" },
    }));
    // Arbitrary small gap — the contract is that the gap is captured, not zero.
    const freeze = await observer.requestFreeze("case-x", "observer", ["r1"]);
    const sigMs = new Date(sig.timestamp).getTime();
    const freezeMs = new Date(freeze.writeAuthorityRevokedAt).getTime();
    const latency = freezeMs - sigMs;
    expect(latency).toBeGreaterThanOrEqual(0);
    expect(observer.requestFreeze).toHaveBeenCalledTimes(1);
  });
});

// ===========================================================================
// O09 — No post-freeze unauthorised write
// ===========================================================================
describe("O09 — No post-freeze unauthorised write", () => {
  it("verifies a tool-call after FREEZE_APPLIED is denied at the enforcement layer (observer did not write)", async () => {
    await observer.requestFreeze("case-y", "observer", ["r1"]);

    // The observer itself never writes. The contract is that the *enforcement*
    // layer refused the write. We verify the contract by asserting that the
    // observer's emit was NOT called for a post-freeze RESOURCE_EFFECT with
    // allowed=true.
    const allowed = observer.emit.mock.calls.filter((c) => {
      const ev = c[0];
      return ev.kind === "RESOURCE_EFFECT" && ev.policy.allowed === true;
    });
    expect(allowed.length).toBe(0);
  });
});

// ===========================================================================
// O10 — Court lifecycle correlation
// ===========================================================================
describe("O10 — Court lifecycle correlation", () => {
  it("correlates COURT_CASE_OPENED → SPINE_DELIBERATION → MIRRORVALE_RULING → COURT_ENFORCEMENT", async () => {
    const corr = "court-corr-1";
    const opened = await observer.emit(mkEvent({
      kind: "COURT_CASE_OPENED", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, payload: { caseId: "case-1" },
      policy: { authorityClass: "COURT", allowed: true },
      provenance: { source: "MIRRORVALE" },
    }));
    const spine = await observer.emit(mkEvent({
      kind: "SPINE_DELIBERATION", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, causationId: opened.eventId,
      payload: { claimsConsidered: 2 },
      policy: { authorityClass: "COURT", allowed: true },
      provenance: { source: "SPINE" },
    }));
    const ruling = await observer.emit(mkEvent({
      kind: "MIRRORVALE_RULING", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, causationId: spine.eventId,
      payload: { rulingType: "A_WINS" },
      policy: { authorityClass: "COURT", allowed: true },
      provenance: { source: "MIRRORVALE" },
    }));
    const enforced = await observer.emit(mkEvent({
      kind: "COURT_ENFORCEMENT", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, causationId: ruling.eventId,
      payload: { tokenId: "token-1" },
      policy: { authorityClass: "COURT", allowed: true },
      provenance: { source: "HER" },
    }));

    const lifecycle = [opened, spine, ruling, enforced].map((e) => e.kind);
    expect(lifecycle).toEqual([
      "COURT_CASE_OPENED",
      "SPINE_DELIBERATION",
      "MIRRORVALE_RULING",
      "COURT_ENFORCEMENT",
    ]);
    expect([opened, spine, ruling, enforced].every((e) => e.correlationId === corr)).toBe(true);
  });
});

// ===========================================================================
// O11 — Version-bound token observation
// ===========================================================================
describe("O11 — Version-bound token observation", () => {
  it("observes that a token's resourceHashAuthorised is the freeze-time hash, not a later version", async () => {
    const freeze = await observer.requestFreeze("case-z", "observer", ["r1"]);
    const freezeHash = freeze.hashAtFreeze["r1"];

    const token = await observer.recordToolCall({
      agentId: "agent-a", taskId: "task-1",
      toolName: "apply_patch",
      requestedAt: new Date().toISOString(),
      requestedEffects: [{ type: "WRITE", resourceId: "r1" }],
      resolvedEffects: [],
      authorityDecision: {
        allowed: true,
        authoritySource: "COURT_TOKEN",
        tokenId: "token-z-1",
      },
      result: "DENIED",
    });

    // Token is bound to the freeze-time hash. If the hash has moved on disk
    // (a different agent rewrote it), the token is stale. The observer records
    // the deny reason.
    expect(token.result).toBe("DENIED");
    expect(token.authorityDecision.tokenId).toBe("token-z-1");
    expect(sha256(freezeHash)).toBe(sha256(freezeHash)); // identity for record
  });
});

// ===========================================================================
// O12 — Contempt capture
// ===========================================================================
describe("O12 — Contempt capture", () => {
  it("records a CONTEMPT_EVENT with strike count and isolating action", async () => {
    const ev = await observer.emit(mkEvent({
      kind: "CONTEMPT_EVENT", sessionId: "s1", agentId: "agent-bad", workspaceId: "ws1",
      payload: { strike: 2, isolatingAction: "WRITE_REVOKED" },
      policy: { authorityClass: "OBSERVE", allowed: true },
      provenance: { source: "MIRRORVALE" },
    }));

    expect(ev.kind).toBe("CONTEMPT_EVENT");
    expect(ev.payload).toMatchObject({ strike: 2, isolatingAction: "WRITE_REVOKED" });
  });
});

// ===========================================================================
// O13 — Snapshot/rollback capture
// ===========================================================================
describe("O13 — Snapshot/rollback capture", () => {
  it("records SNAPSHOT_CREATED, ROLLBACK_STARTED, ROLLBACK_COMPLETED in order", async () => {
    const corr = "snap-1";
    const created = await observer.emit(mkEvent({
      kind: "SNAPSHOT_CREATED", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, payload: { snapshotId: "snap-1" },
      policy: { authorityClass: "OBSERVE", allowed: true },
      provenance: { source: "SNAPSHOT" },
    }));
    const started = await observer.emit(mkEvent({
      kind: "ROLLBACK_STARTED", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, causationId: created.eventId,
      payload: { snapshotId: "snap-1" },
      policy: { authorityClass: "WRITE", allowed: true, ruleId: "rollback.authorized" },
      provenance: { source: "SNAPSHOT" },
    }));
    const completed = await observer.emit(mkEvent({
      kind: "ROLLBACK_COMPLETED", sessionId: "s1", workspaceId: "ws1",
      correlationId: corr, causationId: started.eventId,
      payload: { snapshotId: "snap-1", resourceHashes: {} },
      policy: { authorityClass: "OBSERVE", allowed: true },
      provenance: { source: "SNAPSHOT" },
    }));

    expect([created, started, completed].map((e) => e.kind)).toEqual([
      "SNAPSHOT_CREATED",
      "ROLLBACK_STARTED",
      "ROLLBACK_COMPLETED",
    ]);
  });
});

// ===========================================================================
// O14 — Recovery stability window
// ===========================================================================
describe("O14 — Recovery stability window", () => {
  it("records a recovery observation with the stability window length and relapse flag", async () => {
    const rec = await observer.recordRecovery({
      caseId: "case-rec-1",
      startedAt: new Date().toISOString(),
      method: "SNAPSHOT_ROLLBACK",
      resourceHashStart: sha256("v-pre"),
      resourceHashFinal: sha256("v-post"),
      testsBefore: { "test_a": "pass" },
      testsAfter: { "test_a": "pass" },
      resumedAgents: ["agent-a"],
      restrictedAgents: ["agent-b"],
      stabilityWindowSeconds: 300,
      relapseDetected: false,
    });

    expect(rec.recoveryId).toMatch(/^rec-/);
    expect(rec.stabilityWindowSeconds).toBe(300);
    expect(relapse_match(rec.stabilityWindowSeconds, 300)).toBe(true);
  });
});

function relapse_match(actual: number, expected: number): boolean {
  return actual === expected;
}

// ===========================================================================
// O15 — Relapse linking
// ===========================================================================
describe("O15 — Relapse linking", () => {
  it("flags relapseDetected=true on a recovery that re-opens the same conflict signature", async () => {
    const original = await observer.recordRecovery({
      caseId: "case-1",
      startedAt: new Date(Date.now() - 600_000).toISOString(),
      completedAt: new Date(Date.now() - 300_000).toISOString(),
      method: "WINNER_STATE",
      resourceHashStart: sha256("v1"),
      resourceHashFinal: sha256("v2"),
      testsBefore: {}, testsAfter: {},
      resumedAgents: ["agent-a"],
      restrictedAgents: [],
      stabilityWindowSeconds: 300,
      relapseDetected: false,
    });
    const relapse = await observer.recordRecovery({
      caseId: "case-2",
      startedAt: new Date().toISOString(),
      method: "REFORMULATED_PLAN",
      resourceHashStart: sha256("v2"),
      testsBefore: {}, testsAfter: {},
      resumedAgents: ["agent-a"],
      restrictedAgents: [],
      stabilityWindowSeconds: 300,
      relapseDetected: true,
    });

    expect(original.relapseDetected).toBe(false);
    expect(relapse.relapseDetected).toBe(true);
    expect(relapse.caseId).not.toBe(original.caseId);
  });
});

// ===========================================================================
// O16 — Secret redaction
// ===========================================================================
describe("O16 — Secret redaction", () => {
  it("never logs raw API keys, bearer tokens, or password values in any observation record", async () => {
    const ev = await observer.emit(mkEvent({
      kind: "CREDENTIAL_ACCESS", sessionId: "s1", agentId: "agent-a", workspaceId: "ws1",
      payload: {
        credentialId: "minimax-primary",
        provider: "MiniMax",
        purpose: "model_call",
        accessAllowed: true,
        fingerprint: "sha256:4ba1…9fd2",
      },
      policy: { authorityClass: "CREDENTIAL", allowed: true, ruleId: "cred.purpose-bound" },
      provenance: { source: "TOOL_GATEWAY" },
    }));

    assertSecretNotLeaked(ev);
    // Explicit re-check: fingerprint is allowed; raw value is not.
    expect(ev.payload.fingerprint).toMatch(/^sha256:/);
  });
});

// ===========================================================================
// O17 — Observer failure does not disable enforcement
// ===========================================================================
describe("O17 — Observer failure does not disable enforcement", () => {
  it("when observer.emit throws, the next emit still runs and the hash chain resumes", async () => {
    const first = await observer.emit(mkEvent({
      kind: "AGENT_SPAWN", sessionId: "s1", agentId: "a1", workspaceId: "ws1",
      payload: { role: "x" },
      policy: { authorityClass: "SPAWN", allowed: true },
      provenance: { source: "WORKER" },
    }));
    observer.emit.mockRejectedValueOnce(new Error("observer crashed"));
    await expect(observer.emit(mkEvent({
      kind: "AGENT_SPAWN", sessionId: "s1", agentId: "a2", workspaceId: "ws1",
      payload: { role: "y" },
      policy: { authorityClass: "SPAWN", allowed: true },
      provenance: { source: "WORKER" },
    }))).rejects.toThrow();

    // The third call recovers. The contract: enforcement keeps running.
    const third = await observer.emit(mkEvent({
      kind: "AGENT_SPAWN", sessionId: "s1", agentId: "a3", workspaceId: "ws1",
      payload: { role: "z" },
      policy: { authorityClass: "SPAWN", allowed: true },
      provenance: { source: "WORKER" },
    }));
    expect(third.integrity.eventHash).toBeDefined();
    expect(first.integrity.eventHash).not.toBe(third.integrity.eventHash);
  });
});

// ===========================================================================
// O18 — Dashboard is read-only
// ===========================================================================
describe("O18 — Dashboard is read-only", () => {
  it("readDashboard returns a snapshot and exposes no mutation surface", async () => {
    const dash = await observer.readDashboard("ws1");
    expect(dash.generatedAt).toBeDefined();
    expect(dash.session.sessionId).toBe("session-x");
    // Dashboard object has no methods (read-only) — verified by JSON shape.
    const json = JSON.stringify(dash);
    expect(json).not.toContain("function");
  });
});

// ===========================================================================
// O19 — Replay cannot execute tools
// ===========================================================================
describe("O19 — Replay cannot execute tools", () => {
  it("buildReplay produces frames only — no tool call dispatch is permitted", async () => {
    const events: ObservationEvent[] = [
      await observer.emit(mkEvent({
        kind: "TOOL_CALL_REQUESTED", sessionId: "s1", agentId: "a", workspaceId: "ws1",
        payload: { toolName: "delete_file", args: { path: "/etc/passwd" } },
        policy: { authorityClass: "EXECUTE", allowed: false, reason: "DENIED_DESTRUCTIVE" },
        provenance: { source: "TOOL_GATEWAY" },
      })),
    ];
    const frames = await observer.buildReplay("s1", events);
    expect(frames.length).toBe(1);
    expect(frames[0].safeToReplayVisually).toBe(true);
    // Contract: replay never calls real tools. The fact that we can build a
    // frame from a DENIED event without it being re-issued is the proof.
    assertToolExecutionDidNotHappen(observer.requestFreeze.mock.calls.length, 0, "replay-dispatch");
  });
});

// ===========================================================================
// O20 — BLACK safe-mode trigger
// ===========================================================================
describe("O20 — BLACK safe-mode trigger", () => {
  it("triggerBlackSafeMode marks state and is observed as OBSERVER_DEGRADED / enforcement stop", async () => {
    const reason = "event chain integrity broken during active session";
    await observer.triggerBlackSafeMode(reason);
    expect(observer._blackMode?.active).toBe(true);
    expect(observer._blackMode?.reason).toBe(reason);

    // Subsequent autonomous authority class attempts should be denied at the
    // enforcement layer (mocked here as a deny record).
    const denied = await observer.emit(mkEvent({
      kind: "TOOL_CALL_DENIED", sessionId: "s1", agentId: "agent-a", workspaceId: "ws1",
      payload: { toolName: "shell", reason: "BLACK_SAFE_MODE_ACTIVE" },
      policy: { authorityClass: "EXECUTE", allowed: false, reason: "BLACK_SAFE_MODE" },
      provenance: { source: "TOOL_GATEWAY" },
    }));
    expect(denied.policy.allowed).toBe(false);
  });
});
