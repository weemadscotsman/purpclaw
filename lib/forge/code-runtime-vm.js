'use strict';

/**
 * lib/forge/code-runtime-vm.js
 * ══════════════════════════════════════════════════════════════
 * Node `vm` context backend for the PurpClaw Code Runtime.
 *
 * Stolen from DeepSeek Harness's `code-runtime-worker-thread` (MIT, 2026-06),
 * simplified to Node's built-in `vm` module for first cut. Same isolation
 * story (vm contexts are isolated by design), lighter dependency, in-process.
 *
 * Backend shape:
 *   - Per-run: createContext → set `console` + binding globals → run the
 *     program body as an async function with timeout.
 *   - `console.log/info/warn/error/debug` captured into a LogBuffer.
 *   - `binding.X(args)` calls are bridged synchronously: we await them, and
 *     the bridge lossless-JSON-clones `args` before handing to the host.
 *   - Hard timeout via `Promise.race` + a watchdog that returns
 *     `failure.kind: 'timeout'`. The program keeps running in the background
 *     but the host result resolves immediately.
 *   - Output byte budget: the LogBuffer charges each entry; the completion
 *     value is also bounded — `output-limit` is reported as a failure kind.
 *   - AbortSignal support: a settled `aborted` signal becomes `failure.kind:
 *     'abort'`. Program continues but result is already resolved.
 *
 * NOT a security boundary — `vm` contexts share V8 with the host. This
 * matches DeepSeek's note: "isolation is a label, not a security claim".
 * A container / process / worker-thread backend would be the actual
 * boundary; this is the value/efficiency first cut.
 */

const vm = require('vm');
const {
  CodeRuntime,
  validateRequest,
  snapshotJsonValue,
  jsonValueBytesUpTo,
  FAILURE_KINDS,
} = require('./code-runtime');

const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug'];

/**
 * Bounded log capture under a shared outer JSON-byte budget. Stores the
 * captured entries so the host can return them as `result.logs`.
 */
class CollectingLogBuffer {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.bytes = 2; // JSON serialization of empty array: []
    this.entries = 0;
    this._logEntries = [];
    this.truncated = false;
  }
  push(text) {
    if (this.truncated) return;
    const sep = this.entries > 0 ? 1 : 0;
    const available = this.maxBytes - this.bytes - sep;
    if (text.length > available) {
      this.truncated = true;
      const prefix = text.slice(0, Math.max(0, available));
      if (prefix.length > 0) {
        this.bytes += prefix.length + sep;
        this.entries += 1;
        this._logEntries.push(prefix);
      }
      return;
    }
    this.bytes += text.length + sep;
    this.entries += 1;
    this._logEntries.push(text);
  }
  remainingOutputBytes() {
    return this.maxBytes - this.bytes;
  }
}

function renderArgs(args) {
  return args.map((a) => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}

function makeConsoleShim(logs) {
  const shim = Object.create(null);
  for (const level of CONSOLE_LEVELS) {
    shim[level] = (...args) => logs.push(`[${level}] ${renderArgs(args)}`);
  }
  return shim;
}

function makeBindingErrorClass(descriptor) {
  return class BindingCallError extends Error {
    constructor(memberName, message) {
      super(message);
      Object.defineProperty(this, 'name', { value: descriptor.name, enumerable: true });
      Object.defineProperty(this, descriptor.memberNameProperty, {
        value: memberName, enumerable: true, writable: true, configurable: true,
      });
    }
  };
}

function makeBindingErrorClasses(namespaces) {
  const out = new Map();
  for (const ns of namespaces) {
    if (ns.errorClass) out.set(ns.global, makeBindingErrorClass(ns.errorClass));
  }
  return out;
}

/**
 * Build the null-prototype namespace object the program sees. Each function
 * is an own enumerable async function that snapshots `args` (lossless JSON),
 * calls the host, and snapshots the result.
 *
 * The namespace is a null-prototype object so `__proto__` / `constructor`
 * collisions are not prototype-lookups — they're own properties.
 */
function makeNamespaces(namespaces, errorClasses) {
  return namespaces.map((ns) => {
    const errorClass = errorClasses.get(ns.global);
    const namespace = Object.create(null);
    for (const [name, fn] of Object.entries(ns.functions)) {
      Object.defineProperty(namespace, name, {
        enumerable: true,
        value: async (args) => {
          const detached = snapshotJsonValue(args);
          if (detached === undefined) {
            throw errorClass
              ? new errorClass(name, 'binding arguments must be lossless JSON')
              : new Error('binding arguments must be lossless JSON');
          }
          let result;
          try {
            result = await fn(detached);
          } catch (err) {
            throw errorClass
              ? new errorClass(name, err && err.message ? err.message : String(err))
              : err;
          }
          const snap = snapshotJsonValue(result);
          if (snap === undefined) {
            throw errorClass
              ? new errorClass(name, 'binding result must be lossless JSON')
              : new Error('binding result must be lossless JSON');
          }
          return snap;
        },
      });
    }
    return namespace;
  });
}

class VMCodeRuntime extends CodeRuntime {
  /**
   * @param {object} [opts]
   * @param {number} [opts.maxOutputBytes=262144]  Outer log+value byte cap.
   * @param {number} [opts.defaultTimeoutMs=10000] Per-run hard timeout.
   */
  constructor(opts = {}) {
    super();
    this.language = 'javascript';
    this.isolation = 'vm-context';
    this.maxOutputBytes = opts.maxOutputBytes || 256 * 1024;
    this.defaultTimeoutMs = opts.defaultTimeoutMs || 10_000;
  }

  /**
   * Run one program against the request's bindings.
   * @param {object} request — validated CodeRunRequest
   * @returns {Promise<{value?: any, logs: string[], error?: {kind: string, message: string}}>}
   */
  async run(request) {
    validateRequest(request);

    const program = request.program;
    const bindings = request.bindings;
    const signal = request.signal;

    if (signal && signal.aborted) {
      return { logs: [], error: { kind: 'abort', message: 'signal already aborted before run' } };
    }

    const logs = new CollectingLogBuffer(this.maxOutputBytes);
    const consoleShim = makeConsoleShim(logs);
    const errorClasses = makeBindingErrorClasses(bindings);
    const namespaces = makeNamespaces(bindings, errorClasses);

    // Build the sandbox context. We pass `console` as an explicit parameter
    // to the program (alongside the binding globals) rather than as a context
    // property — vm.createContext with a null-prototype object does not bind
    // free-variable lookups the way a real global would, and we want the
    // shim to win, not the host's `console`.
    const ctxObject = Object.create(null);
    for (let i = 0; i < bindings.length; i++) {
      ctxObject[bindings[i].global] = namespaces[i];
    }
    for (const ns of bindings) {
      if (ns.errorClass) {
        ctxObject[ns.errorClass.name] = errorClasses.get(ns.global);
      }
    }

    const vmContext = vm.createContext(ctxObject, {
      name: 'purpclaw-code-runtime',
      codeGeneration: { strings: false, wasm: false },
    });

    const AsyncFunction = (async () => {}).constructor;
    const paramNames = [...bindings.map((ns) => ns.global), 'console'];
    let fn;
    try {
      fn = new AsyncFunction(...paramNames, `'use strict';\n${program}`);
    } catch (err) {
      return {
        logs: logs._logEntries,
        error: {
          kind: 'exception',
          message: `parse/compile: ${err && err.message ? err.message : String(err)}`,
        },
      };
    }

    let timeoutHandle = null;
    const timeoutMs = this.defaultTimeoutMs;
    const timeoutPromise = new Promise((resolve) => {
      timeoutHandle = setTimeout(() => resolve({ __timedOut: true }), timeoutMs);
      // Do NOT unref the timeout — under certain event-loop states (e.g. when
      // a test holds the loop open via an awaited `Promise.race`), unref'd
      // timers can fail to fire. Keep it referenced; the host's caller
      // already manages the lifetime.
    });

    let onAbort = null;
    const abortPromise = signal
      ? new Promise((resolve) => {
          if (signal.aborted) resolve({ __aborted: true });
          else {
            onAbort = () => resolve({ __aborted: true });
            signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      : null;

    const runPromise = (async () => {
      try {
        const value = await fn.apply(vmContext, [...namespaces, consoleShim]);
        return { value };
      } catch (err) {
        return { error: err };
      }
    })();

    const result = await Promise.race([
      runPromise,
      timeoutPromise,
      ...(abortPromise ? [abortPromise] : []),
    ]);

    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);

    if (result && result.__timedOut) {
      return {
        logs: logs._logEntries,
        error: { kind: 'timeout', message: `program exceeded ${timeoutMs}ms budget` },
      };
    }
    if (result && result.__aborted) {
      return {
        logs: logs._logEntries,
        error: { kind: 'abort', message: 'run aborted by signal' },
      };
    }

    if (result && result.error) {
      const err = result.error;
      const message = err instanceof Error
        ? (err.stack || err.message || String(err))
        : (() => { try { return JSON.stringify(err); } catch { return String(err); } })();
      return { logs: logs._logEntries, error: { kind: 'exception', message } };
    }

    const snap = snapshotJsonValue(result.value);
    if (snap === undefined) {
      return {
        logs: logs._logEntries,
        error: { kind: 'invalid-output', message: 'program completion must be lossless JSON' },
      };
    }
    if (jsonValueBytesUpTo(snap, logs.remainingOutputBytes()) === undefined) {
      return {
        logs: logs._logEntries,
        error: { kind: 'output-limit', message: `outer output exceeded ${this.maxOutputBytes} bytes` },
      };
    }
    return { value: snap, logs: logs._logEntries };
  }
}

module.exports = {
  VMCodeRuntime,
  CollectingLogBuffer,
  makeConsoleShim,
  makeBindingErrorClass,
  makeBindingErrorClasses,
  makeNamespaces,
  FAILURE_KINDS,
};
