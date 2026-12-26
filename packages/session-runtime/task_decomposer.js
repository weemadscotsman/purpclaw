/**
 * task_decomposer.js
 * ===================
 * Lightweight task decomposition for PURPCLAW swarm missions.
 *
 * Interface required by swarm_coordinator.js:
 *   module.decomposeTask(task: string, intent: string|null, agentScore) → object|null
 *   module.DOMAIN_DEFS → { [domain]: { preferred: string[] } }
 *
 * Returns null for trivial single-agent tasks (coordinator's fallback wraps them).
 * Returns a decomposition object for tasks that warrant multi-agent execution.
 */

'use strict';

// ── Domain registry ────────────────────────────────────────────────────────────
// Referenced by rankedRetryCandidates() in swarm_coordinator.js via:
//   taskDecomposer?.DOMAIN_DEFS?.[domain]?.preferred
const DOMAIN_DEFS = {
  backend:   { preferred: ['robot'] },
  frontend:  { preferred: ['robot'] },
  research:  { preferred: ['researcher', 'analyst'] },
  devops:    { preferred: ['robot'] },
  writing:   { preferred: ['robot'] },
  database:  { preferred: ['robot'] },
  security:  { preferred: ['robot'] },
  default:   { preferred: ['robot'] },
};

// ── Domain detection ───────────────────────────────────────────────────────────
const DOMAIN_KEYWORDS = {
  frontend:  ['frontend', 'ui', 'css', 'html', 'react', 'component', 'button', 'modal', 'render', 'style'],
  backend:   ['backend', 'api', 'server', 'route', 'handler', 'model', 'database', 'sql'],
  devops:    ['deploy', 'docker', 'kubernetes', 'k8s', 'ci', 'cd', 'pipeline', 'build', 'release'],
  writing:   ['write', 'article', 'blog', 'content', 'documentation', 'docs', 'readme'],
  research:  ['research', 'analyze', 'investigate', 'find', 'search', 'compare', 'review'],
  security:  ['security', 'auth', 'password', 'token', 'encrypt', 'sanitize', 'validate'],
  database:  ['database', 'sql', 'query', 'migration', 'schema', 'index', 'postgres', 'mysql'],
};

/**
 * Detect the primary domain of a task from its natural language.
 * @param {string} text
 * @returns {string} domain name
 */
function detectDomain(text) {
  if (!text || typeof text !== 'string') return 'default';
  const lower = text.toLowerCase();
  let best = 'default';
  let bestScore = 0;
  for (const [domain, keywords] of Object.entries(DOMAIN_KEYWORDS)) {
    const score = keywords.filter(k => lower.includes(k)).length;
    if (score > bestScore) {
      bestScore = score;
      best = domain;
    }
  }
  return best;
}

/**
 * Select the best agent for a domain, using agentScore when available.
 * @param {string} domain
 * @param {object|null} agentScore
 * @returns {string} agent name
 */
function selectAgent(domain, agentScore) {
  if (agentScore && typeof agentScore.getBestAgent === 'function') {
    const agent = agentScore.getBestAgent(domain);
    if (agent) return agent;
  }
  const def = DOMAIN_DEFS[domain] || DOMAIN_DEFS.default;
  return def.preferred[0] || 'robot';
}

// ── Multi-step detection ───────────────────────────────────────────────────────
// Coordination conjunctions that indicate a task should be decomposed.
const COMPLEXITY_PATTERNS = [
  /\b(and|also|plus)\b.+(and|also|plus)\b/i,          // two+ parallel actions
  /\bthen\b.+\b(and|also|or)\b/i,                       // sequential + alternative
  /\band then\b/i,                                       // explicit sequencing
  /\b(parallel|concurrently|at the same time)\b/i,      // explicit concurrency
  /\b(step \d|phase \d|stages?)\b/i,                    // numbered stages
  /\{[^}]+\}.*\{[^}]+\}/,                               // two {} blocks (struct/object)
  /\[|\].*\[|\]/,                                       // two [] blocks (array/options)
  /;\s*\w+\s*;/,                                        // multiple semicolon-separated statements
  /\n.+\n.+\n/,                                          // three+ newlines = paragraph-level
];

const COMPLEXITY_THRESHOLD = 1; // lowered from 2 — most real multi-phase tasks only trigger 1 pattern

/**
 * Count how many complexity signals a task has.
 * @param {string} text
 * @returns {number}
 */
function complexityScore(text) {
  const patterns = COMPLEXITY_PATTERNS.filter(p => p.test(text)).length;
  // Explicit sequential keywords also indicate multi-step — override threshold
  const hasSequencer = /^(build|create|write|make|fix|update|refactor|deploy|test|run|research|analyze|design)\b.*\b(and|then|after|before|also|plus)\b/im.test(text)
    || /\b(and|then|after|also|plus)\b.*\b(build|create|write|make|fix|update|deploy|test|run)\b/im.test(text);
  return patterns + (hasSequencer ? 1 : 0);
}

// ── Single-step decomposition ──────────────────────────────────────────────────
/**
 * Wrap a simple task as a single subtask.
 * The coordinator's fallback produces an identical structure — this is a no-op
 * for trivial tasks but allows domain-specific agent routing.
 *
 * @param {string} task
 * @param {string|null} intent
 * @param {object|null} agentScore
 * @returns {{ originalTask, requiresTeam, summary, subtasks, executionGraph }}
 */
function singleStep(task, intent, agentScore) {
  const domain = intent || detectDomain(task);
  const agent = selectAgent(domain, agentScore);
  const id = `subtask-1-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    originalTask: task,
    requiresTeam: false,
    summary: `Single-agent [${domain}]: ${task.slice(0, 80)}`,
    subtasks: [{
      id,
      text: task,
      domain,
      agent,
      executionOrder: 1,
      dependsOn: [],
      ownedPatterns: [],
      contextPacket: null,
      contextDepth: 'standard',
    }],
    executionGraph: [],
  };
}

// ── Multi-step decomposition ────────────────────────────────────────────────────
/**
 * Split a complex task into ordered subtasks.
 * Simple heuristic: split on "then", "and then", ";", and "\n\n".
 *
 * @param {string} task
 * @param {string|null} intent
 * @param {object|null} agentScore
 * @returns {{ originalTask, requiresTeam, summary, subtasks, executionGraph }}
 */
function multiStep(task, intent, agentScore) {
  const domain = intent || detectDomain(task);

  // Primary split on sentence boundaries and conjunction patterns
  const parts = task
    .split(/(?:\s+then\s+|\s*;\s*|\n{2,}|\s+and\s+(?=\w{4,}))/i)
    .map(s => s.trim())
    .filter(s => s.length > 3); // discard fragments only

  if (parts.length <= 1) {
    // Split didn't work — fall back to single step
    return singleStep(task, intent, agentScore);
  }

  const subtasks = parts.map((text, i) => {
    const subDomain = detectDomain(text);
    const agent = selectAgent(subDomain, agentScore);
    return {
      id: `subtask-${i + 1}-${Date.now()}`,
      text,
      domain: subDomain,
      agent,
      executionOrder: i + 1,
      dependsOn: i > 0 ? [`subtask-${i}`] : [],
      ownedPatterns: [],
      contextPacket: null,
      contextDepth: 'standard',
    };
  });

  return {
    originalTask: task,
    requiresTeam: true,
    summary: `Multi-step [${domain}]: ${task.slice(0, 80)} (${subtasks.length} steps)`,
    subtasks,
    executionGraph: buildExecutionGraph(subtasks),
  };
}

/**
 * Build a simple dependency graph from ordered subtasks.
 * Each subtask depends on all previous subtasks.
 * @param {Array} subtasks
 * @returns {Array<{from, to, kind}>}
 */
function buildExecutionGraph(subtasks) {
  const graph = [];
  for (let i = 1; i < subtasks.length; i++) {
    graph.push({ from: subtasks[i - 1].id, to: subtasks[i].id, kind: 'sequence' });
  }
  return graph;
}

// ── Public API ─────────────────────────────────────────────────────────────────
/**
 * Decompose a natural-language task into structured subtasks.
 *
 * @param {string} task - The full task description
 * @param {string|null} intent - Override domain (e.g. 'backend', 'research')
 * @param {object|null} agentScore - Optional agent scoring registry for routing
 * @returns {object|null} decomposition, or null if task is empty
 *
 * Return shape (matches what swarm_coordinator.js expects):
 * {
 *   originalTask: string,
 *   requiresTeam: boolean,
 *   summary: string,
 *   subtasks: Array<{
 *     id: string,
 *     text: string,
 *     domain: string,
 *     agent: string,
 *     executionOrder: number,
 *     dependsOn: string[],
 *     ownedPatterns: string[],
 *     contextPacket: null,
 *     contextDepth: string,
 *   }>,
 *   executionGraph: Array<{from, to, kind}>
 * }
 */
function decomposeTask(task, intent, agentScore) {
  if (!task || typeof task !== 'string' || task.trim().length === 0) {
    return null;
  }

  const text = task.trim();

  // Trivial task — let the coordinator's fallback handle it (single robot agent)
  if (text.length < 30) {
    return null;
  }

  // Low complexity — single-agent (COMPLEXITY_THRESHOLD=1 inline)
  const score = complexityScore(text);
  if (score < 1) {
    return null;
  }

  // Complex enough — decompose
  return multiStep(text, intent, agentScore);
}

// ── Module exports ─────────────────────────────────────────────────────────────
module.exports = {
  decomposeTask,
  DOMAIN_DEFS,
  // Expose internals for testing
  _detectDomain: detectDomain,
  _selectAgent: selectAgent,
  _complexityScore: complexityScore,
  _singleStep: singleStep,
  _multiStep: multiStep,
};
