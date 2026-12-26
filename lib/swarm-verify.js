'use strict';

/**
 * SPEC-009: Swarm Verification
 *
 * When multiple agents produce outputs on the same task (parallel agents),
 * a verification pass compares outputs, scores correctness, and surfaces
 * disagreements without the human doing the comparison.
 *
 * Architecture:
 *   - outputs registry: taskId → [{agent, output, cost, timestamp}]
 *   - verifier: LLM-based comparison with scoring
 *   - result cache: taskId → { winner, score, disagreements, summary }
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW';
const DIR  = path.join(ROOT, '.purpclaw', 'swarm');

// ── Storage ──────────────────────────────────────────────────────────────────

function safeMkdir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function registryPath(taskId) {
  return path.join(DIR, taskId + '.json');
}

// ── Outputs Registry ─────────────────────────────────────────────────────────

/**
 * Register an agent's output for a task.
 * @param {object} opts
 * @param {string} opts.taskId
 * @param {string} opts.agent     - agent identifier
 * @param {string} opts.output    - the output text/result
 * @param {number} [opts.cost]    - optional cost in USD
 * @returns {object} registration record
 */
function registerOutput({ taskId, agent, output, cost = 0 }) {
  safeMkdir();
  const p = registryPath(taskId);
  let registry = { taskId, outputs: [], createdAt: null };
  try {
    if (fs.existsSync(p)) registry = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}

  const entry = {
    id: crypto.randomBytes(4).toString('hex'),
    agent,
    output,
    cost,
    timestamp: new Date().toISOString(),
    version: 1,
  };

  // Update or append
  const existing = registry.outputs.findIndex(o => o.agent === agent);
  if (existing >= 0) {
    registry.outputs[existing] = { ...registry.outputs[existing], ...entry, version: (registry.outputs[existing].version || 1) + 1 };
  } else {
    registry.outputs.push(entry);
  }
  registry.createdAt = registry.createdAt || new Date().toISOString();
  registry.updatedAt = new Date().toISOString();

  fs.writeFileSync(p, JSON.stringify(registry, null, 2));
  return entry;
}

/**
 * Get all registered outputs for a task.
 */
function getOutputs(taskId) {
  try {
    const p = registryPath(taskId);
    if (!fs.existsSync(p)) return [];
    const r = JSON.parse(fs.readFileSync(p, 'utf8'));
    return r.outputs || [];
  } catch {
    return [];
  }
}

// ── Verification ─────────────────────────────────────────────────────────────

/**
 * Run verification for a task: compare all registered outputs,
 * score them, surface disagreements.
 *
 * @param {object} opts
 * @param {string} opts.taskId
 * @param {string} [opts.verifierPrompt] - optional custom verifier instruction
 * @returns {object} verification result
 */
async function verify({ taskId, verifierPrompt, criteria }) {
  const outputs = getOutputs(taskId);
  if (outputs.length < 2) {
    return {
      taskId,
      status: 'insufficient_outputs',
      outputs: outputs.length,
      winner: null,
      score: 0,
      disagreements: [],
      summary: 'Need at least 2 agent outputs to verify',
    };
  }

  const verifierSystem = `You are a code verification agent. Given multiple agent outputs for the same task, compare them for correctness, completeness, and code quality. Score each output 0-10. Identify specific disagreements between outputs. Return JSON: { "scores": { "agent_name": score }, "disagreements": ["specific issue 1", ...], "winner": "agent_name", "summary": "one sentence verdict" }`;

  const userPrompt = `Task: ${taskId}\n\nAgents and their outputs:\n${outputs.map(o => `=== ${o.agent} ===\n${o.output}\n`).join('\n')}\n\n${verifierPrompt || 'Compare the outputs above. Which is correct? Score each agent.'}`;

  // Try LLM verification; fall back to length-based heuristic
  let result;
  try {
    const LLM = (() => { try { return require('./llm-provider'); } catch { return null; } })();
    if (LLM) {
      const msgs = [
        { role: 'system', content: verifierSystem },
        { role: 'user', content: userPrompt },
      ];
      const resp = await LLM.chat(msgs, { model: 'o4-mini', provider: 'openai' });
      const text = resp.content || '';
      // Parse JSON from response
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        result = JSON.parse(match[0]);
      }
    }
  } catch {}

  // Fallback: length + diversity heuristic
  if (!result) {
    result = _heuristicVerify(outputs);
  }

  const verificationResult = {
    taskId,
    status: 'verified',
    winner: result.winner || null,
    score: result.score || 0,
    disagreements: result.disagreements || [],
    summary: result.summary || '',
    scores: result.scores || {},
    verifiedAt: new Date().toISOString(),
    outputsCount: outputs.length,
  };

  // Cache result
  safeMkdir();
  fs.writeFileSync(path.join(DIR, taskId + '.result.json'), JSON.stringify(verificationResult, null, 2));

  return verificationResult;
}

function _heuristicVerify(outputs) {
  // Simple heuristic: prefer shorter (more concise) outputs with fewer errors
  const scores = {};
  let winner = outputs[0].agent;
  let bestScore = -Infinity;

  for (const o of outputs) {
    const errorCount = (o.output.match(/error:/gi) || []).length;
    const hasError = /error:/i.test(o.output);
    const length = o.output.length;
    // Score: penalize errors heavily, prefer moderate length
    const score = (hasError ? -20 : 5) - errorCount * 5 + Math.min(length / 500, 5);
    scores[o.agent] = Math.max(0, score);
    if (score > bestScore) {
      bestScore = score;
      winner = o.agent;
    }
  }

  const winnerOutput = outputs.find(o => o.agent === winner)?.output || '';
  const disagreements = outputs
    .filter(o => o.agent !== winner && Math.abs((scores[o.agent] || 0) - bestScore) > 3)
    .map(o => `${o.agent} differs significantly (score ${scores[o.agent]?.toFixed(1)} vs winner ${bestScore.toFixed(1)})`);

  return {
    winner,
    score: Math.max(0, bestScore / 10),
    scores,
    disagreements,
    summary: `${winner} judged most correct by heuristic analysis`,
  };
}

/**
 * Get cached verification result for a task.
 */
function getResult(taskId) {
  try {
    const p = path.join(DIR, taskId + '.result.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Re-verify: clear cached result and run verification again.
 */
async function reverify(taskId) {
  try {
    fs.unlinkSync(path.join(DIR, taskId + '.result.json'));
  } catch {}
  return verify({ taskId });
}

// ── Module API ───────────────────────────────────────────────────────────────

module.exports = { registerOutput, getOutputs, verify, getResult, reverify, DIR };
