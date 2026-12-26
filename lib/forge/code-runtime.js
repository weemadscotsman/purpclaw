'use strict';

/**
 * lib/forge/code-runtime.js
 * ══════════════════════════════════════════════════════════════
 * PurpClaw Code Runtime — Service Definition.
 *
 * Stolen from DeepSeek Harness's `@deepseek-ai/dsh-code-runtime` (MIT, 2026-06).
 * The model writes ONE program that calls multiple tools in a single execution,
 * instead of N separate LLM round-trips.
 *
 * Contract (mirrors DeepSeek's `CodeRuntime`):
 *   - `run(request)` resolves with a `CodeRunResult` even on failure.
 *     The error is a FIELD (`CodeRunFailure.kind`), never a rejection —
 *     rejections mean Service Definition misuse only.
 *   - Program runs as the body of an `async function` — top-level `await`
 *     and `return` work; a lossless-JSON completion becomes `result.value`.
 *   - Bindings are host-provided async functions exposed as one null-prototype
 *     global object per namespace. `__proto__` / `constructor` collisions are
 *     blocked at construction.
 *   - The program is treated as a hostile peer — no state survives between
 *     runs; `run` is one-shot.
 *   - Portable identifier subset `[A-Za-z_][A-Za-z0-9_]*` (no `$` because
 *     Python is a portability target). Reserved words (ECMAScript ∪ Python)
 *     and reserved binding globals (`console`, `__name__`, etc.) are refused
 *     for namespace names so one binding list works across backends.
 *   - The five orthogonal `CodeRunFailure.kind` values map to one another
 *     so the consumer can branch on outcome, not on exception type.
 *
 * This file is the Service Definition. The first concrete backend lives at
 * `lib/forge/code-runtime-vm.js` (Node `vm` context, `isolation = 'vm-context'`).
 * The TS / worker-thread backend is a follow-up.
 */

const RESERVED_BINDING_GLOBALS = new Set([
  'console',           // worker's log capture
  '__name__',          // Python backend
  '__builtins__',
  '__dsh_main__',
  '__debug__',
]);

// ECMAScript ∪ Python reserved words. Python is a portability target even
// though only the JS backend ships today — widening to Python is one line.
const PORTABLE_RESERVED_WORDS = new Set([
  // ECMAScript
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new',
  'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static',
  'implements', 'interface', 'package', 'private', 'protected', 'public',
  'arguments', 'eval',
  // Python 3.x
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'def', 'del',
  'elif', 'except', 'from', 'global', 'is', 'lambda', 'nonlocal', 'not',
  'or', 'pass', 'raise', 'match', 'type', '_',
]);

const RESERVED_ERROR_MEMBERS = new Set([
  'name', 'message', 'stack',
  'args', 'with_traceback', 'add_note',
]);
const DUNDER_MEMBER = /^__.+__$/;

// Portable identifier subset — Python-portable means no `$`.
const PORTABLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const FAILURE_KINDS = [
  'exception', 'timeout', 'abort', 'invalid-output', 'output-limit', 'validation',
];

/**
 * Validate a namespace declaration. Throws on misuse.
 * Per the seam contract: validation failures are caller-side bugs, not
 * program failures, so they throw rather than resolve to a CodeRunFailure.
 */
function validateNamespace(ns, idx) {
  if (!ns || typeof ns !== 'object') {
    throw new CodeRuntimeContractError(`bindings[${idx}] is not an object`);
  }
  if (typeof ns.global !== 'string' || !PORTABLE_IDENTIFIER.test(ns.global)) {
    throw new CodeRuntimeContractError(
      `bindings[${idx}].global must match [A-Za-z_][A-Za-z0-9_]* (no $), got ${JSON.stringify(ns.global)}`
    );
  }
  if (PORTABLE_RESERVED_WORDS.has(ns.global)) {
    throw new CodeRuntimeContractError(
      `bindings[${idx}].global ${JSON.stringify(ns.global)} is a reserved word`
    );
  }
  if (RESERVED_BINDING_GLOBALS.has(ns.global)) {
    throw new CodeRuntimeContractError(
      `bindings[${idx}].global ${JSON.stringify(ns.global)} is a reserved binding slot`
    );
  }
  if (!ns.functions || typeof ns.functions !== 'object') {
    throw new CodeRuntimeContractError(`bindings[${idx}].functions must be an object`);
  }
  for (const [name, fn] of Object.entries(ns.functions)) {
    if (typeof name !== 'string' || !PORTABLE_IDENTIFIER.test(name)) {
      throw new CodeRuntimeContractError(
        `bindings[${idx}].functions[${JSON.stringify(name)}] is not a portable identifier`
      );
    }
    if (typeof fn !== 'function') {
      throw new CodeRuntimeContractError(
        `bindings[${idx}].functions[${JSON.stringify(name)}] is not a function`
      );
    }
  }
  if (ns.errorClass) {
    const ec = ns.errorClass;
    if (typeof ec.name !== 'string' || !PORTABLE_IDENTIFIER.test(ec.name)) {
      throw new CodeRuntimeContractError(
        `bindings[${idx}].errorClass.name must be a portable identifier`
      );
    }
    if (typeof ec.memberNameProperty !== 'string' || ec.memberNameProperty.length === 0) {
      throw new CodeRuntimeContractError(
        `bindings[${idx}].errorClass.memberNameProperty must be a non-empty string`
      );
    }
    if (RESERVED_ERROR_MEMBERS.has(ec.memberNameProperty)) {
      throw new CodeRuntimeContractError(
        `bindings[${idx}].errorClass.memberNameProperty ${JSON.stringify(ec.memberNameProperty)} is reserved`
      );
    }
    if (DUNDER_MEMBER.test(ec.memberNameProperty)) {
      throw new CodeRuntimeContractError(
        `bindings[${idx}].errorClass.memberNameProperty ${JSON.stringify(ec.memberNameProperty)} is dunder-form`
      );
    }
  }
}

function validateRequest(req) {
  if (!req || typeof req !== 'object') {
    throw new CodeRuntimeContractError('request is not an object');
  }
  if (typeof req.program !== 'string') {
    throw new CodeRuntimeContractError('request.program must be a string');
  }
  if (!Array.isArray(req.bindings)) {
    throw new CodeRuntimeContractError('request.bindings must be an array');
  }
  req.bindings.forEach(validateNamespace);
  // Namespaces must have distinct globals.
  const seen = new Set();
  for (const ns of req.bindings) {
    if (seen.has(ns.global)) {
      throw new CodeRuntimeContractError(
        `duplicate namespace global ${JSON.stringify(ns.global)}`
      );
    }
    seen.add(ns.global);
  }
  if (req.signal !== undefined && !(req.signal && typeof req.signal === 'object' && typeof req.signal.aborted === 'boolean')) {
    throw new CodeRuntimeContractError('request.signal must be an AbortSignal if provided');
  }
}

/**
 * Lossless-JSON snapshot. Anything that doesn't clone as lossless JSON becomes
 * `undefined` so the caller knows to reject the value.
 */
function snapshotJsonValue(value, seen = new WeakSet()) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'number') {
    if (!Number.isFinite(value)) return undefined; // NaN, ±Infinity aren't JSON
    return value;
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
    return undefined;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined; // cycle
    seen.add(value);
    const out = [];
    for (const item of value) {
      const s = snapshotJsonValue(item, seen);
      if (s === undefined) return undefined;
      out.push(s);
    }
    seen.delete(value);
    return out;
  }
  if (t === 'object') {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const s = snapshotJsonValue(v, seen);
      if (s === undefined) return undefined;
      out[k] = s;
    }
    seen.delete(value);
    return out;
  }
  return undefined;
}

/**
 * Estimate JSON-encoded byte length of a lossless-JSON value. Used to enforce
 * the outer output cap. NOT exact (it counts UTF-16 code units as one byte
 * each, which is the conservative direction for ASCII-heavy content).
 */
function jsonValueBytesUpTo(value, maxBytes) {
  const seen = new WeakSet();
  const walk = (v) => {
    if (v === null) return 4;
    const t = typeof v;
    if (t === 'boolean') return 5;
    if (t === 'string') return 2 + v.length; // cheap proxy
    if (t === 'number') return 8;
    if (Array.isArray(v)) {
      if (seen.has(v)) return undefined;
      seen.add(v);
      let total = 2; // []
      for (let i = 0; i < v.length; i++) {
        if (i > 0) total += 1;
        const sub = walk(v[i]);
        if (sub === undefined) return undefined;
        total += sub;
        if (total > maxBytes) return undefined;
      }
      seen.delete(v);
      return total;
    }
    if (t === 'object') {
      if (seen.has(v)) return undefined;
      seen.add(v);
      let total = 2; // {}
      let i = 0;
      for (const [k, val] of Object.entries(v)) {
        if (i++ > 0) total += 1;
        total += 2 + k.length;
        const sub = walk(val);
        if (sub === undefined) return undefined;
        total += sub;
        if (total > maxBytes) return undefined;
      }
      seen.delete(v);
      return total;
    }
    return undefined;
  };
  const r = walk(value);
  if (r === undefined) return undefined;
  return r > maxBytes ? undefined : r;
}

class CodeRuntimeContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CodeRuntimeContractError';
  }
}

/**
 * Abstract base. Backends subclass and implement `run()`.
 */
class CodeRuntime {
  constructor() {
    this.language = 'javascript';
    this.isolation = 'abstract';
  }
  // eslint-disable-next-line no-unused-vars
  async run(request) {
    throw new CodeRuntimeContractError('CodeRuntime is abstract — subclass and implement run()');
  }
}

module.exports = {
  CodeRuntime,
  CodeRuntimeContractError,
  PORTABLE_IDENTIFIER,
  PORTABLE_RESERVED_WORDS,
  RESERVED_BINDING_GLOBALS,
  RESERVED_ERROR_MEMBERS,
  DUNDER_MEMBER,
  FAILURE_KINDS,
  validateNamespace,
  validateRequest,
  snapshotJsonValue,
  jsonValueBytesUpTo,
};
