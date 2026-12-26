'use strict';

/**
 * lib/forge/loop.js
 * ══════════════════════════════════════════════════════
 * PurpClaw Forge Loop — autonomous tool-calling loop.
 *
 * Cursor Composer 2.5 theft:
 *   observe → plan → act → verify → correct
 *
 * Each iteration:
 *   1. OBSERVE   — read workspace state (git, errors, test output, linter)
 *   2. PLAN      — pick the next tool call based on state
 *   3. ACT       — execute via ContextCapsule (isolated context thread)
 *   4. VERIFY    — run linter/typecheck/tests on affected files
 *   5. DECIDE    — continue / self-correct / complete / fail
 *
 * Checkpoint every N iterations. Human interrupt via flag file.
 *
 * Interface:
 *   loop = new ForgeLoop({ soul, goal, maxIterations, checkpointInterval, llmClient })
 *   result = await loop.run()
 *   loop.interrupt()         — human-in-the-loop pause
 *   loop.resume()            — continue from checkpoint
 *   loop.status()            — current state snapshot
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ContextCapsule } = require('./context-capsule');
const DiffSafety = require('./diff-safety');
const lifecycleBus = require('../hooks/lifecycle-bus');

const ROOT = path.resolve(__dirname, '../..');
const CHECKPOINT_DIR = path.join(ROOT, '.purpclaw', 'forge', 'checkpoints');
const INTERRUPT_FILE = path.join(ROOT, '.purpclaw', 'forge', 'interrupt');

const STATE = {
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  STALLED: 'STALLED',
  WAITING: 'WAITING',
  COMPLETE: 'COMPLETE',
  FAILED: 'FAILED',
};

// ── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file from the workspace',
    args: ['filePath'],
    detect: (files) => files.filter(f => !f.startsWith('node_modules/') && !f.startsWith('.git/')),
  },
  {
    name: 'write_file',
    description: 'Write content to a file (creates or overwrites)',
    args: ['filePath', 'content'],
    detect: (files) => files,
  },
  {
    name: 'edit_file',
    description: 'Make a targeted edit to an existing file',
    args: ['filePath', 'patch'],
    detect: (files) => files.filter(f => !f.endsWith('.json')),
  },
  {
    name: 'run_command',
    description: 'Run a shell command in the workspace',
    args: ['command'],
    detect: () => ['package.json'], // always available
  },
  {
    name: 'glob',
    description: 'List files matching a glob pattern',
    args: ['pattern'],
    detect: () => ['package.json'],
  },
  {
    name: 'grep',
    description: 'Search file contents',
    args: ['pattern', 'files'],
    detect: (files) => files,
  },
];

// ── Verifier ───────────────────────────────────────────────────────────────

class Verifier {
  constructor(affectedFiles) {
    this.files = affectedFiles;
  }

  async verify(result) {
    const checks = [];
    const jsFiles = this.files.filter(f => /\.(js|jsx|ts|tsx|mjs)$/.test(f) && !f.includes('node_modules/'));
    const pyFiles = this.files.filter(f => /\.py$/.test(f) && !f.includes('venv/') && !f.includes('env/'));
    const testFiles = this.files.filter(f => /test|spec|\.test\.|_test\./.test(f) || f.endsWith('.test.js') || f.endsWith('.spec.js'));

    if (jsFiles.length > 0) {
      checks.push(this._check('eslint', ['npx', 'eslint', '--no-eslintrc', '--env', 'es2022', ...jsFiles]));
      checks.push(this._check('tsc',    ['npx', 'tsc', '--noEmit', ...jsFiles.filter(f => /\.tsx?$/.test(f))]));
    }

    if (testFiles.length > 0 || jsFiles.length > 0) {
      checks.push(this._check('jest', ['npx', 'jest', '--passWithNoTests', '--findRelatedTests', ...jsFiles]));
    }

    if (pyFiles.length > 0) {
      checks.push(this._check('pytest', ['python', '-m', 'pytest', '--tb=short', ...pyFiles]));
      checks.push(this._check('mypy',   ['python', '-m', 'mypy', '--ignore-missing-imports', ...pyFiles]));
    }

    const results = await Promise.allSettled(checks);
    const passed = results
      .filter(r => r.status === 'fulfilled' && r.value.exitCode === 0)
      .map(r => r.value.tool);
    const failed = results
      .filter(r => r.status === 'fulfilled' && r.value.exitCode !== 0)
      .map(r => ({ tool: r.value.tool, output: r.value.stdout + r.value.stderr }));
    const crashed = results
      .filter(r => r.status === 'rejected')
      .map(r => ({ tool: 'unknown', error: r.reason?.message }));

    return {
      allPass: failed.length === 0 && crashed.length === 0,
      checks: { passed, failed, crashed },
      errors: [...failed, ...crashed],
    };
  }

  async _check(tool, cmd) {
    try {
      const { execSync } = require('child_process');
      const out = execSync(cmd.join(' '), {
        cwd: process.cwd(),
        timeout: 60000,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return { tool, exitCode: 0, stdout: out, stderr: '' };
    } catch (e) {
      return {
        tool,
        exitCode: e.status || 1,
        stdout: e.stdout || '',
        stderr: e.stderr || e.message,
      };
    }
  }
}

// ── ForgeLoop ───────────────────────────────────────────────────────────────

class ForgeLoop extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.soul           Soul ID performing the work
   * @param {string} opts.goal           Task description
   * @param {number} [opts.maxIterations] optional operator-supplied iteration limit
   * @param {number} [opts.checkpointInterval=5]
   * @param {object} opts.llmClient     { chat(prompt) → string, summarize(text) → string }
   * @param {object} [opts.parentContext]  Parent context store (optional)
   * @param {string} [opts.projectRoot]  Defaults to cwd
   * @param {object} [opts.sessionLog]   Optional SessionLog instance — every emit
   *   becomes an append({type: 'forge.<EVENT>', data}). The log is NOT
   *   created/closed by the loop; callers manage its lifetime so a forge
   *   run can share a log with a sub-fork or a different system.
   *   Pass `null` (default) to disable persistence — emit still fires
   *   in-memory via EventEmitter.
   * @param {string} [opts.sessionId]   Optional id to log as `sessionId` in
   *   the emit payload. Defaults to `forge-<soul>-<ts>`.
   */
  constructor(opts) {
    super();
    this.soul = opts.soul || 'forge';
    this.goal = opts.goal;
    this.maxIterations = opts.maxIterations ?? Infinity;
    this.checkpointInterval = opts.checkpointInterval || 5;
    this.llm = opts.llmClient;
    this.parentContext = opts.parentContext || null;
    this.projectRoot = opts.projectRoot || process.cwd();
    this.sessionLog = opts.sessionLog || null;
    this.sessionId = opts.sessionId || `forge-${this.soul}-${Date.now()}`;

    this.iteration = 0;
    this.state = STATE.ACTIVE;
    this.toolHistory = [];
    this.capsule = null;
    this.lastError = null;
    this.checkpointId = opts.resumeFrom || null;
    this._eventCount = 0; // count of session-log writes (for tests)
  }

  // ── public API ──────────────────────────────────────────────────────────

  async run() {
    this._emit('START', { goal: this.goal, soul: this.soul });

    while (this.iteration < this.maxIterations) {
      this.iteration++;

      try {
        // 1. OBSERVE
        const observation = await this._observe();
        this._emit('ITERATION', {
          iteration: this.iteration,
          phase: 'observe',
          observation: {
            filesChanged: observation.files.length,
            errors: observation.errors.length,
            lastTool: this.toolHistory.at(-1)?.tool,
          },
        });

        // Human interrupt check
        if (this._isInterrupted()) {
          this.state = STATE.PAUSED;
          await this._checkpoint();
          this._emit('INTERRUPT', { atIteration: this.iteration });
          return { status: STATE.PAUSED, atIteration: this.iteration };
        }

        // 2. PLAN — repeat actions remain available when the goal needs them.
        const plan = await this._plan(observation);
        this._emit('ITERATION', { iteration: this.iteration, phase: 'plan', plan: plan.tool ? plan.tool.name : 'no-op' });

        if (!plan.tool || plan.tool.name === 'noop') {
          if (await this._checkGoalMet()) {
            this.state = STATE.COMPLETE;
            const editsApplied = this.toolHistory.filter(h => h.result?.ok && h.tool?.name !== 'read_file').length;
            this._emit('COMPLETE', { iterations: this.iteration, editsApplied });
            return { status: STATE.COMPLETE, iterations: this.iteration, editsApplied };
          }
          const reason = plan.reason || 'planner returned no action and goal is not verified';
          this.lastError = `${reason}; goal verification is still false. Replan a concrete action or wait for the missing planner dependency.`;
          await this._checkpoint();
          this._emit('NO_PROGRESS', { iteration: this.iteration, reason: this.lastError });
          if (!this.llm) {
            await this._waitForPlanner();
            continue;
          }
          // A no-op can be a bad plan, a malformed response, or a goal that
          // needs more work. Preserve replanning with feedback and give other
          // event-loop work, including cancellation, a chance to run.
          await new Promise(resolve => setImmediate(resolve));
          continue;
        }

        // 3. ACT
        const result = await this._act(plan);
        this.toolHistory.push({ ...plan, result, iteration: this.iteration });

        // Merge the per-act ContextCapsule into the parent context
        // (non-blocking — failures here must not stall the loop)
        try { await this._mergeActCapsule(); } catch { /* observed via emit */ }

        // 4. VERIFY
        const affectedFiles = this._extractFiles(result);
        const verifier = new Verifier(affectedFiles);
        const verification = affectedFiles.length > 0
          ? await verifier.verify(result)
          : { allPass: true, checks: {}, errors: [] };

        this._emit('ITERATION', {
          iteration: this.iteration,
          phase: 'verify',
          allPass: verification.allPass,
          passed: verification.checks.passed,
          failed: verification.checks.failed?.length || 0,
        });

        // 5. DECIDE
        if (verification.allPass && await this._checkGoalMet()) {
          this.state = STATE.COMPLETE;
          this._emit('COMPLETE', { iterations: this.iteration, result });
          return { status: STATE.COMPLETE, iterations: this.iteration, result };
        }

        if (verification.errors.length > 0) {
          // Self-correct: feed errors back as next observation context
          this.lastError = verification.errors;
          this._emit('SELF_CORRECT', { errors: verification.errors });
        }

        // Checkpoint
        if (this.iteration % this.checkpointInterval === 0) {
          await this._checkpoint();
        }

      } catch (e) {
        this._emit('ERROR', { iteration: this.iteration, error: e.message });
        this.lastError = e.message;
        // Continue — don't fail the whole loop for one bad iteration
      }
    }

    this.state = STATE.FAILED;
    this._emit('FAILED', { reason: 'explicit iteration limit reached before completion' });
    return { status: STATE.FAILED, reason: 'explicit iteration limit reached before completion', iterations: this.iteration };
  }

  /** Human interrupt — call from another thread / signal handler */
  interrupt() {
    this.state = STATE.PAUSED;
    fs.writeFileSync(INTERRUPT_FILE, JSON.stringify({ loopId: this.soul, ts: Date.now() }), 'utf8');
    this._emit('INTERRUPTED', { atIteration: this.iteration });
    this.emit('interrupt-requested');
  }

  setPlannerClient(client) {
    this.llm = client || null;
    if (this.llm) this.emit('planner.available', this.llm);
  }

  async _waitForPlanner() {
    if (this.llm || this._isInterrupted()) return;
    this.state = STATE.WAITING;
    await this._checkpoint();
    this._emit('WAITING', { reason: 'planner client unavailable; waiting for configuration or operator interruption' });
    await new Promise(resolve => {
      const finish = () => {
        this.removeListener('planner.available', finish);
        this.removeListener('interrupt-requested', finish);
        resolve();
      };
      this.once('planner.available', finish);
      this.once('interrupt-requested', finish);
    });
    if (this.state === STATE.WAITING) this.state = STATE.ACTIVE;
  }

  /** Resume from last checkpoint */
  async resume() {
    if (!this.checkpointId) throw new Error('No checkpoint to resume from');
    const cp = await this._loadCheckpoint(this.checkpointId);
    this.iteration = cp.iteration;
    this.toolHistory = cp.toolHistory;
    this.state = STATE.ACTIVE;
    this._emit('RESUMED', { fromIteration: this.iteration });
  }

  /** Current state snapshot */
  status() {
    return {
      state: this.state,
      soul: this.soul,
      goal: this.goal,
      iteration: this.iteration,
      maxIterations: Number.isFinite(this.maxIterations) ? this.maxIterations : null,
      toolHistory: this.toolHistory.map(h => ({ tool: h.tool?.name, result: h.result?.ok ? 'ok' : 'fail', iteration: h.iteration })),
      lastError: this.lastError,
      checkpointId: this.checkpointId,
    };
  }

  // ── private ───────────────────────────────────────────────────────────

  async _observe() {
    const files = this._gitStatus();
    const errors = await this._readErrors();
    const lastTool = this.toolHistory.at(-1);
    const lastResult = this.toolHistory.at(-1)?.result;

    // Surface last tool's output to the plan LLM so it can react to results.
    let lastReadContent = null;
    if (lastTool?.name === 'read_file' && lastResult?.output) {
      const output = lastResult.output;
      lastReadContent = typeof output === 'string'
        ? output.slice(0, 3000)
        : JSON.stringify(output).slice(0, 3000);
    }

    // Read forge module files directly so the LLM has real context about what exists.
    // This is the key fix: without file contents, the LLM can't plan intelligently.
    const MAX_FILES = 5;
    const MAX_CHARS = 1200;
    const fileContent = {};
    const forgeDir = path.join(this.projectRoot, 'lib', 'forge');
    try {
      const forgeFiles = fs.readdirSync(forgeDir).filter(f => f.endsWith('.js'));
      for (const file of forgeFiles.slice(0, MAX_FILES)) {
        const absPath = path.join(forgeDir, file);
        try {
          const raw = fs.readFileSync(absPath, 'utf8');
          if (!raw.includes('\x00')) {
            fileContent[`lib/forge/${file}`] = raw.slice(0, MAX_CHARS);
          }
        } catch { /* skip */ }
      }
    } catch { /* forge dir not found */ }

    // Check if lib/forge/README.md exists
    let readmeExists = false;
    try {
      fs.statSync(path.join(forgeDir, 'README.md'));
      readmeExists = true;
    } catch { /* doesn't exist */ }

    return { files, errors, lastTool, lastReadContent, fileContent, readmeExists, lastPlanningIssue: this.lastError };
  }

  _gitStatus() {
    try {
      const { execSync } = require('child_process');
      // Only show files changed within the project dir itself.
      // The E: drive git repo spans many projects, so we filter aggressively.
      const out = execSync('git status --porcelain', {
        cwd: this.projectRoot,
        encoding: 'utf8',
        timeout: 5000,
      });
      const MAX = 8;
      return out.split('\n')
        .filter(Boolean)
        .map(l => l.slice(3).trim())
        .filter(f => !f.includes('02_ACTIVE_PROJECTS/') || f.startsWith('lib/') || f.startsWith('bin/'))
        .slice(0, MAX);
    } catch {
      return [];
    }
  }

  async _readErrors() {
    // Look for common error log locations
    const errorFiles = [
      path.join(this.projectRoot, '.next', 'stderr.log'),
      path.join(this.projectRoot, 'stderr.log'),
      path.join(this.projectRoot, 'error.log'),
    ];
    const errors = [];
    for (const f of errorFiles) {
      try {
        const stat = fs.statSync(f);
        if (stat.mtimeMs > Date.now() - 3600000) { // last hour
          const content = fs.readFileSync(f, 'utf8');
          const lines = content.split('\n').filter(l => /error|Error|ERROR|WARN/i.test(l)).slice(-20);
          errors.push(...lines);
        }
      } catch { /* no file */ }
    }
    return errors;
  }

  async _plan(observation) {
    if (!this.llm) return { tool: { name: 'noop' } };

    // Build context sections
    const lastReadSection = observation.lastReadContent
      ? ['\nLast tool output:', observation.lastReadContent.slice(0, 2000)].join('\n')
      : '\nNo previous tool output.';

    // Build file content section from observe
    const fileLines = Object.entries(observation.fileContent || {});
    const fileSection = fileLines.length > 0
      ? ['\nExisting forge files:', ...fileLines.map(([f, c]) =>
          `--- ${f} ---\n${c}${c.length >= 1200 ? ' [...]' : ''}`
        )].join('\n')
      : '\nNo forge files read yet.';

    const readmeStatus = observation.readmeExists
      ? '\nREADME.md ALREADY EXISTS in lib/forge/. If it has reasonable content (>100 chars), respond with noop — task is complete.'
      : '\nNo README.md in lib/forge/ — you MUST create it using write_file with path "lib/forge/README.md".';

    const prompt = [
      'You are a coding agent. Choose ONE tool to call next.',
      'Available tools: read_file, write_file, edit_file, run_command',
      'CRITICAL COMPLETION RULE: If the target file already exists with >100 chars of content, respond: {"tool":"noop","reason":"task complete"}',
      'Do NOT read the same file twice in a row. If you just read a file and it has good content, use noop.',
      'Prefer targeted edits over full rewrites. Do not repeat the same tool with the same args.',
      `Task: ${this.goal}`,
      `${readmeStatus}`,
      `${fileSection}`,
      `${lastReadSection}`,
      `Tool history (last 3): ${this.toolHistory.slice(-3).map(h => h.tool?.name + (h.result?.ok === false ? '(FAIL)' : '')).join(' → ') || 'none'}`,
      `Recent errors: ${observation.errors.slice(0, 3).join('; ') || 'none'}`,
      `Previous no-progress reason: ${observation.lastPlanningIssue || 'none'}`,
      '',
      'Respond ONLY with valid JSON: {"tool":"tool_name","args":{"filePath":"...","content":"..."},"reason":"why"}',
    ].join('\n');

    try {
      const response = await this.llm.chat(prompt);
      const trimmed = response.trim();
      // Extract JSON from response that might have leading/trailing text or <think> blocks
      const jsonStart = trimmed.indexOf('{');
      if (jsonStart === -1) {
        return { tool: { name: 'noop' }, reason: `no JSON in LLM response: ${trimmed.slice(0, 80)}` };
      }
      let parsed;
      try {
        parsed = JSON.parse(trimmed.slice(jsonStart));
      } catch {
        const match = trimmed.slice(jsonStart).match(/\{[\s\S]*?\}/);
        if (match) {
          try { parsed = JSON.parse(match[0]); }
          catch { return { tool: { name: 'noop' }, reason: `LLM response malformed` }; }
        } else {
          return { tool: { name: 'noop' }, reason: `no JSON object found` };
        }
      }
      const tool = TOOLS.find(t => t.name === parsed.tool) || { name: parsed.tool || 'noop', args: [] };
      return { tool, args: parsed.args || {}, reason: parsed.reason || '' };
    } catch (e) {
      return { tool: { name: 'noop' }, reason: `plan failed: ${e.message}` };
    }
  }

  async _act(plan) {
    const { tool, args } = plan;
    this._emit('ACT', { tool: tool.name, args });

    // Fire PreToolUse lifecycle hooks (Claude Code / Codex parity).
    // Fire-and-forget: a broken hook never breaks the loop.
    const _callId = `forge-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await lifecycleBus.preToolUse(tool.name, args || {}, _callId, this.turn || 0);

    // Per PURPCLAW_INTEGRATION_INVENTORY.md P0 #3 + lib/forge/context-capsule.js:
    // each act call gets an isolated ContextCapsule thread. The capsule
    // accumulates tool results scoped to this single act, then merges
    // back to the parent context at end of iteration.
    const taskDescription = `act:${tool.name} args=${JSON.stringify(args || {}).slice(0, 120)}`;
    const capsule = new ContextCapsule(
      this._parentContextForCapsule(),
      taskDescription,
      this.llm,
      5,
    );
    this.capsule = capsule;
    this._lastActCapsule = capsule;

    let result;
    try {
      switch (tool.name) {
        case 'read_file': {
          const content = fs.readFileSync(args.filePath, 'utf8');
          result = { ok: true, tool: tool.name, output: content, affectedFiles: [args.filePath] };
          break;
        }
        case 'write_file': {
          const r = await DiffSafety.applyEdit(args.filePath, args.content, this.soul);
          result = { ok: true, tool: tool.name, editId: r.editId, affectedFiles: [args.filePath] };
          break;
        }
        case 'edit_file': {
          const original = fs.readFileSync(args.filePath, 'utf8');
          const patch = args.patch || args;
          const newContent = typeof patch === 'string'
            ? patch
            : (original + '\n' + (patch.append || ''));
          const r = await DiffSafety.applyEdit(args.filePath, newContent, this.soul);
          result = { ok: true, tool: tool.name, editId: r.editId, affectedFiles: [args.filePath] };
          break;
        }
        case 'run_command': {
          const { execSync } = require('child_process');
          const out = execSync(args.command, {
            cwd: this.projectRoot,
            encoding: 'utf8',
            timeout: 120000,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          result = { ok: true, tool: tool.name, output: out, exitCode: 0, affectedFiles: [] };
          break;
        }
        case 'glob': {
          const { execSync } = require('child_process');
          const out = execSync(`dir /s /b "${args.pattern}"`, {
            cwd: this.projectRoot,
            encoding: 'utf8',
            timeout: 10000,
          });
          result = { ok: true, tool: tool.name, output: out, affectedFiles: [] };
          break;
        }
        case 'grep': {
          const { execSync } = require('child_process');
          const files = (args.files || ['*.js', '*.ts']).join(' ');
          const out = execSync(`findstr /s /n "${args.pattern}" ${files}`, {
            cwd: this.projectRoot,
            encoding: 'utf8',
            timeout: 10000,
          });
          result = { ok: true, tool: tool.name, output: out, affectedFiles: [] };
          break;
        }
        default:
          result = { ok: false, tool: tool.name, error: `unknown tool: ${tool.name}`, affectedFiles: [] };
      }
    } catch (e) {
      result = { ok: false, tool: tool.name, error: e.message, affectedFiles: [] };
    }
    // Fire PostToolUse lifecycle hooks with the result (success or failure).
    await lifecycleBus.postToolUse(tool.name, args || {}, result, _callId, this.turn || 0);
    // Record the result into the per-act capsule (success or failure)
    if (capsule) {
      try { capsule.addToolResult(tool, args, result); }
      catch { /* never let observability break the loop */ }
    }
    return result;
  }

  /**
   * Get or build the parent context for new ContextCapsules. The loop
   * itself acts as a minimal context store: it provides a system prompt,
   * a retrieveRelevant that scans tool history, and a store that
   * appends capsule merges. When the loop was constructed with an
   * explicit parentContext, that one is preferred.
   */
  _parentContextForCapsule() {
    if (this.parentContext) return this.parentContext;
    const self = this;
    return {
      systemPrompt: [
        { role: 'system', content: `You are ${self.soul}, working on goal: ${self.goal}.` },
      ],
      async retrieveRelevant(message, topK) {
        // Use the loop's tool history as a simple relevance signal
        const recent = self.toolHistory.slice(-topK).map(h => ({
          role: 'assistant',
          content: `tool:${h.tool?.name} result:${h.result?.ok ? 'ok' : 'fail'}:${JSON.stringify(h.result?.output || h.result?.error || '').slice(0, 200)}`,
        }));
        return recent;
      },
      async store(entry) {
        // Append the merge into the loop's toolHistory (best-effort)
        if (entry && entry.summary) {
          self.toolHistory.push({
            tool: { name: '__capsule_merge__' },
            result: { ok: true, output: entry.summary },
            iteration: self.iteration,
          });
        }
        return true;
      },
    };
  }

  /** Merge the per-iteration capsule into the parent context. */
  async _mergeActCapsule() {
    if (!this._lastActCapsule) return null;
    const cap = this._lastActCapsule;
    this._lastActCapsule = null;
    try {
      return await cap.merge();
    } catch (e) {
      // Non-fatal; observability failure must not break the loop
      this._emit('CAPSULE_MERGE_FAILED', { id: cap.id, error: e.message });
      return null;
    }
  }

  _extractFiles(result) {
    if (!result) return [];
    if (Array.isArray(result.affectedFiles)) return result.affectedFiles;
    if (result.output && typeof result.output === 'string') {
      // Try to extract file paths from command output
      const matches = result.output.match(/[\w\\/. -]+\.(js|ts|jsx|tsx|py|md|json|css|html)/g);
      return matches ? [...new Set(matches)] : [];
    }
    return [];
  }

  async _checkGoalMet() {
    if (!this.llm) return false;
    try {
      const prompt = [
        { role: 'system', content: 'Read the task and the recent tool outputs. Has the task been completed?' },
        { role: 'user', content: `Task: ${this.goal}\nTool history: ${JSON.stringify(this.toolHistory.slice(-5).map(h => ({ tool: h.tool?.name, ok: h.result?.ok })))}\n\nAnswer: yes or no` },
      ];
      const response = await this.llm.chat(prompt);
      return response.trim().toLowerCase().startsWith('yes');
    } catch {
      return false;
    }
  }

  _isInterrupted() {
    try {
      return fs.existsSync(INTERRUPT_FILE);
    } catch {
      return false;
    }
  }

  async _checkpoint() {
    // Route through the unified checkpoint system. Per
    // PURPCLAW_INTEGRATION_INVENTORY.md P2 #12, the legacy per-loop
    // checkpoint path is unified into one canonical surface.
    // Legacy files at CHECKPOINT_DIR are still readable via the
    // migration helper but new writes go to the unified store.
    let uc;
    try { uc = require('../unified-checkpoint'); }
    catch (e) { return this._legacyCheckpoint(); }

    const result = await uc.save({
      kind: 'runtime-state',
      scope: 'forge-loop',
      runId: this.runId || `forge-${Date.now().toString(36)}`,
      taskId: this.taskId || null,
      parentId: this.checkpointId || null,
      state: {
        soul: this.soul,
        goal: this.goal,
        iteration: this.iteration,
        state: this.state,
        toolHistory: this.toolHistory,
        maxIterations: Number.isFinite(this.maxIterations) ? this.maxIterations : null,
        checkpointInterval: this.checkpointInterval,
        lastError: this.lastError,
        capsule: this.capsule,
      },
      metadata: { intent: 'forge', checkpointInterval: this.checkpointInterval },
      source: 'lib/forge/loop.js#_checkpoint',
    });
    if (result.ok) {
      this.checkpointId = result.id;
      this._emit('CHECKPOINT', { id: result.id, iteration: this.iteration, unified: true });
      return result.id;
    }
    // Fall back to legacy path if unified failed
    return this._legacyCheckpoint();
  }

  async _loadCheckpoint(id) {
    // Try the unified store first
    let uc;
    try { uc = require('../unified-checkpoint'); } catch { /* */ }
    if (uc) {
      const cp = uc.load(id);
      if (cp && cp.state) {
        // Unified layout: state holds the loop fields directly
        const s = cp.state;
        return {
          id: cp.id,
          loop: {
            soul: s.soul, goal: s.goal, iteration: s.iteration, state: s.state,
            toolHistory: s.toolHistory, maxIterations: s.maxIterations,
            checkpointInterval: s.checkpointInterval,
          },
          ts: cp.ts,
        };
      }
    }
    // Fall back to legacy path
    return this._legacyLoadCheckpoint(id);
  }

  // Legacy checkpoint I/O — used as a fallback when the unified store
  // is unavailable or when reading checkpoints written by older versions.
  _legacyCheckpoint() {
    try { fs.mkdirSync(CHECKPOINT_DIR, { recursive: true }); } catch { /* */ }
    const id = `cp-${Date.now()}-${this.iteration}`;
    const cp = {
      id,
      loop: {
        soul: this.soul,
        goal: this.goal,
        iteration: this.iteration,
        state: this.state,
        toolHistory: this.toolHistory,
        maxIterations: Number.isFinite(this.maxIterations) ? this.maxIterations : null,
        checkpointInterval: this.checkpointInterval,
      },
      ts: Date.now(),
    };
    try { fs.writeFileSync(path.join(CHECKPOINT_DIR, `${id}.json`), JSON.stringify(cp, null, 2), 'utf8'); }
    catch { /* best-effort */ }
    this.checkpointId = id;
    this._emit('CHECKPOINT', { id, iteration: this.iteration, unified: false });
    return id;
  }

  _legacyLoadCheckpoint(id) {
    const fp = path.join(CHECKPOINT_DIR, `${id}.json`);
    if (!fs.existsSync(fp)) throw new Error(`checkpoint not found: ${id}`);
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  }

  _emit(event, data) {
    console.log(`[ForgeLoop/${this.soul}] ${event}`, JSON.stringify(data).slice(0, 200));
    // Persist to the optional session log. Failures are non-fatal — a
    // broken log must never break the loop. Each append is async; we
    // chain off `_pendingAppend` so events land in the order they were
    // emitted, not the order Node's microtask queue happens to drain.
    if (this.sessionLog) {
      const payload = { sessionId: this.sessionId, soul: this.soul, ...data };
      const next = (this._pendingAppend || Promise.resolve())
        .then(() => this.sessionLog.append({ type: `forge.${event}`, data: payload }))
        .then(() => { this._eventCount++; })
        .catch((err) => {
          // Logged to stderr; loop continues. A real log failure is
          // a deploy issue, not a forge issue.
          console.error(`[ForgeLoop] sessionLog append failed: ${err.message}`);
        });
      this._pendingAppend = next;
    }
  }
}

module.exports = { ForgeLoop, STATE };
