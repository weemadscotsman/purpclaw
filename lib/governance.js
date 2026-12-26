'use strict';

const fs = require('fs');
const path = require('path');

/**
 * POLICY_MODES — the five canonical governance modes.
 *
 * Each mode defines a permission profile that determines what an agent can
 * do without explicit approval. The canonical says we need 5+; these five
 * cover the spectrum from "full trust" to "deny everything."
 *
 *   trusted       — full access, no approvals required (production CI)
 *   workspace     — read anywhere, write only to the workspace dir
 *   sandbox       — read+write only to a temp dir, no network, no destructive
 *   deny          — deny-by-default, every action needs explicit approval
 *   interactive   — every action prompts the user, default for new sessions
 *   supervised    — legacy alias: like interactive but with broader allow-list
 */
const POLICY_MODES = Object.freeze({
  trusted: {
    label: 'trusted',
    description: 'Full access. No approvals required. Use for production CI / verified jobs.',
    requireApprovalFor: [],
    allowWithoutApproval: ['*'],
    maxAutoQueuedJobs: 32,
    isReadOnly: false,
    allowNetwork: true,
    allowDestructive: true,
    allowSecretChange: true,
  },
  workspace: {
    label: 'workspace',
    description: 'Read anywhere; write only to the workspace dir. Network and destructive need approval.',
    requireApprovalFor: [
      'destructive', 'deployment', 'secret-change',
      'self-modification', 'external-network', 'optional-service-launch',
    ],
    allowWithoutApproval: [
      'read-only', 'diagnostic', 'draft', 'test',
      'workspace-write', 'workspace-edit',
    ],
    maxAutoQueuedJobs: 8,
    isReadOnly: false,
    allowNetwork: false,
    allowDestructive: false,
    allowSecretChange: false,
  },
  sandbox: {
    label: 'sandbox',
    description: 'Read+write only to a temp dir. No network, no destructive, no secrets. Maximum safety.',
    requireApprovalFor: [
      'destructive', 'dependency-change', 'deployment', 'secret-change',
      'self-modification', 'external-network', 'optional-service-launch',
      'workspace-write', 'workspace-edit',
    ],
    allowWithoutApproval: ['read-only', 'diagnostic', 'draft', 'test'],
    maxAutoQueuedJobs: 1,
    isReadOnly: false,
    allowNetwork: false,
    allowDestructive: false,
    allowSecretChange: false,
  },
  deny: {
    label: 'deny',
    description: 'Deny by default. Every action needs explicit approval. Audit-everything mode.',
    requireApprovalFor: ['*'],
    allowWithoutApproval: [],
    maxAutoQueuedJobs: 0,
    isReadOnly: true,
    allowNetwork: false,
    allowDestructive: false,
    allowSecretChange: false,
  },
  interactive: {
    label: 'interactive',
    description: 'Every action prompts the user. Default for new chat sessions. Human-in-the-loop.',
    requireApprovalFor: [
      'destructive', 'dependency-change', 'deployment',
      'secret-change', 'self-modification', 'external-network',
      'optional-service-launch',
    ],
    allowWithoutApproval: [
      'read-only', 'diagnostic', 'draft', 'test',
    ],
    maxAutoQueuedJobs: 1,
    isReadOnly: false,
    allowNetwork: false,
    allowDestructive: false,
    allowSecretChange: false,
  },
  supervised: {
    label: 'supervised',
    description: 'Legacy alias. Identical to interactive; kept for backward compatibility with v0.1.0 config files.',
    requireApprovalFor: [
      'destructive', 'dependency-change', 'deployment',
      'secret-change', 'self-modification', 'external-network',
      'optional-service-launch',
    ],
    allowWithoutApproval: ['read-only', 'diagnostic', 'draft', 'test'],
    maxAutoQueuedJobs: 1,
    isReadOnly: false,
    allowNetwork: false,
    allowDestructive: false,
    allowSecretChange: false,
  },
});

const DEFAULT_POLICY = {
  mode: 'supervised',
  requireApprovalFor: POLICY_MODES.supervised.requireApprovalFor,
  allowWithoutApproval: POLICY_MODES.supervised.allowWithoutApproval,
  maxAutoQueuedJobs: POLICY_MODES.supervised.maxAutoQueuedJobs,
};

/**
 * resolvePolicy(policy) — given a policy (which may be a mode name or a
 * full policy object), return the merged effective policy. If the mode is
 * one of the 5 canonical names, the mode's profile is the base; the
 * supplied policy's keys override.
 */
function resolvePolicy(policy) {
  if (typeof policy === 'string') {
    if (!POLICY_MODES[policy]) {
      throw new Error(`unknown policy mode: ${policy}. valid: ${Object.keys(POLICY_MODES).join(', ')}`);
    }
    return { mode: policy, ...POLICY_MODES[policy] };
  }
  if (policy && typeof policy === 'object') {
    const base = policy.mode && POLICY_MODES[policy.mode]
      ? POLICY_MODES[policy.mode]
      : POLICY_MODES[DEFAULT_POLICY.mode];
    return { ...base, ...policy, mode: policy.mode || DEFAULT_POLICY.mode };
  }
  return { ...DEFAULT_POLICY };
}

function listPolicyModes() {
  return Object.keys(POLICY_MODES);
}

function policyPath(rootDir) {
  return path.join(rootDir, 'purpclaw_policy.json');
}

function approvalLogPath(rootDir) {
  return path.join(rootDir, 'agent_work', 'approval_requests.jsonl');
}

function readPolicy(rootDir) {
  try {
    return { ...DEFAULT_POLICY, ...JSON.parse(fs.readFileSync(policyPath(rootDir), 'utf8')) };
  } catch {
    return DEFAULT_POLICY;
  }
}

function writePolicy(rootDir, policy) {
  fs.writeFileSync(policyPath(rootDir), JSON.stringify({ ...DEFAULT_POLICY, ...policy }, null, 2), 'utf8');
}

function appendApproval(rootDir, entry) {
  const file = approvalLogPath(rootDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
}

function listApprovals(rootDir) {
  try {
    return fs.readFileSync(approvalLogPath(rootDir), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

function classifyRisk(command, contract = {}) {
  const text = String(command || '').toLowerCase();
  const risks = new Set();
  const readOnlyIntent = /\b(status|doctor|inspect|list|show|read|audit|review|explain|introspect)\b/.test(text);

  // WORK-MODE GATE (P0): classify by TOOL NAME too. Destructive verbs hide
  // inside snake_case ids ("process.kill_by_NAME") where \b never fires
  // (underscore is a word char) → such calls sailed through as "draft".
  // The leading tool id is authoritative for risk regardless of arg text.
  const toolId = (text.split(/[\s{]/)[0] || '');
  if (/(^|[^a-z])(delete|remove|wipe|kill|drop|truncate|reset|purge|clean|\brm\b|\brmdir\b)(_|\.|$|[^a-z])/.test(text)
      || /(^|\.)([a-z0-9_]*_)?(kill|terminate|forcequit)[a-z0-9_]*$/.test(toolId)
      || /\brm\s+-[rf]|del \/[fsq]/.test(text)) {
    risks.add('destructive');
  }
  if (/\b(npm install|pip install|pnpm add|yarn add|upgrade|update package|dependency)\b/.test(text)) risks.add('dependency-change');
  if (/\b(deploy|publish|release|netlify|vercel|pm2 start --all|start --all)\b/.test(text)) risks.add('deployment');
  if (/\b(secret|token|api key|\.env|credential|password)\b/.test(text)) risks.add('secret-change');
  if (!readOnlyIntent && /\b(self|purpclaw|orchestrator|tower|memory matrix|backend|service_registry|ecosystem)\b/.test(text)) risks.add('self-modification');
  if (/\b(fetch|download|external|internet|webhook|remote|api call)\b/.test(text)) risks.add('external-network');
  if (/\b(voice|vision|yolo|cognitive|all services|optional stack)\b/.test(text)) risks.add('optional-service-launch');

  if (contract.type === 'research') risks.add('external-network');
  if (contract.type === 'operations' && !readOnlyIntent) risks.add('self-modification');
  if (risks.size === 0 && readOnlyIntent) risks.add('read-only');
  if (risks.size === 0 && /\b(test|verify|build|lint)\b/.test(text)) risks.add('test');
  if (risks.size === 0) risks.add('draft');

  return Array.from(risks);
}

function checkWorkflow(rootDir, command, contract = {}, options = {}) {
  const policy = readPolicy(rootDir);
  const risks = classifyRisk(command, contract);
  const requiresApproval = risks.some(risk => policy.requireApprovalFor.includes(risk));
  const approved = options.approvalId && isApproved(rootDir, options.approvalId);

  return {
    mode: policy.mode,
    risks,
    requiresApproval,
    approved: Boolean(approved),
    allowed: !requiresApproval || Boolean(approved),
    approvalId: options.approvalId || null,
  };
}

function requestApproval(rootDir, workflowId, command, contract, governance) {
  const entry = {
    id: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    workflowId,
    command,
    jobType: contract?.type || 'unknown',
    risks: governance?.risks || [],
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  appendApproval(rootDir, entry);
  return entry;
}

function setApprovalStatus(rootDir, id, status) {
  const entry = {
    id,
    status,
    decidedAt: new Date().toISOString(),
  };
  appendApproval(rootDir, entry);
  return entry;
}

function isApproved(rootDir, id) {
  const entries = listApprovals(rootDir).filter(entry => entry.id === id);
  if (!entries.length) return false;
  return entries[entries.length - 1].status === 'approved';
}

function pendingApprovals(rootDir) {
  const latest = new Map();
  for (const entry of listApprovals(rootDir)) {
    latest.set(entry.id, { ...latest.get(entry.id), ...entry });
  }
  return Array.from(latest.values()).filter(entry => entry.status === 'pending');
}

module.exports = {
  POLICY_MODES,
  DEFAULT_POLICY,
  resolvePolicy,
  listPolicyModes,
  readPolicy,
  writePolicy,
  classifyRisk,
  checkWorkflow,
  requestApproval,
  setApprovalStatus,
  pendingApprovals,
  listApprovals,
};
