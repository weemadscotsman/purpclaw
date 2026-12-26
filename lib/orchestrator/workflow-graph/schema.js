'use strict';
/**
 * WorkflowGraph schema — DAG validation + deterministic topo order.
 * Collects ALL errors, then throws one WorkflowSchemaError.
 */

const NODE_TYPES = new Set(['llm', 'tool', 'condition', 'transform', 'human', 'subgraph']);

class WorkflowSchemaError extends Error {
  constructor(errors) {
    super('workflow schema invalid: ' + errors.join('; '));
    this.name = 'WorkflowSchemaError';
    this.code = 'ORCH_PLAN_INVALID';
    this.errors = errors;
  }
}

function validateWorkflow(wf) {
  const errors = [];
  if (!wf || typeof wf !== 'object') throw new WorkflowSchemaError(['workflow must be an object']);
  if (!wf.id || typeof wf.id !== 'string') errors.push('id required');
  if (!wf.name || typeof wf.name !== 'string') errors.push('name required');
  const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
  if (nodes.length === 0) errors.push('nodes[] must be non-empty');
  const ids = new Set();
  for (const n of nodes) {
    if (!n || typeof n !== 'object') { errors.push('node must be object'); continue; }
    if (!n.id) errors.push('node missing id');
    else if (ids.has(n.id)) errors.push(`duplicate node id ${n.id}`);
    else ids.add(n.id);
    if (!NODE_TYPES.has(n.type)) errors.push(`node ${n.id}: unknown type ${n.type}`);
    const c = n.config || {};
    switch (n.type) {
      case 'llm': if (typeof c.prompt !== 'string' || !c.prompt) errors.push(`node ${n.id}: llm requires config.prompt`); break;
      case 'tool': if (typeof c.capability !== 'string' || !c.capability) errors.push(`node ${n.id}: tool requires config.capability`); break;
      case 'condition': if (typeof c.test !== 'string' || !c.test) errors.push(`node ${n.id}: condition requires config.test`); break;
      case 'subgraph': if (typeof c.workflowId !== 'string' || !c.workflowId) errors.push(`node ${n.id}: subgraph requires config.workflowId`); break;
      case 'human': if (typeof c.inputKey !== 'string' || !c.inputKey) errors.push(`node ${n.id}: human requires config.inputKey`); break;
      case 'transform': break; // validated at runtime (output/set/pick)
      default: break;
    }
  }
  const edges = Array.isArray(wf.edges) ? wf.edges : [];
  for (const e of edges) {
    if (!e || !ids.has(e.from)) errors.push(`edge from unknown node ${e && e.from}`);
    if (!e || !ids.has(e.to)) errors.push(`edge to unknown node ${e && e.to}`);
    if (e && e.branch) {
      if (typeof e.branch !== 'object' || !('then' in e.branch || 'else' in e.branch || 'always' in e.branch)) {
        errors.push(`edge ${e.from}->${e.to}: branch requires then|else|always`);
      }
    }
  }
  if (wf.entry && !ids.has(wf.entry)) errors.push(`entry references unknown node ${wf.entry}`);
  // Cycle detection (Kahn)
  if (nodes.length) {
    const indeg = new Map(nodes.map((n) => [n.id, 0]));
    const adj = new Map(nodes.map((n) => [n.id, []]));
    for (const e of edges) {
      if (ids.has(e.from) && ids.has(e.to)) { indeg.set(e.to, indeg.get(e.to) + 1); adj.get(e.from).push(e.to); }
    }
    let queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
    let seen = 0;
    while (queue.length) {
      const n = queue.shift();
      seen++;
      for (const m of adj.get(n)) {
        indeg.set(m, indeg.get(m) - 1);
        if (indeg.get(m) === 0) queue.push(m);
      }
    }
    if (seen !== nodes.length) errors.push('cycle detected');
  }
  if (errors.length) throw new WorkflowSchemaError(errors);
}

/** Deterministic topological order; declaration-order tie-break. */
function topologicalOrder(wf) {
  validateWorkflow(wf);
  const nodes = wf.nodes;
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of (wf.edges || [])) {
    indeg.set(e.to, indeg.get(e.to) + 1);
    adj.get(e.from).push(e.to);
  }
  const ready = nodes.filter((n) => indeg.get(n.id) === 0)
    .sort((a, b) => order.get(a.id) - order.get(b.id)).map((n) => n.id);
  const out = [];
  while (ready.length) {
    ready.sort((a, b) => order.get(a) - order.get(b));
    const id = ready.shift();
    out.push(id);
    const next = [];
    for (const m of adj.get(id)) {
      indeg.set(m, indeg.get(m) - 1);
      if (indeg.get(m) === 0) next.push(m);
    }
    ready.push(...next);
  }
  return out;
}

module.exports = { NODE_TYPES, validateWorkflow, topologicalOrder, WorkflowSchemaError };
