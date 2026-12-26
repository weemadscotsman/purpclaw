'use strict';

/**
 * lib/driver-preflight.js
 * ═══════════════════════════════════════════════════════════════════
 * Per-driver preflight checks for the 10 native drivers in
 * `lib/control/drivers/`. Each driver declares its prerequisites
 * (binaries on PATH, environment variables, optional on-disk paths)
 * and the preflight returns a structured report — what is present,
 * what is missing, and what the install hint is.
 *
 * Stolen from the Hermes install flow: preflight is the first step
 * in their `irm ... | iex` one-liner. Same idea, applied to the
 * PurpClaw native-driver catalog.
 *
 * No shelling out to apt/brew. We use `which` via child_process, and
 * probe known on-disk install paths for the heavy drivers (ffmpeg,
 * unreal, blender). For "system" drivers (mcp, node, python, etc.)
 * we resolve via Node's `process.versions` or `execSync('which ...')`.
 *
 * Pure functions; no side effects; the caller decides what to do with
 * the report (print, install, fail).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const HOME = os.homedir();

/**
 * The driver catalog. Each entry says how to probe a driver's
 * readiness. `probe()` returns { ok, detail, installHint? }.
 *
 * The 10 native drivers registered in lib/control/drivers/ are:
 *   blender, ffmpeg, filesystem, git, mcp, node, python, shell,
 *   unreal, websearch
 *
 * For each, the preflight checks what's needed to actually use it.
 */
const DRIVERS = [
  {
    id: 'filesystem',
    surface: 'NATIVE_CLI',
    needs: ['node'],
    probe() {
      return { ok: true, detail: 'in-process — no external binary' };
    },
    installHint: 'No installation needed (pure Node.js)',
  },
  {
    id: 'git',
    surface: 'NATIVE_CLI',
    needs: ['git'],
    probe() {
      return probeOnPath('git', ['--version']);
    },
    installHint: 'Install Git from https://git-scm.com/downloads',
  },
  {
    id: 'node',
    surface: 'NATIVE_CLI',
    needs: ['node'],
    probe() {
      const v = process.versions.node;
      const major = parseInt(v.split('.')[0], 10);
      if (major < 18) {
        return { ok: false, detail: `Node.js ${v} (need 18+)`, installHint: 'Install Node.js 18+ from https://nodejs.org/' };
      }
      return { ok: true, detail: `Node.js ${v}` };
    },
    installHint: 'Install Node.js 18+ from https://nodejs.org/',
  },
  {
    id: 'python',
    surface: 'NATIVE_CLI',
    needs: ['python'],
    probe() {
      // Try multiple python invocations.
      for (const cmd of ['python3.11', 'python3', 'python', 'py -3.11']) {
        try {
          const out = execFileSync(cmd.split(' ')[0], cmd.split(' ').slice(1).concat(['--version']), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
          return { ok: true, detail: `${cmd}: ${out.trim().split('\n')[0]}` };
        } catch { /* try next */ }
      }
      return { ok: false, detail: 'no python on PATH', installHint: 'Install Python 3.11+ from https://python.org/' };
    },
    installHint: 'Install Python 3.11+ from https://python.org/',
  },
  {
    id: 'mcp',
    surface: 'NATIVE_CLI',
    needs: ['node'],
    probe() {
      return { ok: true, detail: 'in-process (last-resort fallback surface)' };
    },
    installHint: 'No installation needed — MCP is the in-process fallback',
  },
  {
    id: 'shell',
    surface: 'NATIVE_CLI',
    needs: [],
    probe() {
      return process.platform === 'win32'
        ? { ok: true, detail: 'cmd.exe (Windows)' }
        : { ok: true, detail: '/bin/sh (POSIX)' };
    },
    installHint: 'No installation needed',
  },
  {
    id: 'ffmpeg',
    surface: 'NATIVE_CLI',
    needs: ['ffmpeg', 'ffprobe'],
    probe() {
      // Try the BtbN install first, then PATH.
      const btbn = path.join('C:\\ffmpeg-btbn', 'ffmpeg-master-latest-win64-gpl', 'bin');
      const candidates = process.platform === 'win32'
        ? [
            path.join(btbn, 'ffmpeg.exe'),
            path.join(btbn, 'ffprobe.exe'),
          ]
        : ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg'];
      const found = candidates.filter((p) => fs.existsSync(p));
      if (found.length >= 2) {
        return { ok: true, detail: `real binaries at ${found.join(', ')}` };
      }
      const onPath = probeOnPath('ffmpeg', ['-version']);
      if (onPath.ok && probeOnPath('ffprobe', ['-version']).ok) {
        return { ok: true, detail: 'ffmpeg + ffprobe on PATH' };
      }
      return {
        ok: false,
        detail: 'no ffmpeg/ffprobe binary found',
        installHint: 'Download BtbN ffmpeg from https://www.gyan.dev/ffmpeg/builds/ and extract to C:\\ffmpeg-btbn',
      };
    },
    installHint: 'Download BtbN ffmpeg build, extract to C:\\ffmpeg-btbn',
  },
  {
    id: 'unreal',
    surface: 'NATIVE_CLI',
    needs: [],
    probe() {
      // Probe standard UE install paths.
      const candidates = [
        'D:\\Epic Games\\UE_5.8\\Engine',
        'C:\\Program Files\\Epic Games\\UE_5.8\\Engine',
        '/Users/Shared/Epic Games/UE_5.8/Engine',
        '/opt/UnrealEngine/Engine',
      ];
      for (const p of candidates) {
        if (fs.existsSync(p) && fs.existsSync(path.join(p, 'Build', 'Build.version'))) {
          let version = 'unknown';
          try {
            const txt = fs.readFileSync(path.join(p, 'Build', 'Build.version'), 'utf8');
            const m = txt.match(/"MajorVersion"\s*:\s*(\d+).*"MinorVersion"\s*:\s*(\d+)/s);
            if (m) version = `${m[1]}.${m[2]}`;
          } catch { /* ignore */ }
          return { ok: true, detail: `UE ${version} at ${p}` };
        }
      }
      return {
        ok: false,
        detail: 'no UE 5.8 install found at standard paths',
        installHint: 'Install Unreal Engine 5.8 from https://www.unrealengine.com/ to D:\\Epic Games\\UE_5.8',
      };
    },
    installHint: 'Install UE 5.8 to D:\\Epic Games\\UE_5.8 (or update probe paths)',
  },
  {
    id: 'websearch',
    surface: 'NATIVE_CLI',
    needs: ['node'],
    probe() {
      // Websearch uses Node's built-in https module; no external binary.
      // Just need network egress to be possible.
      return { ok: true, detail: 'Node https + zlib (Bing scraping, no API keys)' };
    },
    installHint: 'No installation needed — uses Node https',
  },
  {
    id: 'blender',
    surface: 'NATIVE_CLI',
    needs: ['blender'],
    probe() {
      // Blender real-binary download is the long-standing pending item.
      // Standard install paths first, then PATH.
      const candidates = process.platform === 'win32'
        ? [
            'C:\\Program Files\\Blender Foundation\\Blender 4.0\\blender.exe',
            'C:\\Program Files\\Blender Foundation\\Blender 3.6\\blender.exe',
          ]
        : ['/Applications/Blender.app/Contents/MacOS/Blender', '/usr/bin/blender', '/opt/blender/blender'];
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          return { ok: true, detail: `blender at ${p}` };
        }
      }
      const onPath = probeOnPath('blender', ['--version']);
      if (onPath.ok) return { ok: true, detail: 'blender on PATH' };
      return {
        ok: false,
        detail: 'no blender binary found',
        installHint: 'Download Blender 4.0.2 portable from https://download.blender.org/release/Blender4.0/ and add to PATH (400MB)',
      };
    },
    installHint: 'Download Blender 4.0.2 portable (400MB) and extract to PATH',
  },
];

function probeOnPath(bin, args = ['--version']) {
  try {
    // Use shell:true on Windows so execFileSync can find .cmd/.bat wrappers on PATH
    const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 };
    if (process.platform === 'win32') opts.shell = true;
    const out = execFileSync(bin, args, opts);
    return { ok: true, detail: `${bin} ${args.join(' ')}: ${out.trim().split('\n')[0].slice(0, 80)}` };
  } catch (err) {
    return { ok: false, detail: `${bin} not on PATH: ${err.message.slice(0, 80)}` };
  }
}

/**
 * Run the preflight across all known drivers and return a structured
 * report. Catches every probe error so a single failure doesn't blow
 * up the whole check.
 *
 * @returns {{
 *   totalDrivers: number,
 *   ready: number,
 *   missing: number,
 *   results: Array<{ id, surface, ok, detail, installHint }>,
 *   summary: { readyIds: string[], missingIds: string[] },
 *   ts: number,
 * }}
 */
function runPreflight() {
  const results = [];
  for (const d of DRIVERS) {
    let probeResult;
    try {
      probeResult = d.probe();
    } catch (err) {
      probeResult = { ok: false, detail: `probe crashed: ${err.message}` };
    }
    results.push({
      id: d.id,
      surface: d.surface,
      ok: Boolean(probeResult.ok),
      detail: probeResult.detail || '',
      installHint: probeResult.installHint || d.installHint || '',
    });
  }
  const readyIds = results.filter((r) => r.ok).map((r) => r.id);
  const missingIds = results.filter((r) => !r.ok).map((r) => r.id);
  return {
    totalDrivers: results.length,
    ready: readyIds.length,
    missing: missingIds.length,
    results,
    summary: { readyIds, missingIds },
    ts: Date.now(),
  };
}

module.exports = {
  DRIVERS,
  probeOnPath,
  runPreflight,
};
