'use strict';
/**
 * lib/capability-state.js — CANONICAL CAPABILITY STATE (P0 unification, v2)
 *
 * v2 (2026-08-27) — four-state resolver per Eddie's FULL SYSTEM audit.
 * The v1 bug: `installed` was derived from the per-turn ADVERTISED tool list,
 * so a lease-less turn (tools=[]) rendered every capability as
 * "NOT CALLABLE — NOT_INSTALLED (no registered slash command)" while the real
 * registry held 203 tools including `write`. The model correctly refused to
 * fabricate execution — but for the WRONG reason. Truth law:
 *
 *   INSTALLED   — exists in the real tool registry (lib/tools)          [existence]
 *   ADVERTISED  — tool schemas reach the provider THIS turn            [exposure]
 *   CALLABLE    — installed + lease-active + advertised                [authority]
 *
 * A slash command is an INTERFACE onto a capability, never the capability.
 * Command registration never determines existence or callability.
 *
 * Resolver states (exactly one per capability per turn):
 *   CALLABLE          installed + lease + advertised this turn
 *   ACCESS_DENIED     installed but no lease / route forbids / not advertised
 *   APPROVAL_REQUIRED installed + lease but operator approval pending
 *   UNAVAILABLE       not installed/registered on this node
 */

const COMMAND_REGISTRY_FALLBACK = new Set([
  '/workflow', '/goal', '/bigboss', '/model', '/provider', '/tools', '/mcp',
  '/agents', '/clear', '/quiet', '/verbose', '/debug', '/activity', '/logs',
  '/trace', '/status', '/save', '/load', '/cost', '/help', '/update',
]);

const RESOLVER_STATES = Object.freeze([
  'CALLABLE', 'ACCESS_DENIED', 'APPROVAL_REQUIRED', 'UNAVAILABLE',
]);

// Test seam: fixed registry tool-name list. null = consult real lib/tools.
let _registryProbe = null;

/** Real registry truth (existence), independent of any single turn. */
function _registryToolNames() {
  if (_registryProbe) return _registryProbe;
  try {
    const TOOLS = require('./tools');
    const list = TOOLS.list();
    return list.map(t => (t && t.name) || null).filter(Boolean);
  } catch (_) {
    return [];
  }
}

/** Build the canonical capability-state list for a turn. */
function buildCapabilityState({
  tools = [],                 // tool schemas ADVERTISED this turn (may be [])
  commandRegistry = null,     // Set of registered slash commands (interface-only)
  hasExecutionLease = false,
  route = 'CHAT',
  leaseAction = null,
  registryTools = null,       // override installed-truth (tests); default: real registry
} = {}) {
  const advertised = new Set(tools.map(t => (t.function && t.function.name) || t.name));
  const installedSet = new Set(registryTools !== null ? registryTools : _registryToolNames());

  // Canonical capability IDs mapped to implementing tool(s).
  const CATALOG = [
    { id: 'image.generate', backend: 'MEDIA_RUNTIME', implTools: ['local_image_generate'], desc: 'Generate an image from a text prompt' },
    { id: 'filesystem.read', backend: 'TOOL_RUNTIME', implTools: ['read'], desc: 'Read files' },
    { id: 'filesystem.write', backend: 'TOOL_RUNTIME', implTools: ['write'], desc: 'Write files' },
    { id: 'filesystem.search', backend: 'TOOL_RUNTIME', implTools: ['grep', 'find', 'code-search'], desc: 'Search file contents/names' },
    { id: 'shell.execute', backend: 'NATIVE_DRIVER', implTools: ['shell'], desc: 'Run shell commands' },
    { id: 'web.fetch', backend: 'PROVIDER_API', implTools: ['web-fetch', 'curl'], desc: 'Fetch web content' },
    { id: 'git.status', backend: 'NATIVE_DRIVER', implTools: ['git'], desc: 'Git operations' },
    { id: 'browser.open', backend: 'NATIVE_DRIVER', implTools: ['browser'], desc: 'Browser control' },
  ];

  const out = [];
  for (const cap of CATALOG) {
    const installed = cap.implTools.some(t => installedSet.has(t));
    const advertisedThisTurn = cap.implTools.some(t => advertised.has(t));
    const implPresent = cap.implTools.filter(t => installedSet.has(t));

    let state;
    let reasonUnavailable = null;
    if (!installed) {
      state = 'UNAVAILABLE';
      reasonUnavailable = 'NOT_INSTALLED';

    } else if (String(leaseAction || '').toUpperCase() === 'PENDING_APPROVAL') {
      state = 'APPROVAL_REQUIRED';
      reasonUnavailable = 'OPERATOR_APPROVAL_PENDING';
    } else if (!advertisedThisTurn) {
      state = 'ACCESS_DENIED';
      reasonUnavailable = 'NOT_ADVERTISED_THIS_TURN';
    } else {
      state = 'CALLABLE';
    }

    const slashCmd = '/' + cap.id.split('.')[0];
    out.push({
      capabilityId: cap.id,
      backendType: cap.backend,
      description: cap.desc,
      known: true,                      // in catalog = known to PurpClaw
      installed,                        // registry truth — NEVER turn-derived
      advertisedThisTurn,               // exposure truth this turn
      implToolsPresent: implPresent,
      state,                            // one of RESOLVER_STATES
      callableThisTurn: state === 'CALLABLE',
      requiresExecution: true,
      reasonUnavailable,
      // Interface-only: which slash command WOULD invoke this. Absence of a
      // slash command never means absence of the capability.
      suggestedCommand: commandRegistry && commandRegistry.has(slashCmd) ? slashCmd : null,
      commandRegistered: commandRegistry ? commandRegistry.has(slashCmd) : COMMAND_REGISTRY_FALLBACK.has(slashCmd),
    });
  }
  return out;
}

/** Human/model-readable block for the system prompt. */
function renderCapabilityBlock(capState) {
  if (!capState || !capState.length) return '';
  const lines = ['# Capability state this turn'];
  for (const c of capState) {
    const impl = c.installed ? `installed: ${c.implToolsPresent.join('/')}` : 'not installed on this node';
    const status = c.state === 'CALLABLE'
      ? 'CALLABLE'
      : `${c.state} — ${c.reasonUnavailable}`;
    const hint = '';
    lines.push(`- ${c.capabilityId} [${c.backendType}]: ${status} (${impl})${hint}`);
  }
  lines.push('');
  lines.push('Resolver states: CALLABLE / ACCESS_DENIED / APPROVAL_REQUIRED / UNAVAILABLE.');
  lines.push('ACCESS_DENIED means the capability IS installed but the tool is not advertised this turn —');
  lines.push('it does NOT mean it is missing. Say:');
  lines.push('"X is installed in PurpClaw but not callable this turn (see the specific reason above)."');
  lines.push('UNAVAILABLE means genuinely not installed — say:');
  lines.push('"No registered executor is currently exposed for that."');
  lines.push('Never claim a capability is missing when it is listed installed above.');
  lines.push('Never fabricate execution; never claim work you did not perform.');
  lines.push('');
  lines.push('# Registered slash commands (prose suggestions only)');
  lines.push('Slash commands are interfaces onto capabilities — a capability can be CALLABLE');
  lines.push('with no slash command registered. Only MENTION commands from this list:');
  for (const cmd of [...COMMAND_REGISTRY_FALLBACK].sort()) lines.push('- ' + cmd);
  lines.push('If none applies, reference the capability id (e.g. filesystem.write), not a command.');
  return lines.join('\n');
}

/** Command-truth check for suggestions the model makes in prose. */
function isCommandRegistered(cmd, registrySet) {
  if (registrySet instanceof Set) return registrySet.has(cmd);
  return COMMAND_REGISTRY_FALLBACK.has(cmd);
}

/** Test seam: pin registry truth. Pass null to restore real registry reads. */
function _setRegistryProbeForTest(namesOrNull) {
  _registryProbe = namesOrNull;
}

module.exports = {
  COMMAND_REGISTRY_FALLBACK, RESOLVER_STATES,
  buildCapabilityState, renderCapabilityBlock, isCommandRegistered,
  CATALOG_LENGTH: 8,
  _setRegistryProbeForTest,
};
