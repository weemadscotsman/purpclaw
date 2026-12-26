'use strict';

/**
 * lib/tirith.js — Pre-exec security scanner wrapper
 *
 * Ports Hermes tools/tirith_security.py (871 lines)
 *
 * Runs the `tirith` binary as a subprocess to scan commands for
 * content-level threats: homograph URLs, pipe-to-interpreter, terminal
 * injection, encoded payloads, suspicious patterns.
 *
 * Exit code: 0=allow, 1=block, 2=warn
 * JSON stdout enriches findings but never overrides verdict.
 * Operational failures (spawn error, timeout) respect fail_open config.
 *
 * Auto-install: downloads tirith from GitHub releases if not found.
 */

const { spawn } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');
const https = require('https');
const http  = require('http');
const zlib  = require('zlib');

const PURP_DIR = process.env.PURP_DIR || path.join(os.homedir(), '.purpclaw');
const TIRITH_BIN = path.join(PURP_DIR, 'bin', 'tirith');

// ── Config ───────────────────────────────────────────────────────────────────

const DEFAULTS = {
  tirith_enabled:  true,
  tirith_path:     'tirith',
  tirith_timeout:  5000,   // ms
  tirith_fail_open: true,   // allow on scanner failure
};

function loadConfig() {
  const cfg = {};
  // Env overrides
  if (process.env.TIRITH_ENABLED !== undefined)
    cfg.tirith_enabled = process.env.TIRITH_ENABLED !== 'false';
  if (process.env.TIRITH_BIN)
    cfg.tirith_path = process.env.TIRITH_BIN;
  if (process.env.TIRITH_TIMEOUT !== undefined)
    cfg.tirith_timeout = parseInt(process.env.TIRITH_TIMEOUT, 10) || 5000;
  if (process.env.TIRITH_FAIL_OPEN !== undefined)
    cfg.tirith_fail_open = process.env.TIRITH_FAIL_OPEN !== 'false';
  return { ...DEFAULTS, ...cfg };
}

// ── Path Resolution ─────────────────────────────────────────────────────────

let _resolvedPath = null;
let _installFailed = false;
let _installFailureReason = '';
const _installLock = [];

function resolveTirithPath(cfg) {
  if (_installFailed) return null;
  if (_resolvedPath !== null) return _resolvedPath;

  // Try configured path first
  const configured = cfg.tirith_path;
  if (configured && fs.existsSync(configured) && isExecutable(configured)) {
    _resolvedPath = configured;
    return _resolvedPath;
  }

  // Try PATH
  const fromPath = findInPath(configured);
  if (fromPath) {
    _resolvedPath = fromPath;
    return _resolvedPath;
  }

  // Try PURP_DIR/bin
  const localBin = TIRITH_BIN;
  if (fs.existsSync(localBin) && isExecutable(localBin)) {
    _resolvedPath = localBin;
    return _resolvedPath;
  }

  // Try auto-install
  if (cfg.tirith_enabled) {
    triggerAutoInstall();
  }

  return _resolvedPath;
}

function isExecutable(p) {
  try {
    const stat = fs.statSync(p);
    return !stat.isDirectory();
  } catch { return false; }
}

function findInPath(name) {
  const PATH = process.env.PATH || '';
  const delim = process.platform === 'win32' ? ';' : ':';
  for (const dir of PATH.split(delim)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try {
      if (fs.existsSync(full) && !fs.statSync(full).isDirectory()) return full;
    } catch {}
    // Windows: try .exe
    if (process.platform === 'win32') {
      try {
        const exe = full + '.exe';
        if (fs.existsSync(exe)) return exe;
      } catch {}
    }
  }
  return null;
}

// ── Auto-Install ────────────────────────────────────────────────────────────

const REPO = 'sheeki03/tirith';

function triggerAutoInstall() {
  if (_installLock.includes(true)) return; // already installing
  _installLock.push(true);

  doAutoInstall().then(() => {
    _installLock.pop();
  }).catch(err => {
    _installFailed = true;
    _installFailureReason = err.message;
    _installLock.pop();
  });
}

async function doAutoInstall() {
  const binDir = path.dirname(TIRITH_BIN);
  if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });

  // Fetch latest release tag
  const tag = await fetchLatestTag(REPO);
  const osMap = { win32: 'windows-amd64', darwin: 'darwin-amd64', linux: 'linux-amd64' };
  const platform = osMap[process.platform] || 'linux-amd64';
  const ext = process.platform === 'win32' ? '.zip' : '.tar.gz';
  const filename = `tirith-${platform}${ext}`;
  const url = `https://github.com/${REPO}/releases/download/${tag}/${filename}`;
  const destZip = path.join(binDir, filename);
  const destBin = TIRITH_BIN + (process.platform === 'win32' ? '.exe' : '');

  // Download
  await downloadFile(url, destZip);

  // Extract
  if (process.platform === 'win32') {
    await extractZip(destZip, binDir);
  } else {
    await extractTarGz(destZip, binDir);
  }

  // Make executable (Unix)
  if (process.platform !== 'win32') {
    fs.chmodSync(destBin, 0o755);
  }

  _resolvedPath = destBin;
}

async function fetchLatestTag(repo) {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const body = await httpsGet(url);
  const parsed = JSON.parse(body);
  return parsed.tag_name;
}

async function httpsGet(url) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const req = protocol.get(url, { headers: { 'User-Agent': 'purpclaw-tirith' } }, res => {
      if (res.statusCode === 302 || res.statusCode === 301) {
        httpsGet(res.headers.location).then(resolve).catch(reject);
        return;
      }
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

async function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const req = protocol.get(url, { headers: { 'User-Agent': 'purpclaw-tirith' } }, res => {
      if (res.statusCode >= 400) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const stream = fs.createWriteStream(dest);
      res.pipe(stream);
      stream.on('finish', () => resolve());
      stream.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(); reject(new Error('download timeout')); });
  });
}

async function extractTarGz(zipFile, destDir) {
  const { execSync } = require('child_process');
  try { execSync(`tar -xzf "${zipFile}" -C "${destDir}"`); }
  catch (e) { throw new Error(`tar extraction failed: ${e.message}`); }
  finally { try { fs.unlinkSync(zipFile); } catch {} }
}

async function extractZip(zipFile, destDir) {
  const { execSync } = require('child_process');
  try { execSync(`powershell -Command "Expand-Archive -Path '${zipFile}' -DestinationPath '${destDir}' -Force"`); }
  catch (e) { throw new Error(`zip extraction failed: ${e.message}`); }
  finally { try { fs.unlinkSync(zipFile); } catch {} }
}

// ── Core Scanner ─────────────────────────────────────────────────────────────

/**
 * Scan a command string for security threats.
 * @param {string} command - the command to scan
 * @param {object} opts - { timeout?, fail_open? }
 * @returns {Promise<{verdict: 'allow'|'block'|'warn', findings: object[], summary: string}>}
 */
async function scan(command, opts = {}) {
  const cfg = loadConfig();

  if (!cfg.tirith_enabled) {
    return { verdict: 'allow', findings: [], summary: 'tirith disabled' };
  }

  const tirithPath = resolveTirithPath(cfg);
  if (!tirithPath) {
    if (cfg.tirith_fail_open) {
      return { verdict: 'allow', findings: [], summary: 'tirith not found (fail_open=true)' };
    }
    return { verdict: 'block', findings: [], summary: 'tirith not found (fail_open=false)' };
  }

  const timeout = opts.timeout ?? cfg.tirith_timeout;
  const failOpen = opts.fail_open ?? cfg.tirith_fail_open;

  return new Promise((resolve) => {
    const child = spawn(tirithPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      if (failOpen) {
        resolve({ verdict: 'allow', findings: [], summary: 'timeout (fail_open=true)' });
      } else {
        resolve({ verdict: 'block', findings: [], summary: 'timeout (fail_open=false)' });
      }
    }, timeout);

    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    child.on('close', code => {
      clearTimeout(timer);
      if (killed) return;

      // Parse JSON from stdout
      let findings = [];
      let summary = '';

      try {
        const parsed = JSON.parse(stdout.trim());
        findings = parsed.findings || [];
        summary  = parsed.summary || '';
      } catch {
        summary = stdout.trim() || stderr.trim() || `exit ${code}`;
      }

      let verdict;
      if (code === 0) verdict = 'allow';
      else if (code === 1) verdict = 'block';
      else if (code === 2) verdict = 'warn';
      else {
        // Unknown exit code — operational failure
        verdict = failOpen ? 'allow' : 'block';
        summary = summary || `unknown exit ${code} (fail_open=${failOpen})`;
      }

      resolve({ verdict, findings, summary, exitCode: code });
    });

    child.on('error', err => {
      clearTimeout(timer);
      if (failOpen) {
        resolve({ verdict: 'allow', findings: [], summary: `spawn error (fail_open=true): ${err.message}` });
      } else {
        resolve({ verdict: 'block', findings: [], summary: `spawn error (fail_open=false): ${err.message}` });
      }
    });

    // Write command to stdin
    child.stdin.write(command);
    child.stdin.end();
  });
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function cliScan(args) {
  const cfg = loadConfig();
  const command = args.join(' ') || process.stdin.read() || '';
  if (!command) {
    console.log('Usage: tirith scan <command>');
    return;
  }
  const result = await scan(command);
  const icon = result.verdict === 'allow' ? '✅' : result.verdict === 'warn' ? '⚠️' : '🚫';
  console.log(`\n${icon} ${result.verdict.toUpperCase()}: ${result.summary}`);
  if (result.findings && result.findings.length > 0) {
    console.log(`\nFindings (${result.findings.length}):`);
    for (const f of result.findings) {
      console.log(`  [${f.severity || 'info'}] ${f.message || f.rule || JSON.stringify(f)}`);
    }
  }
  console.log('');
  process.exit(result.verdict === 'block' ? 1 : 0);
}

// ── Pre-exec hook ────────────────────────────────────────────────────────────

/**
 * Called before executing a shell command.
 * Returns { allowed: boolean, reason: string }
 */
async function preExecCheck(command) {
  const result = await scan(command);
  return {
    allowed: result.verdict !== 'block',
    verdict: result.verdict,
    reason:  result.summary,
    findings: result.findings,
  };
}

module.exports = {
  scan,
  preExecCheck,
  cliScan,
  loadConfig,
  resolveTirithPath,
};
