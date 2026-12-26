'use strict';
/**
 * lib/core/deployment-config.js — PURPCLAW Brain Stack Deployment Config
 * =====================================================================
 *
 * MiniMax M3 native = boss / primary chat / delegation controller
 * NVIDIA NIM        = worker model gateway (DeepSeek, Kimi, Flash, etc.)
 * DeepSeek/Kimi/Flash via NIM = sharp tools, not the brain
 *
 * This config is the source of truth for:
 *   - Which provider is the primary controller (always MiniMax native)
 *   - Which NIM API key(s) to use for worker lanes
 *   - How to route task types to worker lanes
 *   - Fallback behaviour when lanes are unavailable
 *
 * Config file: ~/.purpclaw/brain-stack.json
 */

const path = require('path');
const os   = require('os');
const fs   = require('fs');

const CONFIG_FILE = path.join(os.homedir(), '.purpclaw', 'brain-stack.json');

// ── Schema ────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  // Who you talk to
  controller: {
    provider:   'minimax-native',     // MiniMax native API — the commander brain
    model:      'MiniMax-M3',         // MiniMax M3 — your primary command model
    role:       'primary-chat',       // What this provider handles
  },

  // NVIDIA NIM gateway for worker models
  workerGateway: {
    provider:   'nvidia-nim',         // NVIDIA NIM — the worker gateway
    apiKeyEnv:  'NVIDIA_NIM_API_KEY', // Env var name for the NIM key
    enabled:    true,
  },

  // Worker lane → NIM model mappings
  // Each lane is a specialist tool, not a chatbot
  lanes: {
    backend: {
      provider:     'nvidia-nim',
      model:        'deepseek-ai/deepseek-v4-pro',
      label:        'DeepSeek V4 Pro',
      role:         'backend_worker',
      description:   'Backend, API, architecture, code review',
      keywords:     'api,server,backend,database,sql,rust,golang,microservice,endpoint',
      enabled:      true,
    },
    frontend: {
      provider:     'nvidia-nim',
      model:        'deepseek-ai/deepseek-v4-pro',
      label:        'DeepSeek V4 Pro',
      role:         'frontend_worker',
      description:   'Frontend, UI, components, React, CSS, Three.js',
      keywords:     'ui,frontend,component,react,vue,css,threejs,canvas,animation',
      enabled:      true,
    },
    fast: {
      provider:     'nvidia-nim',
      model:        'deepseek-ai/deepseek-v4-flash',
      label:        'DeepSeek Flash',
      role:         'fast_worker',
      description:   'Quick patches, formatting, small edits, cheap fast jobs',
      keywords:     'fix,patch,format,lint,tiny,quick,small,simple',
      enabled:      true,
    },
    swarm: {
      provider:     'nvidia-nim',
      model:        'moonshotai/kimi-k2.6',
      label:        'Kimi K2.6',
      role:         'swarm_worker',
      description:   'Multi-agent coordination, parallel delegation, swarm orchestration',
      keywords:      'swarm,multi-agent,parallel,orchestrate,coordinate,fan-out,delegation',
      enabled:      true,
    },
    review: {
      provider:     'nvidia-nim',
      model:        'deepseek-ai/deepseek-v4-pro',
      label:        'DeepSeek V4 Pro',
      role:         'review_worker',
      description:   'Security audit, logic review, architecture critique, QA',
      keywords:      'review,audit,security,critique,analyze,assess,vulnerability',
      enabled:      true,
    },
  },

  // Fallback behaviour
  fallback: {
    // If a worker lane fails, route back to the controller
    workerUnavailable: 'controller',
    // If controller is down, fail — do not let swarm pretend to be the boss
    controllerUnavailable: 'fail',
    // Worker lane fallback chain (per lane)
    chains: {
      backend:   ['deepseek-ai/deepseek-v4-flash', 'minimaxai/minimax-m3'],
      frontend:  ['deepseek-ai/deepseek-v4-flash', 'minimaxai/minimax-m3'],
      fast:      ['minimaxai/minimax-m3'],
      swarm:     ['minimaxai/minimax-m3', 'deepseek-ai/deepseek-v4-flash'],
      review:    ['minimaxai/minimax-m3', 'moonshotai/kimi-k2.6'],
    },
  },
};

// ── Load / save ──────────────────────────────────────────────────────

function load() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      // Deep-merge with defaults so new fields are always present
      return deepMerge(DEFAULT_CONFIG, parsed);
    }
  } catch (_) {}
  return { ...DEFAULT_CONFIG };
}

function save(cfg) {
  try {
    const dir = path.dirname(CONFIG_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (_) {}
}

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source || {})) {
    if (
      source[key] !== null &&
      typeof source[key] === 'object' &&
      !Array.isArray(source[key]) &&
      typeof target[key] === 'object' &&
      target[key] !== null &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

// ── Query helpers ─────────────────────────────────────────────────────

/**
 * Get the configured controller (primary brain).
 * @returns {{ provider: string, model: string, role: string }}
 */
function getController() {
  return load().controller;
}

/**
 * Get worker gateway config.
 * @returns {{ provider: string, apiKeyEnv: string, enabled: boolean }}
 */
function getWorkerGateway() {
  return load().workerGateway;
}

/**
 * Get all enabled worker lanes.
 * @returns {{ [lane]: { provider, model, label, role, description, keywords, enabled }}}
 */
function getLanes() {
  const cfg = load();
  const result = {};
  for (const [name, lane] of Object.entries(cfg.lanes)) {
    if (lane.enabled) result[name] = lane;
  }
  return result;
}

/**
 * Classify a message and return the best matching worker lane.
 * Falls back to controller if no lane matches.
 *
 * @param {string} message
 * @returns {{ provider: string, model: string, lane: string, label: string, role: string, isController: boolean }}
 */
function routeToLane(message) {
  const text = String(message || '').toLowerCase();
  const cfg = load();
  const lanes = cfg.lanes;

  const scores = {};
  for (const [name, lane] of Object.entries(lanes)) {
    if (!lane.enabled) continue;
    let score = 0;
    const keywords = (lane.keywords || '').split(',');
    for (const kw of keywords) {
      const k = kw.trim();
      if (k && text.includes(k)) score++;
    }
    scores[name] = score;
  }

  // Find best matching lane
  let bestLane = null, bestScore = 0;
  for (const [name, score] of Object.entries(scores)) {
    if (score > bestScore) { bestLane = name; bestScore = score; }
  }

  if (bestLane && bestScore > 0) {
    const lane = lanes[bestLane];
    return {
      provider:   lane.provider,
      model:      lane.model,
      lane:       bestLane,
      label:      lane.label,
      role:       lane.role,
      description: lane.description,
      isController: false,
    };
  }

  // No lane matched — use the controller
  const ctrl = cfg.controller;
  return {
    provider:   ctrl.provider,
    model:      ctrl.model,
    lane:       'default',
    label:      ctrl.model,
    role:       ctrl.role,
    description: 'primary chat, planning, delegation, final synthesis',
    isController: true,
  };
}

/**
 * Get the full routing decision for a message — controller AND any matching lanes.
 * Useful for showing the user what the brain stack decided.
 *
 * @param {string} message
 * @returns {{ controller: {...}, suggestedLane: {...}, reason: string }}
 */
function explainRouting(message) {
  const text = String(message || '');
  const cfg = load();
  const ctrl = cfg.controller;

  const scores = {};
  for (const [name, lane] of Object.entries(cfg.lanes)) {
    if (!lane.enabled) continue;
    let score = 0;
    const keywords = (lane.keywords || '').split(',');
    for (const kw of keywords) {
      if (kw.trim() && text.toLowerCase().includes(kw.trim())) score++;
    }
    if (score > 0) scores[name] = { lane, score };
  }

  // Sort by score descending
  const sorted = Object.entries(scores)
    .sort(([, a], [, b]) => b.score - a.score)
    .map(([name, v]) => ({ name, ...v }));

  let reason = 'default — no specialist lane matched';
  if (sorted.length > 0) {
    reason = `matched '${sorted[0].name}' (score ${sorted[0].score}): ${sorted[0].lane.description}`;
  }

  return {
    controller: {
      provider: ctrl.provider,
      model:    ctrl.model,
      role:     ctrl.role,
      label:    'PURPCLAW Primary Brain',
    },
    suggestedLane: sorted.length > 0 ? {
      name:        sorted[0].name,
      provider:    sorted[0].lane.provider,
      model:       sorted[0].lane.model,
      label:       sorted[0].lane.label,
      role:        sorted[0].lane.role,
      description: sorted[0].lane.description,
      score:       sorted[0].score,
    } : null,
    allMatches: sorted,
    reason,
  };
}

/**
 * Print the brain stack summary.
 * @param {boolean} verbose
 */
function printBrainStack(verbose = false) {
  const cfg = load();
  const ctrl = cfg.controller;
  const wg = cfg.workerGateway;

  console.log('\n\x1b[1mPURPCLAW Brain Stack\x1b[0m\n');
  console.log(`\x1b[1mCONTROL PLANE\x1b[0m  \x1b[32m✓ primary brain\x1b[0m`);
  console.log(`  provider:  \x1b[36m${ctrl.provider}\x1b[0m`);
  console.log(`  model:     \x1b[33m${ctrl.model}\x1b[0m`);
  console.log(`  handles:   chat, planning, delegation, tool calling, final synthesis`);
  console.log('');

  console.log(`\x1b[1mWORKER GATEWAY\x1b[0m  \x1b[${wg.enabled ? '32' : '31'}m${wg.enabled ? '✓ enabled' : '✗ disabled'}\x1b[0m`);
  console.log(`  provider:  \x1b[36m${wg.provider}\x1b[0m  (${wg.apiKeyEnv})`);
  console.log('');

  console.log(`\x1b[1mWORKER LANES\x1b[0m`);
  for (const [name, lane] of Object.entries(cfg.lanes)) {
    const status = lane.enabled ? '\x1b[32m✓' : '\x1b[31m✗';
    const marker = verbose ? `  ${status} ${name.padEnd(10)}` : '';
    if (verbose) {
      console.log(`  ${status} \x1b[36m${name.padEnd(10)}\x1b[0m \x1b[33m${lane.label}\x1b[0m  \x1b[90m${lane.description}\x1b[0m`);
    } else {
      console.log(`  ${status} \x1b[36m${name.padEnd(10)}\x1b[0m \x1b[33m${lane.label}\x1b[0m  \x1b[90m${lane.description}\x1b[0m`);
    }
  }
  console.log('');

  if (verbose) {
    console.log(`\x1b[1mFALLBACK\x1b[0m`);
    console.log(`  worker unavailable  → \x1b[36m${cfg.fallback.workerUnavailable}\x1b[0m`);
    console.log(`  controller down     → \x1b[31mfail hard\x1b[0m (swarm cannot substitute for the boss)\n`);
  }
}

module.exports = {
  load,
  save,
  getController,
  getWorkerGateway,
  getLanes,
  routeToLane,
  explainRouting,
  printBrainStack,
  DEFAULT_CONFIG,
};
