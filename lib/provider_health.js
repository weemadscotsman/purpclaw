/**
 * Provider Health Registry
 * Tracks live status of every model/provider in the PURPCLAW stack.
 * Used by survivor_router to decide where to reroute on failure.
 */

const ProviderState = {
  AVAILABLE:    'available',
  UNAVAILABLE:  'unavailable',
  QUOTA_DEAD:   'quota_dead',
  AUTH_FAILED:  'auth_failed',
  RATE_LIMITED: 'rate_limited',
  TIMEOUT:      'timeout',
  UNKNOWN:      'unknown',
};

const COOLDOWN_MS = Object.freeze({
  rate_limit: 60_000,
  quota: 300_000,
  authentication: 600_000,
  timeout: 15_000,
  unavailable: 30_000,
  server_error: 30_000,
  unknown: 5_000,
});

const providers = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    state: ProviderState.UNKNOWN,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: [],
    healthEndpoint: 'http://localhost:7784/health',
    quotaResetAt: null,
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex',
    state: ProviderState.QUOTA_DEAD,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: [],
    healthEndpoint: null,
    quotaResetAt: new Date('2026-05-31T14:06:00Z'),
  },
  minimax: {
    id: 'minimax',
    label: 'MiniMax',
    state: ProviderState.UNKNOWN,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: ['openrouter'],
    healthEndpoint: null,
    quotaResetAt: null,
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    state: ProviderState.UNKNOWN,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: [],
    healthEndpoint: null,
    quotaResetAt: null,
  },
  hermes: {
    id: 'hermes',
    label: 'Hermes Broker',
    state: ProviderState.UNKNOWN,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: [],
    healthEndpoint: null,
    quotaResetAt: null,
  },
  local: {
    id: 'local',
    label: 'Local Models',
    state: ProviderState.UNKNOWN,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: [],
    healthEndpoint: null,
    quotaResetAt: null,
  },
  claude: {
    id: 'claude',
    label: 'Anthropic Claude',
    state: ProviderState.UNKNOWN,
    lastSuccess: null,
    lastError: null,
    lastAttempt: null,
    retryAfter: null,
    fallbackOf: [],
    healthEndpoint: null,
    quotaResetAt: null,
  },
};

function providerLabel(id) {
  const special = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini',
    minimax: 'MiniMax', deepseek: 'DeepSeek', kimi: 'Kimi', nvidia: 'NVIDIA NIM',
    openrouter: 'OpenRouter', ollama: 'Ollama', lmstudio: 'LM Studio' };
  return special[id] || String(id || 'provider');
}

function ensureProvider(id) {
  const key = String(id || '').toLowerCase();
  if (!key) return null;
  if (!providers[key]) {
    providers[key] = {
      id: key, label: providerLabel(key), state: ProviderState.UNKNOWN,
      lastSuccess: null, lastError: null, lastAttempt: null, retryAfter: null,
      fallbackOf: [], healthEndpoint: null, quotaResetAt: null, failureCount: 0,
    };
  }
  return providers[key];
}

/**
 * Mark a provider as having succeeded.
 * @param {string} id
 * @param {any} [data] — optional metadata about the call
 */
function markProviderUp(id, data = {}) {
  const p = ensureProvider(id);
  if (!p) return;
  p.state = ProviderState.AVAILABLE;
  p.lastSuccess = Date.now();
  p.lastError = null;
  p.retryAfter = null;
  p.failureCount = 0;
  return { ...p, cooldownMs: 0 };
}

/**
 * Mark a provider as having failed.
 * @param {string} id
 * @param {string} reason — error type key
 * @param {string|Error} error
 */
function markProviderDown(id, reason, error) {
  const p = ensureProvider(id);
  if (!p) return;
  p.lastAttempt = Date.now();
  p.lastError = error instanceof Error ? error.message : String(error || reason || 'provider error');
  p.failureCount = (p.failureCount || 0) + 1;

  switch (reason) {
    case 'quota':
    case 'usage_limit':
      p.state = ProviderState.QUOTA_DEAD;
      break;
    case 'auth':
    case '401':
    case '403':
    case 'authentication':
      p.state = ProviderState.AUTH_FAILED;
      break;
    case '429':
    case 'rate_limit':
      p.state = ProviderState.RATE_LIMITED;
      break;
    case 'timeout':
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'unavailable':
      p.state = ProviderState.TIMEOUT;
      break;
    default:
      p.state = ProviderState.UNAVAILABLE;
  }
  const cooldownKey = reason === '429' ? 'rate_limit' : reason;
  let cooldownMs = COOLDOWN_MS[cooldownKey] || COOLDOWN_MS.unknown;
  // Escalation law: a chronically failing provider earns a longer cooldown each
  // consecutive failure. Base × 2^(failures-1), capped at 10 minutes, reset by
  // markProviderUp. Prevents AUTO from re-probing a hanging provider every 15s
  // and burning a failover slot on it every turn.
  const escalates = cooldownKey === 'timeout' || cooldownKey === 'server_error' ||
                    cooldownKey === 'unavailable' || cooldownKey === 'unknown';
  if (escalates && p.failureCount > 1) {
    cooldownMs = Math.min(cooldownMs * Math.pow(2, p.failureCount - 1), 600_000);
  }
  p.retryAfter = Date.now() + cooldownMs;
  return { ...p, cooldownMs };
}

/**
 * Check if a provider can handle a request right now.
 * @param {string} id
 * @returns {boolean}
 */
function isProviderAvailable(id) {
  const p = ensureProvider(id);
  if (!p) return false;
  const now = Date.now();
  if (p.retryAfter && now < p.retryAfter) return false;
  if (p.quotaResetAt && now < new Date(p.quotaResetAt).getTime()) return false;
  if (p.retryAfter && now >= p.retryAfter) {
    p.retryAfter = null;
    p.state = ProviderState.UNKNOWN;
  }
  // UNKNOWN means unprobed, not dead. It must remain eligible for a real
  // attempt; only an active cooldown removes a configured provider.
  return p.state === ProviderState.AVAILABLE || p.state === ProviderState.UNKNOWN;
}

/**
 * Get the best available fallback for a failed provider.
 * @param {string} failedId
 * @returns {string|null} provider id or null
 */
function getFallback(failedId) {
  const primary = providers[failedId];
  if (!primary) return null;

  // Check chain of fallback Providers
  for (const candidateId of primary.fallbackOf) {
    if (isProviderAvailable(candidateId)) return candidateId;
  }

  // Scan all available
  for (const [id, p] of Object.entries(providers)) {
    if (id === failedId) continue;
    if (isProviderAvailable(id)) return id;
  }

  return null;
}

/**
 * Get a formatted status snapshot.
 * @returns {object}
 */
function getRegistryStatus() {
  const now = Date.now();
  return Object.fromEntries(
    Object.entries(providers).map(([id, p]) => [id, {
      ...p,
      onCooldown: Boolean(p.retryAfter && p.retryAfter > now),
      cooldownRemainingMs: p.retryAfter ? Math.max(0, p.retryAfter - now) : 0,
    }])
  );
}

function resetProviderHealth(id) {
  const p = ensureProvider(id);
  if (!p) return null;
  p.state = ProviderState.UNKNOWN;
  p.lastSuccess = null;
  p.lastError = null;
  p.lastAttempt = null;
  p.retryAfter = null;
  p.quotaResetAt = null;
  p.failureCount = 0;
  return { ...p };
}

/**
 * Render the registry as a terminal-friendly table.
 * @returns {string}
 */
function statusTable() {
  const lines = ['\nProvider Health Registry\n'];
  for (const [, p] of Object.entries(providers)) {
    const up = p.state === 'available' ? '✓' : p.state === 'quota_dead' ? '▣' : '✗';
    const age = p.lastSuccess
      ? `${((Date.now() - p.lastSuccess) / 1000 / 60).toFixed(1)}m ago`
      : 'never';
    lines.push(`  ${up} ${p.label.padEnd(20)} ${p.state.padEnd(12)} lastOK:${age}`);
    if (p.quotaResetAt) lines.push(`     quota reset: ${p.quotaResetAt}`);
  }
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  ProviderState,
  COOLDOWN_MS,
  providers,
  ensureProvider,
  markProviderUp,
  markProviderDown,
  isProviderAvailable,
  getFallback,
  getRegistryStatus,
  resetProviderHealth,
  statusTable,
};
