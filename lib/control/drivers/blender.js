'use strict';

/**
 * lib/control/drivers/blender.js
 * ══════════════════════════════════════════════════════════════
 * Native Blender driver — wraps the blender CLI as a PurpClawDriver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md, this driver implements the
 * PurpClawDriver contract (identify, capabilities, health, preflight,
 * execute, verify, recover, snapshot, restore, shutdown).
 *
 * Capabilities:
 *   blender.info         → blender --version
 *   blender.probe        → blender --background --factory-startup --python-expr
 *                          (uses a one-liner to dump scene info as JSON)
 *   blender.render       → blender --background <file.blend> --render-output <out>
 *                          --render-format <fmt> -- frame-start N --frame-end N
 *   blender.thumbnail    → single-frame render at given frame number
 *   blender.script       → blender --background --python <script.py>
 *                          (runs arbitrary Python inside bpy namespace)
 *
 * Mutating: render, thumbnail, script (all write to disk)
 * Destructive: none — inputs (.blend) are read-only
 * MCP ranking: never (per PURPCLAW_INTEGRATION_MANIFEST.md §0)
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { BaseDriver } = require('../sdk/driver');

class BlenderDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'blender_native',
      application: 'blender',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.blenderBin = opts.blenderBin || process.env.PURPCLAW_BLENDER_BIN || 'blender';
    this.workingDir = opts.workingDir || os.tmpdir();
    this.defaultTimeoutMs = opts.defaultTimeoutMs || 180000; // blender is slow
  }

  _exec(args, opts = {}) {
    const start = Date.now();
    const execOpts = {
      encoding: 'utf8',
      timeout: opts.timeoutMs || this.defaultTimeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: opts.cwd || this.workingDir,
    };
    // On Windows, execFileSync with shell:true and an array of args mangles
    // arguments (e.g. --python "C:\path" loses the quotes). Use cmd /c <bin>
    // <args...> as a single shell string so args stay intact. Also required
    // to resolve .cmd/.bat wrappers on PATH (pure execFileSync can't find them).
    if (process.platform === 'win32') {
      execOpts.shell = true;
      execOpts.command = ['cmd', '/c', this.blenderBin, ...args].map(a => `"${a}"`).join(' ');
    }
    try {
      const out = execOpts.command
        ? execFileSync(execOpts.command, execOpts)
        : execFileSync(this.blenderBin, args, execOpts);
      return {
        ok: true,
        stdout: out || '',
        stderr: '',
        exitCode: 0,
        durationMs: Date.now() - start,
      };
    } catch (e) {
      return {
        ok: false,
        stdout: (e.stdout || '').toString(),
        stderr: (e.stderr || '').toString(),
        exitCode: e.status != null ? e.status : 1,
        error: e.message,
        durationMs: Date.now() - start,
      };
    }
  }

  _resolveArgPath(value, label) {
    if (value == null) {
      throw new Error(`Missing required arg: ${label}`);
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`Arg ${label} must be a non-empty string`);
    }
    return path.resolve(this.workingDir, value);
  }

  async identify(ctx) {
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
      blenderBin: this.blenderBin,
    };
  }

  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'blender.info',     actions: ['run'], mutating: false },
        { id: 'blender.probe',    actions: ['run'], mutating: false },
        { id: 'blender.render',   actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'blender.thumbnail',actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'blender.script',   actions: ['run'], mutating: true,  destructiveActions: [] },
      ],
    };
  }

  async health(ctx) {
    const start = Date.now();
    const problems = [];
    let version = null;

    const r = this._exec(['--version'], { timeoutMs: 10000 });
    if (!r.ok) {
      problems.push({
        code: 'BLENDER_NOT_FOUND',
        message: `blender binary not found or failed: ${this.blenderBin} (${r.error || 'exit ' + r.exitCode})`,
        severity: 'error',
      });
    } else {
      // Output format: "Blender 4.0.0\n..."
      const m = r.stdout.match(/Blender\s+(\d+\.\d+\.\d+)/);
      if (m) version = m[1];
    }

    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: r.ok,
      version: version || this.version,
      capabilityCount: 5,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    const issues = [];
    const cap = operation.capability;
    const args = operation.args || {};

    if (cap === 'blender.render' || cap === 'blender.thumbnail') {
      if (!args.scene) {
        issues.push('Missing required arg: scene (path to .blend file)');
      } else {
        const abs = this._resolveArgPath(args.scene, 'scene');
        if (!fs.existsSync(abs)) {
          issues.push(`Scene file does not exist: ${abs}`);
        }
      }
      if (!args.output) {
        issues.push('Missing required arg: output');
      }
    }

    if (cap === 'blender.thumbnail') {
      if (args.frame == null) {
        issues.push('Missing required arg: frame (integer frame number)');
      } else if (!Number.isInteger(Number(args.frame))) {
        issues.push('Arg frame must be an integer');
      }
    }

    if (cap === 'blender.script') {
      if (!args.script) {
        issues.push('Missing required arg: script (path to .py file)');
      } else {
        const abs = this._resolveArgPath(args.script, 'script');
        if (!fs.existsSync(abs)) {
          issues.push(`Script file does not exist: ${abs}`);
        }
      }
    }

    return {
      canExecute: issues.length === 0,
      issues,
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(operation, ctx) {
    const cap = operation.capability;
    const args = operation.args || {};
    const startedAt = new Date().toISOString();

    if (cap === 'blender.info')      return this._executeInfo(args, startedAt);
    if (cap === 'blender.probe')     return this._executeProbe(args, startedAt);
    if (cap === 'blender.render')    return this._executeRender(args, startedAt);
    if (cap === 'blender.thumbnail') return this._executeThumbnail(args, startedAt);
    if (cap === 'blender.script')    return this._executeScript(args, startedAt);

    return {
      status: 'FAILURE',
      capability: cap,
      error: `Unknown capability: ${cap}`,
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }

  _executeInfo(args, startedAt) {
    const r = this._exec(['--version'], { timeoutMs: 10000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'blender.info',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    const versionMatch = r.stdout.match(/Blender\s+(\d+\.\d+\.\d+)/);
    const buildDate = r.stdout.match(/build date:\s*([\d\-:T]+)/i);
    const buildHash = r.stdout.match(/build hash:\s*(\S+)/i);
    return {
      status: 'SUCCESS',
      capability: 'blender.info',
      version: versionMatch ? versionMatch[1] : null,
      buildDate: buildDate ? buildDate[1] : null,
      buildHash: buildHash ? buildHash[1] : null,
      raw: r.stdout,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeProbe(args, startedAt) {
    // On Windows, blender's stdout is not capturable via Node's execFileSync
    // piped buffers (always empty with windowsHide:true). Use output redirect to a
    // temp file and parse the JSON from the combined output.
    const code = [
      'import bpy, json, sys',
      'sys.stdout.write(json.dumps({',
      '  "version": bpy.app.version_string,',
      '  "scene": bpy.context.scene.name,',
      '  "objects": [o.name for o in bpy.data.objects],',
      '  "render_engine": bpy.context.scene.render.engine',
      '}))',
    ].join('\n');
    const tmpPy = path.join(this.workingDir, `purpclaw-probe-${Date.now()}.py`);
    const tmpOut = path.join(this.workingDir, `purpclaw-probe-out-${Date.now()}.txt`);
    fs.writeFileSync(tmpPy, code, 'utf8');

    let raw = '';
    let exitCode = 0;

    if (process.platform === 'win32') {
      // Build: cmd /c "blender <args> > tmpOut 2>&1"
      // Must use outer cmd /c "..." string so shell redirection is parsed
      const blenderArgs = ['--background', '--factory-startup', '--python', tmpPy].join(' ');
      const innerCmd = `${this.blenderBin} ${blenderArgs} > "${tmpOut}" 2>&1`;
      const cmdStr = `cmd /c "${innerCmd}"`;
      try {
        execFileSync(cmdStr, {
          encoding: 'utf8', timeout: 60000,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true, cwd: this.workingDir, shell: true,
        });
      } catch (e) {
        exitCode = e.status != null ? e.status : 1;
      }
      try {
        raw = fs.readFileSync(tmpOut, 'utf8');
      } catch { /* empty */ }
    } else {
      const r = this._exec(['--background', '--factory-startup', '--python', tmpPy], { timeoutMs: 60000 });
      exitCode = r.exitCode;
      raw = r.stdout;
    }

    try { fs.unlinkSync(tmpPy); } catch { /* best-effort */ }
    try { fs.unlinkSync(tmpOut); } catch { /* best-effort */ }

    if (exitCode !== 0) {
      return {
        status: 'FAILURE',
        capability: 'blender.probe',
        error: `exit ${exitCode}`,
        exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: 0,
      };
    }

    // Extract JSON from the file: JSON appears between first { and last }
    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    const jsonStr = firstBrace >= 0 && lastBrace > firstBrace
      ? raw.slice(firstBrace, lastBrace + 1)
      : '';

    let parsed = null;
    try { parsed = JSON.parse(jsonStr); } catch { /* leave null */ }
    return {
      status: 'SUCCESS',
      capability: 'blender.probe',
      parsed,
      raw: jsonStr,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: 0,
    };
  }

  _executeRender(args, startedAt) {
    const scene = this._resolveArgPath(args.scene, 'scene');
    const output = this._resolveArgPath(args.output, 'output');
    const format = args.format || 'PNG';
    const frameStart = args.frameStart != null ? Number(args.frameStart) : 1;
    const frameEnd = args.frameEnd != null ? Number(args.frameEnd) : 1;
    const r = this._exec([
      '--background', scene,
      '--render-output', output,
      '--render-format', format,
      '--frame-start', String(frameStart),
      '--frame-end', String(frameEnd),
    ], { timeoutMs: 300000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'blender.render',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'blender.render',
      scene,
      output,
      format,
      frameStart,
      frameEnd,
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeThumbnail(args, startedAt) {
    const scene = this._resolveArgPath(args.scene, 'scene');
    const output = this._resolveArgPath(args.output, 'output');
    const frame = Number(args.frame);
    const r = this._exec([
      '--background', scene,
      '--render-output', output,
      '--render-format', 'PNG',
      '--frame-start', String(frame),
      '--frame-end', String(frame),
    ], { timeoutMs: 300000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'blender.thumbnail',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'blender.thumbnail',
      scene,
      output,
      frame,
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeScript(args, startedAt) {
    const script = this._resolveArgPath(args.script, 'script');
    const r = this._exec([
      '--background', '--factory-startup',
      '--python', script,
    ], { timeoutMs: 600000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'blender.script',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'blender.script',
      script,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  async verify(operation, result, ctx) {
    if (result.status !== 'SUCCESS') {
      return {
        passed: false,
        reason: result.error || 'execute reported non-success',
        verifiedAt: new Date().toISOString(),
      };
    }
    if (result.output && !fs.existsSync(result.output)) {
      return {
        passed: false,
        reason: `Declared output does not exist on disk: ${result.output}`,
        verifiedAt: new Date().toISOString(),
      };
    }
    if (result.output && result.outputSize === 0) {
      return {
        passed: false,
        reason: `Output exists but is empty: ${result.output}`,
        verifiedAt: new Date().toISOString(),
      };
    }
    return {
      passed: true,
      verifiedAt: new Date().toISOString(),
    };
  }

  async recover(failure, ctx) {
    return {
      recovered: false,
      reason: 'blender operations are not auto-recoverable; re-run with corrected args',
      attemptedAt: new Date().toISOString(),
    };
  }

  async snapshot(ctx) {
    return {
      id: `snap-blender-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      driverId: this.id,
      createdAt: new Date().toISOString(),
      restorable: false,
      note: 'blender is stateless; no snapshot required',
    };
  }

  async restore(snapshot, ctx) {
    return { restored: false, reason: 'blender is stateless' };
  }

  async shutdown(ctx) {
    return { shutdown: true, driverId: this.id, closedAt: new Date().toISOString() };
  }
}

module.exports = BlenderDriver;
module.exports.BlenderDriver = BlenderDriver;
module.exports.default = BlenderDriver;
