'use strict';
/**
 * lib/tools/tool-intent-gate.js
 * Enforce tools for action-verb prompts.
 * If a prompt looks like it needs tool execution, but no tools were called,
 * return a forced-retry signal so the agent loop can retry with tool context.
 */

const ACTION_VERBS = new Set([
  'check', 'inspect', 'look', 'audit', 'scan',
  'read', 'list', 'fix', 'build', 'search',
  'find', 'run', 'execute', 'do', 'go',
  'show', 'get',
]);

function explicitlyForbidsTools(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return false;
  return /\b(?:do\s+not|don't|dont|never|without)\s+(?:(?:call|use|invoke|run)\s+)?(?:any\s+)?tools?\b/i.test(prompt)
    || /\bno\s+tools?\b/i.test(prompt)
    || /\btools?\s+(?:are\s+)?(?:forbidden|prohibited|disabled)\b/i.test(prompt);
}

/**
 * Determine if a prompt likely requires tool execution.
 * Returns true if the prompt contains an action verb.
 * @param {string} prompt
 * @returns {boolean}
 */
function shouldRequireTools(prompt) {
  if (!prompt || typeof prompt !== 'string') return false;
  if (explicitlyForbidsTools(prompt)) return false;
  const lower = prompt.toLowerCase();
  // Simple word-level check
  const words = lower.split(/\s+/);
  return words.some(w => {
    // Strip trailing punctuation
    const clean = w.replace(/[^a-z]/g, '');
    return ACTION_VERBS.has(clean);
  });
}

/**
 * Enforce tool use: if the prompt needed tools but none were called,
 * signal the agent loop to retry with a more tool-aware prompt.
 *
 * @param {{toolCalls: Array, reply: string}} result - The agent result
 * @param {string} prompt - The original user prompt
 * @returns {{forced_retry: boolean, reason: string, originalReply: string} | null}
 */
function enforceToolUse(result, prompt) {
  if (!shouldRequireTools(prompt)) return null;

  const toolCalls = result?.toolCalls || [];
  if (toolCalls.length > 0) return null;

  return {
    forced_retry: true,
    reason: 'action required no tool executed',
    originalReply: result?.reply || '',
  };
}

module.exports = { shouldRequireTools, explicitlyForbidsTools, enforceToolUse };
