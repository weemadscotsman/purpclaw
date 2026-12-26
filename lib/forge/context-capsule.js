'use strict';

/**
 * lib/forge/context-capsule.js
 * ═════════════════════════════════
 * Isolated context thread per Forge Loop iteration.
 * Prevents context collision between parallel operations.
 *
 * Based on Cursor Composer 2.5's MCP isolated context threads:
 * each edit gets its own capsule with:
 *   - A unique ID
 *   - Isolated message history (localContext)
 *   - Tool results scoped to this capsule
 *   - A merge() to push learnings back to the parent
 *
 * Interface:
 *   capsule = new ContextCapsule(parentContext, task, llmClient)
 *   response = await capsule.query(message)
 *   summary  = await capsule.merge()
 */

const crypto = require('crypto');

/**
 * @param {object} parentContext  — the parent ForgeLoop's context store
 * @param {string} task           — the task description for this capsule
 * @param {object} llmClient     — configured LLM client { chat(prompt) → string }
 * @param {number} topK           — how many relevant parent messages to inject (default 5)
 */
class ContextCapsule {
  constructor(parentContext, task, llmClient, topK = 5) {
    this.id = crypto.randomUUID();
    this.parent = parentContext;
    this.task = task;
    this.llm = llmClient;
    this.topK = topK;
    this.localContext = [];     // only this capsule's messages
    this.toolResults = [];      // tool call results scoped here
    this.createdAt = Date.now();
    this.isolated = true;
  }

  /**
   * Query the capsule's LLM with:
   *   - topK relevant parent messages
   *   - full local context
   *   - current user message
   */
  async query(message) {
    // Retrieve relevant context from parent
    const relevantParent = this.parent
      ? await this.parent.retrieveRelevant(message, this.topK)
      : [];

    // Build the prompt
    const prompt = [
      ...(this.parent ? this.parent.systemPrompt : []).map(m => ({ ...m })),
      ...relevantParent.map(m => ({ ...m })),
      ...this.localContext.map(m => ({ ...m })),
      { role: 'user', content: message },
    ];

    const response = await this.llm.chat(prompt);

    this.localContext.push({ role: 'user', content: message });
    this.localContext.push({ role: 'assistant', content: response });

    return response;
  }

  /**
   * Record a tool call result scoped to this capsule.
   */
  addToolResult(tool, args, result) {
    this.toolResults.push({ tool, args, result, ts: Date.now() });
  }

  /**
   * Summarize this capsule's learnings and merge back to parent context.
   * Called at end of iteration.
   */
  async merge() {
    if (!this.parent) return null;

    try {
      const summary = await this.llm.summarize(
        this.localContext.map(m => `${m.role}: ${m.content}`).join('\n')
      );

      await this.parent.store({
        type: 'capsule_merge',
        capsuleId: this.id,
        task: this.task,
        summary,
        toolResults: this.toolResults,
        ts: Date.now(),
      });

      return summary;
    } catch (e) {
      // Non-fatal — parent storage failed, don't block the loop
      console.error('[ContextCapsule] merge failed:', e.message);
      return null;
    }
  }

  /**
   * Get the raw context for this capsule (for inspection).
   */
  inspect() {
    return {
      id: this.id,
      task: this.task,
      localMessages: this.localContext.length,
      toolResults: this.toolResults.length,
      age: Date.now() - this.createdAt,
    };
  }
}

module.exports = { ContextCapsule };
