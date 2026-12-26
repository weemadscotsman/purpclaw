'use strict';

/**
 * lib/control/drivers/ffmpeg.js
 * ══════════════════════════════════════════════════════════════
 * Native FFmpeg driver — wraps ffmpeg + ffprobe as a PurpClawDriver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md, this driver implements the
 * PurpClawDriver contract (identify, capabilities, health, preflight,
 * execute, verify, recover, snapshot, restore, shutdown) and exposes
 * 6 capabilities for media processing.
 *
 * Capabilities:
 *   ffmpeg.probe          → ffprobe -v error -print_format json -show_format -show_streams <input>
 *   ffmpeg.transcode      → ffmpeg -i <in> -c:v <vcodec> -c:a <acodec> <out>
 *   ffmpeg.extract-audio  → ffmpeg -i <in> -vn -c:a <acodec> <out>
 *   ffmpeg.thumbnail      → ffmpeg -ss <ts> -i <in> -frames:v 1 <out>
 *   ffmpeg.trim           → ffmpeg -ss <start> -to <end> -i <in> -c copy <out>
 *   ffmpeg.concat         → ffmpeg -f concat -safe 0 -i <list.txt> -c copy <out>
 *
 * Mutating: all `execute` operations write to disk (output paths)
 * Destructive: none — ffmpeg is read-only on inputs
 * MCP ranking: never (per PURPCLAW_INTEGRATION_MANIFEST.md §0)
 */

const { execFileSync, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { BaseDriver } = require('../sdk/driver');

class FfmpegDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'ffmpeg_native',
      application: 'ffmpeg',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.ffmpegBin = opts.ffmpegBin || process.env.PURPCLAW_FFMPEG_BIN || 'C:\\ffmpeg-btbn\\ffmpeg-master-latest-win64-gpl\\bin\\ffmpeg.exe';
    this.ffprobeBin = opts.ffprobeBin || process.env.PURPCLAW_FFPROBE_BIN || 'C:\\ffmpeg-btbn\\ffmpeg-master-latest-win64-gpl\\bin\\ffprobe.exe';
    this.workingDir = opts.workingDir || os.tmpdir();
    this.defaultTimeoutMs = opts.defaultTimeoutMs || 60000;
  }

  // ── internal: exec helper with timing ─────────────────────────────────
  _exec(bin, args, opts = {}) {
    const start = Date.now();
    try {
      const out = execFileSync(bin, args, {
        encoding: 'utf8',
        timeout: opts.timeoutMs || this.defaultTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      return {
        ok: true,
        stdout: out || '',
        stderr: '',
        exitCode: 0,
        durationMs: Date.now() - start,
      };
    } catch (e) {
      // execFileSync throws on non-zero exit. Capture whatever was emitted.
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

  // ── internal: resolve + validate a path arg is non-empty ──────────────
  _resolveArgPath(value, label) {
    if (value == null) {
      throw new Error(`Missing required arg: ${label}`);
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`Arg ${label} must be a non-empty string`);
    }
    return path.resolve(this.workingDir, value);
  }

  // ── identify ──────────────────────────────────────────────────────────
  async identify(ctx) {
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
      ffmpegBin: this.ffmpegBin,
      ffprobeBin: this.ffprobeBin,
    };
  }

  // ── capabilities ──────────────────────────────────────────────────────
  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'ffmpeg.probe',         actions: ['run'], mutating: false },
        { id: 'ffmpeg.transcode',     actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'ffmpeg.extract-audio', actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'ffmpeg.thumbnail',     actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'ffmpeg.trim',          actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'ffmpeg.concat',        actions: ['run'], mutating: true,  destructiveActions: [] },
      ],
    };
  }

  // ── health ────────────────────────────────────────────────────────────
  async health(ctx) {
    const start = Date.now();
    const problems = [];
    let version = null;

    const r = this._exec(this.ffmpegBin, ['-version'], { timeoutMs: 10000 });
    if (!r.ok) {
      problems.push({
        code: 'FFMPEG_NOT_FOUND',
        message: `ffmpeg binary not found or failed: ${this.ffmpegBin} (${r.error || 'exit ' + r.exitCode})`,
        severity: 'error',
      });
    } else {
      const m = r.stdout.match(/ffmpeg version (\S+)/);
      if (m) version = m[1];
    }

    // Probe binary also reachable?
    const pr = this._exec(this.ffprobeBin, ['-version'], { timeoutMs: 5000 });
    if (!pr.ok) {
      problems.push({
        code: 'FFPROBE_NOT_FOUND',
        message: `ffprobe binary not found: ${this.ffprobeBin}`,
        severity: 'warn',
      });
    }

    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: r.ok,
      version: version || this.version,
      capabilityCount: 6,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  // ── preflight ─────────────────────────────────────────────────────────
  async preflight(operation, ctx) {
    const issues = [];
    const cap = operation.capability;

    if (cap === 'ffmpeg.probe' || cap === 'ffmpeg.transcode' ||
        cap === 'ffmpeg.extract-audio' || cap === 'ffmpeg.thumbnail' ||
        cap === 'ffmpeg.trim') {
      if (!operation.args || !operation.args.input) {
        issues.push('Missing required arg: input');
      } else {
        const abs = this._resolveArgPath(operation.args.input, 'input');
        if (!fs.existsSync(abs)) {
          issues.push(`Input file does not exist: ${abs}`);
        }
      }
    }

    if (cap === 'ffmpeg.transcode' || cap === 'ffmpeg.extract-audio' ||
        cap === 'ffmpeg.thumbnail' || cap === 'ffmpeg.trim' ||
        cap === 'ffmpeg.concat') {
      if (!operation.args || !operation.args.output) {
        issues.push('Missing required arg: output');
      }
    }

    if (cap === 'ffmpeg.thumbnail') {
      if (!operation.args || operation.args.timestamp == null) {
        issues.push('Missing required arg: timestamp (seconds)');
      } else if (isNaN(Number(operation.args.timestamp))) {
        issues.push('Arg timestamp must be a number (seconds)');
      }
    }

    if (cap === 'ffmpeg.trim') {
      if (!operation.args || operation.args.start == null || operation.args.end == null) {
        issues.push('Missing required args: start, end (seconds)');
      }
    }

    if (cap === 'ffmpeg.concat') {
      if (!operation.args || !operation.args.list) {
        issues.push('Missing required arg: list (path to concat list file)');
      } else {
        const abs = this._resolveArgPath(operation.args.list, 'list');
        if (!fs.existsSync(abs)) {
          issues.push(`Concat list file does not exist: ${abs}`);
        }
      }
    }

    return {
      canExecute: issues.length === 0,
      issues,
      checkedAt: new Date().toISOString(),
    };
  }

  // ── execute ───────────────────────────────────────────────────────────
  async execute(operation, ctx) {
    const cap = operation.capability;
    const args = operation.args || {};
    const startedAt = new Date().toISOString();

    if (cap === 'ffmpeg.probe') {
      return this._executeProbe(args, startedAt);
    }
    if (cap === 'ffmpeg.transcode') {
      return this._executeTranscode(args, startedAt);
    }
    if (cap === 'ffmpeg.extract-audio') {
      return this._executeExtractAudio(args, startedAt);
    }
    if (cap === 'ffmpeg.thumbnail') {
      return this._executeThumbnail(args, startedAt);
    }
    if (cap === 'ffmpeg.trim') {
      return this._executeTrim(args, startedAt);
    }
    if (cap === 'ffmpeg.concat') {
      return this._executeConcat(args, startedAt);
    }

    return {
      status: 'FAILURE',
      capability: cap,
      error: `Unknown capability: ${cap}`,
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }

  // ── capability implementations ────────────────────────────────────────
  _executeProbe(args, startedAt) {
    const input = this._resolveArgPath(args.input, 'input');

    // First try ffprobe (clean JSON output, preferred when available).
    const probeCheck = this._exec(this.ffprobeBin, ['-version'], { timeoutMs: 5000 });
    if (probeCheck.ok) {
      const r = this._exec(this.ffprobeBin, [
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        input,
      ]);
      if (!r.ok) {
        return {
          status: 'FAILURE',
          capability: 'ffmpeg.probe',
          error: r.stderr || r.error,
          exitCode: r.exitCode,
          startedAt,
          completedAt: new Date().toISOString(),
          durationMs: r.durationMs,
        };
      }
      let parsed = null;
      try { parsed = JSON.parse(r.stdout); } catch { /* leave null */ }
      return {
        status: 'SUCCESS',
        capability: 'ffmpeg.probe',
        input,
        probeSource: 'ffprobe',
        raw: r.stdout,
        parsed,
        exitCode: 0,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }

    // Fallback: parse `ffmpeg -i` stderr (ffprobe not installed).
    // ffmpeg prints Input/output metadata on stderr and exits 1 when no
    // output is given. We capture the stderr text and extract fields.
    const r = this._exec(this.ffmpegBin, ['-i', input], { timeoutMs: 15000 });
    const stderr = r.stderr || r.stdout || '';
    const parsed = this._parseFfmpegStderrProbe(stderr);
    const noStreams = !parsed || parsed.streams.length === 0;
    const noFormat = !parsed || !parsed.format || Object.keys(parsed.format).length === 0;
    if (noStreams && noFormat) {
      return {
        status: 'FAILURE',
        capability: 'ffmpeg.probe',
        error: parsed ? 'ffmpeg stderr did not expose parseable streams or format' : (r.error || 'empty probe output'),
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'ffmpeg.probe',
      input,
      probeSource: 'ffmpeg-fallback',
      raw: stderr,
      parsed,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  /**
   * Parse ffmpeg's stderr output (the same data ffprobe shows, but
   * unstructured). Extracts per-stream codec_type/codec_name/width/height
   * for video, sample_rate/channels for audio, and a format block with
   * duration/bitrate/format_name from the trailing "Input #0" block.
   *
   * @param {string} stderr
   * @returns {{streams: object[], format: object}|null}
   */
  _parseFfmpegStderrProbe(stderr) {
    if (!stderr || typeof stderr !== 'string') return null;
    const streams = [];
    const format = {};

    // Per-stream:  "Stream #0:0[0x1](und): Video: h264 (Constrained Baseline) (avc1 / 0x31637661), yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], ..."
    // Also:        "Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp"
    // The track_id `[0xN]` and language `(und)` groups are both optional.
    const streamRe = /Stream\s+#\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*(Audio|Video|Subtitle|Data|Attachment):\s*([^,\n]+)/g;
    let m;
    while ((m = streamRe.exec(stderr)) !== null) {
      const kind = m[1].toLowerCase();
      const tail = m[2];
      const codecMatch = tail.match(/^([\w]+)/);
      const s = { codec_type: kind, codec_name: codecMatch ? codecMatch[1] : null };
      if (kind === 'video') {
        const dim = tail.match(/(\d{2,5})x(\d{2,5})/);
        if (dim) { s.width = parseInt(dim[1], 10); s.height = parseInt(dim[2], 10); }
        const fps = tail.match(/(\d+(?:\.\d+)?)\s*fps/);
        if (fps) s.fps = parseFloat(fps[1]);
        const pix = tail.match(/,\s*([a-z0-9_]+)\s*\[/i) || tail.match(/,\s*([a-z0-9_]+),/);
        if (pix) s.pix_fmt = pix[1];
      } else if (kind === 'audio') {
        const sr = tail.match(/(\d+)\s*Hz/);
        if (sr) s.sample_rate = parseInt(sr[1], 10);
        const ch = tail.match(/(mono|stereo|(\d+)\s*channels?)/i);
        if (ch) s.channels = /mono/i.test(ch[1]) ? 1 : /stereo/i.test(ch[1]) ? 2 : parseInt(ch[2] || '0', 10) || null;
      }
      streams.push(s);
    }

    // Format block: "Duration: 00:00:02.00, start: 0.000000, bitrate: 92 kb/s"
    const dur = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (dur) {
      const hh = parseInt(dur[1], 10), mm = parseInt(dur[2], 10), ss = parseFloat(dur[3]);
      format.duration = (hh * 3600 + mm * 60 + ss).toFixed(3);
    }
    const br = stderr.match(/bitrate:\s*(\d+(?:\.\d+)?)\s*kb\/s/);
    if (br) format.bit_rate = Math.round(parseFloat(br[1]) * 1000);
    const fmt = stderr.match(/Input #0,\s*([^,]+),/);
    if (fmt) format.format_name = fmt[1].trim();

    return { streams, format };
  }

  _executeTranscode(args, startedAt) {
    const input = this._resolveArgPath(args.input, 'input');
    const output = this._resolveArgPath(args.output, 'output');
    const vcodec = args.vcodec || 'libx264';
    const acodec = args.acodec || 'aac';
    const extra = Array.isArray(args.extra) ? args.extra : [];
    const r = this._exec(this.ffmpegBin, [
      '-y', '-i', input,
      '-c:v', vcodec,
      '-c:a', acodec,
      ...extra,
      output,
    ]);
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'ffmpeg.transcode',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'ffmpeg.transcode',
      input,
      output,
      vcodec, acodec,
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeExtractAudio(args, startedAt) {
    const input = this._resolveArgPath(args.input, 'input');
    const output = this._resolveArgPath(args.output, 'output');
    const acodec = args.acodec || 'libmp3lame';
    const r = this._exec(this.ffmpegBin, [
      '-y', '-i', input,
      '-vn',
      '-c:a', acodec,
      output,
    ]);
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'ffmpeg.extract-audio',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'ffmpeg.extract-audio',
      input,
      output,
      acodec,
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeThumbnail(args, startedAt) {
    const input = this._resolveArgPath(args.input, 'input');
    const output = this._resolveArgPath(args.output, 'output');
    const ts = String(args.timestamp);
    const r = this._exec(this.ffmpegBin, [
      '-y', '-ss', ts,
      '-i', input,
      '-frames:v', '1',
      output,
    ]);
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'ffmpeg.thumbnail',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'ffmpeg.thumbnail',
      input,
      output,
      timestamp: Number(ts),
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeTrim(args, startedAt) {
    const input = this._resolveArgPath(args.input, 'input');
    const output = this._resolveArgPath(args.output, 'output');
    const start = String(args.start);
    const end = String(args.end);
    const r = this._exec(this.ffmpegBin, [
      '-y', '-ss', start, '-to', end,
      '-i', input,
      '-c', 'copy',
      output,
    ]);
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'ffmpeg.trim',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'ffmpeg.trim',
      input,
      output,
      start: Number(start),
      end: Number(end),
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeConcat(args, startedAt) {
    const list = this._resolveArgPath(args.list, 'list');
    const output = this._resolveArgPath(args.output, 'output');
    const r = this._exec(this.ffmpegBin, [
      '-y', '-f', 'concat', '-safe', '0',
      '-i', list,
      '-c', 'copy',
      output,
    ]);
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'ffmpeg.concat',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'ffmpeg.concat',
      list,
      output,
      outputSize: fs.existsSync(output) ? fs.statSync(output).size : 0,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  // ── verify ────────────────────────────────────────────────────────────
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

  // ── recover ───────────────────────────────────────────────────────────
  async recover(failure, ctx) {
    return {
      recovered: false,
      reason: 'ffmpeg operations are not auto-recoverable; re-run with corrected args',
      attemptedAt: new Date().toISOString(),
    };
  }

  // ── snapshot ──────────────────────────────────────────────────────────
  async snapshot(ctx) {
    return {
      id: `snap-ffmpeg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      driverId: this.id,
      createdAt: new Date().toISOString(),
      restorable: false,
      note: 'ffmpeg is stateless; no snapshot required',
    };
  }

  async restore(snapshot, ctx) {
    return { restored: false, reason: 'ffmpeg is stateless' };
  }

  async shutdown(ctx) {
    return { shutdown: true, driverId: this.id, closedAt: new Date().toISOString() };
  }
}

module.exports = FfmpegDriver;
module.exports.FfmpegDriver = FfmpegDriver;
module.exports.default = FfmpegDriver;
