'use strict';
/**
 * Built-in node handlers. Each: async (node, ctx, deps) => output.
 * ctx = { context, humanInput, runLease, originLease, runId, emit }
 */

const { resolveTemplate, resolveDeep, collectStream } = require('../util');

const handlers = {
  async llm(node, ctx, deps) {
    const c = node.config || {};
    const prompt = resolveTemplate(c.prompt, ctx.context);
    const messages = [
      ...(deps.systemPrompt ? [{ role: 'system', content: deps.systemPrompt }] : []),
      { role: 'user', content: prompt },
    ];
    // AUTO routing for resilience — never pinned to a single provider
    const streamFn = deps.LLM.streamChatAuto || deps.LLM.streamChat;
    const { text, reasoningLength } = await collectStream(streamFn, { messages });
    return { text, reasoningLength };
  },

  async tool(node, ctx, deps) {
    const c = node.config || {};
    const args = resolveDeep(c.args || {}, ctx.context);
    // Gate 3 lives inside executeCapability — run lease is the authority.
    const result = await deps.executeCapability(c.capability, args, { executionLease: ctx.runLease });
    return result;
  },

  async condition(node, ctx /* , deps */) {
    const test = (node.config && node.config.test) || '';
    if (test.startsWith('truthy:')) {
      const v = ctx.context[test.slice('truthy:'.length)];
      return { branch: v ? 'then' : 'else', value: !!v };
    }
    const m = test.match(/^equals:([^:]+):([\s\S]*)$/);
    if (m) {
      const actual = ctx.context[m[1]];
      let expected = m[2];
      try { expected = JSON.parse(m[2]); } catch {}
      return { branch: actual === expected ? 'then' : 'else', value: actual };
    }
    throw Object.assign(new Error(`condition ${node.id}: unsupported test "${test}"`), { code: 'ORCH_PLAN_INVALID' });
  },

  async transform(node, ctx /* , deps */) {
    const c = node.config || {};
    if (typeof c.output === 'string') return resolveTemplate(c.output, ctx.context);
    if (c.set && typeof c.set === 'object') return resolveDeep(c.set, ctx.context);
    if (Array.isArray(c.pick)) {
      const out = {};
      for (const p of c.pick) {
        const v = p.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), ctx.context);
        out[p] = v;
      }
      return out;
    }
    throw Object.assign(new Error(`transform ${node.id}: needs config.output | config.set | config.pick`), { code: 'ORCH_TRANSFORM_INVALID' });
  },

  async human(node, ctx /* , deps */) {
    const key = node.config && node.config.inputKey;
    if (ctx.humanInput && key in ctx.humanInput) {
      // thread the received value into context so downstream templates can use it
      ctx.context[key] = ctx.humanInput[key];
      return { received: true, value: ctx.humanInput[key] };
    }
    return { waiting: true, inputKey: key, prompt: (node.config && node.config.prompt) || key };
  },

  async subgraph(node, ctx, deps) {
    const wf = deps.loadWorkflow(node.config.workflowId);
    if (!wf) throw Object.assign(new Error(`subgraph ${node.id}: workflow ${node.config.workflowId} not found`), { code: 'ORCH_RUN_NOT_FOUND' });
    return deps.runWorkflow(wf, ctx.originLease, {});
  },
};

module.exports = { handlers };
