'use strict';
// lib/agents-runtime.js
//
// Canonical bridge for MessageActionService.SEND_AGENT.
// Wires agent-registry + SubagentBridge into a single delegate() entrypoint.
// Per docs/PURPCLAW_MESSAGE_ACTION_SPEC.md §"SEND_AGENT → agents.delegate(bubble.context)".
//
// Contract:
//   - delegate({ context, sessionId, fromBubbleId, agentKey?, task? }) → {ok, runId, output?, error?}
//   - Reads agents/AGENT_REGISTRY.json via agent-registry.getAgent(agentKey).
//   - Invokes SubagentBridge.run(task, opts) under the hood.
//   - Never throws across the boundary; failures are returned as {ok:false, error:{code,reason}}.
//
// Failures:
//   AGENT_NOT_FOUND     — agentKey not in registry
//   AGENT_BRIDGE_DOWN   — SubagentBridge.healthAll reports unhealthy for that agent
//   DELEGATION_REJECTED — run returned ok:false

const path = require('path');

let _registry = null;
let _bridge = null;
let _registryErr = null;
let _bridgeErr = null;
try { _registry = require('./agent-registry'); } catch (e) { _registryErr = e; }
try { _bridge = require('./subagent-bridge'); } catch (e) { _bridgeErr = e; }

function _fallback(reason, code) {
  return { ok: false, error: { code: code || 'BRIDGE_UNAVAILABLE', reason } };
}

async function delegate(req) {
  if (!_registry || !_bridge) {
    return _fallback(
      `agents-runtime bridge not loadable: registry=${!!_registry} bridge=${!!_bridge} (registryErr=${_registryErr && _registryErr.message}; bridgeErr=${_bridgeErr && _bridgeErr.message})`
    );
  }
  const ctx = (req && req.context) || {};
  const agentKey = ctx.agentKey || req.agentKey || 'default';
  const task = ctx.task || req.task || (req.bubbleText ? String(req.bubbleText) : '');

  let agent;
  try { agent = _registry.getAgent(agentKey); }
  catch (e) { return _fallback(`registry.getAgent(${agentKey}) failed: ${e.message}`, 'AGENT_NOT_FOUND'); }
  if (!agent) return _fallback(`agent "${agentKey}" not in registry`, 'AGENT_NOT_FOUND');

  // agent-registry records (model=minimax/MiniMax-M3 etc.) describe in-process
  // model-routed agents, NOT CLI-spawnable subagents. SubagentBridge ships
  // external CLI configs (claude-code/codex/dsh). The two systems don't share
  // vocabulary, so trying to bridge them produces AGENT_BRIDGE_DOWN with no
  // actionable fix. Surface a clean error instead of lying about delegation.
  // Per spec, SEND_AGENT is a bridge that "mints sessions" — for in-process
  // agents the operator should call the canonical model-router path, not the
  // CLI-spawner.
  const isInternalModelAgent = agent.model && (
    agent.model.startsWith('minimax/') ||
    agent.model.startsWith('anthropic/') && agent.type === 'swarm' ||
    agent.type === 'swarm'
  );
  if (isInternalModelAgent) {
    return {
      ok: false,
      error: {
        code: 'AGENT_MODEL_NOT_DELEGATABLE',
        reason: `agent "${agentKey}" is an in-process model-routed agent (model=${agent.model}, type=${agent.type}); SubagentBridge only spawns external CLIs (claude-code/codex/dsh). Use the model-router path, not the CLI-spawner.`,
        agentType: agent.type || null,
        agentModel: agent.model || null,
      },
    };
  }

  // External CLI path: agent must declare a `bridge` field naming a registered
  // SubagentBridge config (claude-code / codex / dsh). Fetch that config and
  // hand it to the SubagentBridge ctor with the shape it requires
  // ({name, bin, argsFor, parseOutput, ...}).
  const bridgeName = agent.bridge || agent.subagentBridge || null;
  if (!bridgeName) {
    return _fallback(
      `agent "${agentKey}" has no .bridge field; SubagentBridge needs {name, bin, argsFor, parseOutput}. Set agent.bridge = "claude-code"|"codex"|"dsh" to make it CLI-delegatable.`,
      'AGENT_BRIDGE_DOWN'
    );
  }

  let bridgeConfig = null;
  try {
    if (typeof _bridge.get === 'function') bridgeConfig = _bridge.get(bridgeName);
    if (!bridgeConfig && typeof _bridge.list === 'function') {
      const all = _bridge.list();
      bridgeConfig = all.find(b => b && b.name === bridgeName) || null;
    }
  } catch (e) {
    return _fallback(`bridge lookup for "${bridgeName}" failed: ${e.message}`, 'AGENT_BRIDGE_DOWN');
  }
  if (!bridgeConfig) {
    return _fallback(`bridge "${bridgeName}" not registered in SubagentBridge (known: ${(_bridge.list && _bridge.list().map(b => b.name).join(',')) || 'unknown'})`, 'AGENT_BRIDGE_DOWN');
  }

  let BridgeCtor;
  try { BridgeCtor = _bridge.SubagentBridge || _bridge.default || _bridge; }
  catch (e) { return _fallback(`SubagentBridge ctor missing: ${e.message}`, 'AGENT_BRIDGE_DOWN'); }

  let bridgeInstance;
  try { bridgeInstance = new BridgeCtor(bridgeConfig); }
  catch (e) { return _fallback(`bridge init failed: ${e.message}`, 'AGENT_BRIDGE_DOWN'); }

  // Health check first so we don't spawn a doomed run.
  try {
    const h = await Promise.resolve(bridgeInstance.health ? bridgeInstance.health() : { ok: true });
    if (h && h.ok === false) return _fallback(`agent "${agentKey}" unhealthy: ${h.reason || 'unknown'}`, 'AGENT_BRIDGE_DOWN');
  } catch (_) { /* health probe failure → fall through; bridge.run() will surface */ }

  let runResult;
  try {
    if (typeof bridgeInstance.run !== 'function') {
      return _fallback(`agent "${agentKey}" bridge has no .run() method`, 'AGENT_BRIDGE_DOWN');
    }
    runResult = await bridgeInstance.run(task, {
      sessionId: req.sessionId || null,
      fromBubbleId: req.fromBubbleId || null,
      cwd: process.cwd(),
    });
  } catch (e) {
    return _fallback(`bridge.run threw: ${e.message}`, 'AGENT_BRIDGE_DOWN');
  }

  if (!runResult || runResult.ok === false) {
    return { ok: false, error: { code: 'DELEGATION_REJECTED', reason: (runResult && runResult.reason) || 'bridge.run returned ok:false' }, runResult };
  }
  return {
    ok: true,
    runId: runResult.runId || runResult.id || null,
    output: runResult.output || runResult.result || null,
    agentKey,
  };
}

module.exports = {
  delegate,
  // Test/inspection helpers — never used by callers.
  _state: () => ({ registryOk: !!_registry, bridgeOk: !!_bridge, registryErr: _registryErr && _registryErr.message, bridgeErr: _bridgeErr && _bridgeErr.message }),
};
