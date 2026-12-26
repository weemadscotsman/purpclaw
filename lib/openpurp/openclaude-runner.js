// OpenPurp — OpenClaudeRunner (Phase B)
// Implements the canonical runner interface from OPENPURP_EXECUTION_MODE_SPEC.md §6.
// Contract facts come from docs/OPENPURP_PHASE_A_CLI_CONTRACT.md (live-proven only).
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

const OOM_PATTERNS = [/Ineffective mark-compacts near heap limit/i, /JavaScript heap out of memory/i];
const MEMORY_WARNING_MB = 2048;
const MEMORY_CRITICAL_MB = 4096;
const MEMORY_KILL_MB = 6144;

// Phase F RSS supervision: poll the child's working set while RUNNING.
// Tiers: >=WARNING -> memoryWarning event; >=CRITICAL -> memoryCritical;
// >=KILL -> taskkill /T /F the tree, status FAILED + RUNNER_OOM.
function sampleRssMb(pid) {
  return new Promise((resolve) => {
    const p = spawn('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { shell: true });
    let out = '';
    p.stdout.on('data', c => out += c);
    p.on('close', () => {
      // CSV row: "name","pid",...,"123,456 K"
      const m = out.match(/"([\d,.]+)\s*K"/i);
      resolve(m ? parseInt(m[1].replace(/[.,]/g, ''), 10) / 1024 : null);
    });
    p.on('error', () => resolve(null));
  });
}

function startMemoryWatch(rec, pushEvent) {
  const timer = setInterval(async () => {
    if (!rec._proc || ['COMPLETE', 'FAILED', 'CANCELLED'].includes(rec.status)) {
      clearInterval(timer);
      return;
    }
    const rssMb = await sampleRssMb(rec.pid);
    if (rssMb == null) return;
    rec.rssMb = rssMb;
    if (rssMb >= MEMORY_KILL_MB) {
      pushEvent('MEMORY_KILL', { rssMb });
      try { spawn('taskkill', ['/PID', String(rec.pid), '/T', '/F'], { windowsHide: true }); } catch {}
      rec.failure = { code: 'RUNNER_OOM', evidence: 'RSS ' + Math.round(rssMb) + 'MB >= KILL ' + MEMORY_KILL_MB + 'MB' };
      rec.status = 'FAILED';
      clearInterval(timer);
      if (rec.onDone) rec.onDone(rec);
    } else if (rssMb >= MEMORY_CRITICAL_MB) {
      pushEvent('MEMORY_CRITICAL', { rssMb });
    } else if (rssMb >= MEMORY_WARNING_MB) {
      pushEvent('MEMORY_WARNING', { rssMb });
    }
  }, 5000);
  rec._memTimer = timer;
}

function discover() {
  return new Promise((resolve) => {
    const probe = spawn('where', ['openclaude'], { shell: true });
    let out = '';
    probe.stdout.on('data', c => out += c);
    probe.on('close', (code) => {
      const lines = String(out).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      // Windows npm shims: where returns extensionless path; spawn needs .cmd
      const exePath = (code === 0 && lines.length)
        ? (lines.find(l => /\.(cmd|exe|bat)$/i.test(l)) || (lines[0] + '.cmd'))
        : null;
      if (!exePath) return resolve({ available: false, reason: 'RUNNER_NOT_INSTALLED' });
      // Node ≥20 EINVALs when spawning .cmd without a shell — npm shims need it.
      const vp = spawn(exePath, ['--version'], { shell: /\.cmd$/i.test(exePath) });
      let vout = '', verr = '';
      vp.stdout.on('data', c => vout += c);
      vp.stderr.on('data', c => verr += c);
      vp.on('close', (vc) => {
        resolve({
          available: vc === 0,
          executable: exePath,
          version: vc === 0 ? String(vout || verr).trim() : null,
          reason: vc === 0 ? null : 'RUNNER_UNHEALTHY',
        });
      });
      vp.on('error', () => resolve({ available: false, executable: exePath, reason: 'RUNNER_UNHEALTHY' }));
    });
    probe.on('error', () => resolve({ available: false, reason: 'RUNNER_NOT_INSTALLED' }));
  });
}

// start(jobEnvelope) -> run record. Envelope per spec §11.
// Returns { runId, pid, state } ; events stream via record.events (EventEmitter-ish array push).
function start(env) {
  const runId = env.runId || ('op-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  const workspace = env.workspace;
  if (!workspace || !fs.existsSync(workspace)) {
    return { runId, state: 'FAILED', failure: { code: 'WORKSPACE_INVALID', detail: String(workspace) } };
  }
  const traceDir = env.traceDir || path.join(os.tmpdir(), 'openpurp-runs');
  fs.mkdirSync(traceDir, { recursive: true });
  const stdoutPath = path.join(traceDir, runId + '.stdout.ndjson');
  const stderrPath = path.join(traceDir, runId + '.stderr.log');
  const stdoutStream = fs.createWriteStream(stdoutPath);
  const stderrStream = fs.createWriteStream(stderrPath);

  // A8 law: comma-separated list values; prompt is final positional.
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  const routing = env.routing || {};
  if (routing.model) args.push('--model', routing.model);
  if (env.permissionMode) args.push('--permission-mode', env.permissionMode);
  if (Array.isArray(env.allowedTools) && env.allowedTools.length) args.push('--allowedTools', env.allowedTools.join(','));
  if (Array.isArray(env.disallowedTools) && env.disallowedTools.length) args.push('--disallowedTools', env.disallowedTools.join(','));

  const rec = {
    runId,
    requestedRunner: 'openclaude',
    servedRunner: 'openclaude',
    requestedModel: routing.model || null,
    servedModel: 'UNKNOWN',
    executionMode: 'openpurp',
    workspace,
    status: 'STARTING',
    startedAt: new Date().toISOString(),
    pid: null,
    exitCode: null,
    events: [],
    eventCounts: {},
    toolCalls: 0,
    filesChanged: [],
    finalText: null,
    resultEnvelope: null,
    failure: null,
    tracePaths: { stdout: stdoutPath, stderr: stderrPath },
    _proc: null,
  };

  const pushEvent = (type, data) => {
    const bounded = JSON.stringify(data).slice(0, 4000); // §18 bounded buffers
    rec.events.push({ type, at: Date.now(), data: bounded.length < 4000 ? data : { raw: bounded } });
    if (rec.events.length > 500) rec.events.splice(0, rec.events.length - 500);
    rec.eventCounts[type] = (rec.eventCounts[type] || 0) + 1;
  };

  try {
    // SECURITY LAW (spec §34 / contract A8+addendum): goal travels via STDIN,
    // never argv — the .cmd shim space-concatenates argv under shell:true and
    // shreds multi-word goals. Node >=20 also EINVALs bare .cmd spawns.
    const exe = discoveredExecutable();
    const proc = spawn(exe, args, {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: /\.(cmd|bat)$/i.test(exe),
    });
    proc.stdin.write(String(env.goal || ''));
    proc.stdin.end();
    rec._proc = proc;
    rec.pid = proc.pid;
    rec.status = 'RUNNING';
    pushEvent('RUN_STARTED', { pid: proc.pid, args: args });
    startMemoryWatch(rec, pushEvent); // §26 RSS supervision tiers

    let stderrTail = '';
    proc.stdout.on('data', (chunk) => {
      stdoutStream.write(chunk);
      // NDJSON line-parse (A5)
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        let j = null;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'system' && j.subtype === 'init') {
          rec.sessionId = j.session_id;
          pushEvent('RUN_STARTED_DETAIL', { session_id: j.session_id, tools: (j.tools || []).length });
        } else if (j.type === 'assistant') {
          for (const block of (j.message && j.message.content) || []) {
            if (block.type === 'tool_use') {
              rec.toolCalls++;
              pushEvent('TOOL_CALL', { tool: block.name, inputPreview: JSON.stringify(block.input).slice(0, 300), id: block.id });
            } else if (block.type === 'text') {
              pushEvent('PROGRESS_TEXT', { text: String(block.text || '').slice(0, 300) });
            }
          }
        } else if (j.type === 'user') {
          for (const block of (j.message && j.message.content) || []) {
            if (block && block.type === 'tool_result') pushEvent('TOOL_RESULT', { id: block.tool_use_id, isError: !!block.is_error });
          }
        } else if (j.type === 'result') {
          rec.resultEnvelope = j;
          rec.finalText = j.result || null;
          rec.servedModel = Object.keys(j.modelUsage || {})[0] || 'UNKNOWN';
          rec.status = j.is_error ? 'FAILED' : 'COMPLETE';
          pushEvent(j.is_error ? 'ERROR' : 'FINAL', { result: String(j.result || '').slice(0, 2000), subtype: j.subtype });
        } else {
          pushEvent('RAW', { line: line.slice(0, 400) }); // unknown stays raw (§9)
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrStream.write(chunk);
      stderrTail = (stderrTail + chunk).slice(-8000);
      if (OOM_PATTERNS.some(p => p.test(String(chunk)))) {
        rec.failure = { code: 'RUNNER_OOM', evidence: 'stderr pattern match' };
        rec.status = 'FAILED';
        pushEvent('ERROR', { code: 'RUNNER_OOM' });
      }
    });

    proc.on('close', (code) => {
      rec.exitCode = code;
      stdoutStream.end(); stderrStream.end();
      const oom = OOM_PATTERNS.some(p => p.test(stderrTail));
      if (!rec.resultEnvelope) {
        rec.status = 'FAILED';
        rec.failure = rec.failure || (oom ? { code: 'RUNNER_OOM' }
          : code === 127 ? { code: 'RUNNER_START_FAILED', evidence: 'exit 127 assertion crash (A7)' }
          : { code: code === 0 ? 'OUTPUT_PARSE_FAILED' : 'RUNNER_EXITED', evidence: 'exit=' + code });
        pushEvent('RUN_FAILED', rec.failure);
      } else {
        pushEvent('RUN_COMPLETE', { status: rec.status });
      }
      rec.finishedAt = new Date().toISOString();
      rec._proc = null;
      if (rec.onDone) rec.onDone(rec);
    });

    proc.on('error', (err) => {
      rec.status = 'FAILED';
      rec.failure = { code: 'RUNNER_START_FAILED', evidence: err.message };
    });
  } catch (e) {
    rec.status = 'FAILED';
    rec.failure = { code: 'RUNNER_START_FAILED', evidence: e.message };
  }

  return rec;
}

let _disco = null;
function discoveredExecutable() {
  return (_disco && _disco.executable) || 'openclaude';
}

async function health() {
  _disco = await discover();
  return _disco;
}

function cancel(rec) {
  if (rec && rec._proc && rec._proc.pid) {
    try { process.kill(rec._proc.pid); } catch {}
    rec.status = 'CANCELLED';
    return true;
  }
  return false;
}

module.exports = { discover, health, start, cancel, MEMORY_WARNING_MB, MEMORY_CRITICAL_MB, MEMORY_KILL_MB };
