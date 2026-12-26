'use strict';
/**
 * Orchestrator utilities — template resolution + Stream-Law-compliant stream collection.
 */

/** Replace {{a.b.c}} tokens from scope; unresolved tokens stay literal. */
function resolveTemplate(str, scope) {
  return String(str).replace(/\{\{\s*([\w.$]+)\s*\}\}/g, (m, path) => {
    const val = path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), scope);
    return val === undefined || val === null ? m : String(val);
  });
}

/** Recursive template resolution over objects/arrays. */
function resolveDeep(value, scope) {
  if (typeof value === 'string') return resolveTemplate(value, scope);
  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, scope));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveDeep(v, scope);
    return out;
  }
  return value;
}

/**
 * Collect a provider stream. STREAM LAW: only chunk.content joins text;
 * chunk.reasoning / reasoning_content only increments the counter.
 */
async function collectStream(streamFn, opts) {
  let text = '';
  let reasoningLength = 0;
  for await (const chunk of streamFn(opts.messages || opts, opts)) {
    if (chunk && chunk.done) break;
    if (!chunk) continue;
    const r = chunk.reasoning || chunk.reasoning_content || '';
    if (r) reasoningLength += String(r).length;
    if (chunk.content) text += String(chunk.content);
  }
  return { text, reasoningLength };
}

module.exports = { resolveTemplate, resolveDeep, collectStream };
