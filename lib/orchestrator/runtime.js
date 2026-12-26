'use strict';
// ORCHESTRATOR RUNTIME — one canonical instance, wired to PurpClaw's
// canonical tool executor. Per spec §14: executeCapability MUST be the SAME
// executor runAgent uses (one O-ring). Lease registry backs origin-death checks.

const path = require('path');
const { createOrchestrator } = require('./index');

let _instance = null;

// In-memory origin lease registry. SLASH/UI leases are created per-request by
// execution-lease.js; we register each so derived runs can detect origin death.
const leaseRegistry = new Map();

function registerLease(lease) {
  if (lease && (lease.executionId || lease.id)) {
    leaseRegistry.set(lease.executionId || lease.id, { ...lease, revoked: !!lease.revoked });
    // Bound growth: keep last 200.
    if (leaseRegistry.size > 200) {
      const first = leaseRegistry.keys().next().value;
      leaseRegistry.delete(first);
    }
  }
}

function revokeLease(executionId) {
  const rec = leaseRegistry.get(executionId);
  if (rec) rec.revoked = true;
}

function getOrchestrator() {
  if (_instance) return _instance;
  // Canonical executor: same TOOLS.invoke that runAgent reaches through its
  // toolContext. Gate 3 (assertExecutionLease) lives inside — untouched.
  const TOOLS = require('../tools');
  const _LLM = require('../llm-provider');
  // Planner/verifier ride the same AUTO routing as chat (avoids pinning a single
  // rate-limited provider); collectStream only reads chunk.content (Stream Law).
  const { collectStream } = require('./util');
  _instance = createOrchestrator({
    LLM: _LLM,
    llmChat: async (messages) => {
      const streamFn = _LLM.streamChatAuto || _LLM.streamChat;
      return (await collectStream(streamFn, { messages })).text;
    },
    executeCapability: async (capability, args, ctx) => {
      return TOOLS.invoke(capability, args, ctx);
    },
    emit: () => {}, // SSE rebound per request; CLI surface logs via events later
    loadWorkflow: () => null, // workflow registry lands with persistence board
    originLeaseLookup: (id) => leaseRegistry.get(id) || null,
    dataDir: path.join(process.cwd(), '.purpclaw', 'orchestrator'),
  });
  return _instance;
}

module.exports = { getOrchestrator, registerLease, revokeLease };
