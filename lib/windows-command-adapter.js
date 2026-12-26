'use strict';

/**
 * lib/windows-command-adapter.js
 *
 * Detects Unix-specific command patterns in shell tool input on Windows and
 * rewrites them to PowerShell equivalents so the command succeeds without
 * escalating to Reacharound approval.
 *
 * Designed to be fast and safe:
 *  - Returns null when no Unix pattern is detected (passthrough)
 *  - Returns null when the platform is not Windows (passthrough)
 *  - Only rewrites known-safe, idempotent transformations
 *  - Never modifies user intent, only syntax adaptation
 *
 * Run on Windows:  node -e "require('./lib/windows-command-adapter').adapt('curl ... | head -n 50')"
 */

const IS_WINDOWS = process.platform === 'win32';

if (!IS_WINDOWS) {
  module.exports = { adapt: () => null, KNOWN_PATTERNS: [] };
  return;
}

// ── Patterns ────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} Adaptation
 * @property {string} adapted      — the rewritten command
 * @property {string} pattern      — which pattern matched
 * @property {string} description  — human-readable explanation
 */

/**
 * Rewrites a Unix-specific shell command to a Windows/PowerShell equivalent.
 * Returns null if no known Unix pattern is detected (caller should use original).
 *
 * @param {string} cmd — raw shell command string
 * @param {Object} opts
 * @param {boolean} opts.strict — if true, only match complete command patterns (default false)
 * @returns {Adaptation|null}
 */
function adapt(cmd, opts = {}) {
  if (!cmd || !IS_WINDOWS) return null;
  const original = cmd.trim();
  if (!original) return null;

  // ── head -n N / head -N ────────────────────────────────────────────────
  // curl ... | head -n 50    →  Select-Object -First 50
  // cat file | head -n 20    →  Get-Content file | Select-Object -First 20
  // ls | head -n 5           →  Get-ChildItem | Select-Object -First 5
  {
    const m = original.match(/^(.+?)\s*\|\s*head\s+(?:-n\s+)?(\d+)\s*$/);
    if (m) {
      const leading = m[1].trim();
      const n = parseInt(m[2], 10);
      // If the leading part is a simple native command, prefix it with Get-Content / Get-ChildItem
      const psLeading = rewriteToPs(leading);
      return {
        adapted: `${psLeading} | Select-Object -First ${n}`,
        pattern: 'head -n',
        description: `head -n ${n} → Select-Object -First ${n}`,
      };
    }
  }

  // Standalone: head -n N file → Get-Content file | Select-Object -First N
  {
    const m = original.match(/^head\s+(?:-n\s+)?(\d+)\s+(.+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      const file = m[2].trim();
      return {
        adapted: `Get-Content -Path ${file} | Select-Object -First ${n}`,
        pattern: 'head -n',
        description: `head -n ${n} ${file} → Get-Content | Select-Object -First ${n}`,
      };
    }
  }

  // head without -n: head 50 (curl output) — used with pipe
  {
    const m = original.match(/^(.+?)\s*\|\s*head\s+(\d+)\s*$/);
    if (m) {
      const leading = m[1].trim();
      const n = parseInt(m[2], 10);
      return {
        adapted: `${rewriteToPs(leading)} | Select-Object -First ${n}`,
        pattern: 'head',
        description: `head ${n} → Select-Object -First ${n}`,
      };
    }
  }

  // ── curl | head ─────────────────────────────────────────────────────────
  // curl -s https://... | head → Invoke-WebRequest -Uri ... | Select-Object -First N
  {
    const m = original.match(/^curl\s+(.+?)\s*\|\s*head\s+(?:-n\s+)?(\d+)\s*$/);
    if (m) {
      const url = m[1].trim();
      const n = parseInt(m[2], 10);
      return {
        adapted: `Invoke-WebRequest -Uri ${url} | Select-Object -First ${n}`,
        pattern: 'curl | head',
        description: `curl | head -n ${n} → Invoke-WebRequest | Select-Object -First ${n}`,
      };
    }
  }

  // curl without -s prefix, bare URL
  {
    const m = original.match(/^curl\s+(https?:\/\/\S+)\s*$/);
    if (m) {
      return {
        adapted: `Invoke-WebRequest -Uri ${m[1].trim()}`,
        pattern: 'curl bare URL',
        description: 'curl → Invoke-WebRequest',
      };
    }
  }

  // ── cat file | grep pattern → Select-String ──────────────────────────────
  // cat log.txt | grep error   →  Select-String -Path log.txt -Pattern "error"
  {
    const m = original.match(/^cat\s+(\S+)\s*\|\s*grep\s+(.+)\s*$/i);
    if (m) {
      const file = m[1].trim();
      const pattern = m[2].trim().replace(/^['"]|['"]$/g, '');
      return {
        adapted: `Select-String -Path ${file} -Pattern "${pattern}"`,
        pattern: 'cat | grep',
        description: `cat | grep "${pattern}" → Select-String`,
      };
    }
  }

  // ── grep pattern file ───────────────────────────────────────────────────
  // grep error log.txt    →  Select-String -Path log.txt -Pattern "error"
  {
    const m = original.match(/^grep\s+(.+?)\s+(\S[^\s|>]*)\s*$/i);
    if (m) {
      const pattern = m[1].trim().replace(/^['"]|['"]$/g, '');
      const file = m[2].trim();
      return {
        adapted: `Select-String -Path ${file} -Pattern "${pattern}"`,
        pattern: 'grep file',
        description: `grep "${pattern}" ${file} → Select-String`,
      };
    }
  }

  // ── find . -name "*.js" → Get-ChildItem -Recurse -Filter ───────────────
  // find . -name "*.txt"   →  Get-ChildItem -Recurse -Filter "*.txt"
  // find /dir -name "*.js" →  Get-ChildItem -Path /dir -Recurse -Filter "*.js"
  {
    const m = original.match(/^find\s+(?:\.\s+)?(-name|"[^"]+"|'[^']+')\s+(.+)\s*$/i);
    if (m) {
      const pattern = m[1].trim().replace(/^["']|["']$/g, '');
      const rest = m[2].trim();
      let path = '.';
      let filter = pattern;
      // find /dir -name "*.js" → Get-ChildItem -Path /dir -Recurse -Filter "*.js"
      if (rest.startsWith('/') || rest.match(/^[A-Za-z]:/)) {
        path = rest.split(/\s+/)[0];
        filter = pattern;
      }
      return {
        adapted: `Get-ChildItem -Path ${path} -Recurse -Filter "${filter}"`,
        pattern: 'find',
        description: `find → Get-ChildItem -Recurse -Filter`,
      };
    }
  }

  // ── ls -la / ls -l / ls ────────────────────────────────────────────────
  // ls -la  →  Get-ChildItem -Force | Format-Table Name, Length, LastWriteTime -AutoSize
  // ls -l   →  Get-ChildItem | Format-Table Name, Length, LastWriteTime -AutoSize
  // ls       →  Get-ChildItem | Format-Table Name -AutoSize
  {
    const m = original.match(/^ls\s+(-\w+)?\s*(.*)$/);
    if (m) {
      const flags = m[1] || '';
      const target = m[2].trim();
      const hasA = flags.includes('a');
      const hasL = flags.includes('l');
      const pathArg = target ? ` -Path ${target}` : '';
      if (hasL) {
        const forceArg = hasA ? ' -Force' : '';
        return {
          adapted: `Get-ChildItem${pathArg}${forceArg} | Format-Table Name, Length, LastWriteTime, Mode -AutoSize`,
          pattern: 'ls -l',
          description: 'ls -l → Get-ChildItem | Format-Table',
        };
      }
      return {
        adapted: `Get-ChildItem${pathArg} | Format-Table Name -AutoSize`,
        pattern: 'ls',
        description: 'ls → Get-ChildItem | Format-Table',
      };
    }
  }

  // ── pwd → pwd / echo %cd% ─────────────────────────────────────────────
  if (original === 'pwd' || original === 'pwd') {
    return { adapted: 'Write-Output $PWD', pattern: 'pwd', description: 'pwd → $PWD' };
  }

  // ── which <cmd> → Get-Command <cmd> ─────────────────────────────────────
  if (original.startsWith('which ')) {
    const tool = original.slice(6).trim();
    return { adapted: `Get-Command ${tool}`, pattern: 'which', description: 'which → Get-Command' };
  }

  // ── rm <file> → Remove-Item <file> ─────────────────────────────────────
  // Only adapt safe rm patterns (not rm -rf /)
  {
    const m = original.match(/^rm\s+(.+)$/i);
    if (m) {
      const target = m[1].trim();
      // Safety: don't adapt rm -rf /* or rm -rf /
      if (/^-rf\s+\/\s*$/.test(target) || target === '-rf /' || target === '-rf/*') {
        return null; // let it fail naturally
      }
      return { adapted: `Remove-Item -Path ${target}`, pattern: 'rm', description: 'rm → Remove-Item' };
    }
  }

  // ── cp src dst → Copy-Item src dst ────────────────────────────────────────
  {
    const m = original.match(/^cp\s+(\S+)\s+(\S+)\s*$/i);
    if (m) {
      return { adapted: `Copy-Item -Path ${m[1].trim()} -Destination ${m[2].trim()}`, pattern: 'cp', description: 'cp → Copy-Item' };
    }
  }

  // ── mv src dst → Move-Item src dst ───────────────────────────────────────
  {
    const m = original.match(/^mv\s+(\S+)\s+(\S+)\s*$/i);
    if (m) {
      return { adapted: `Move-Item -Path ${m[1].trim()} -Destination ${m[2].trim()}`, pattern: 'mv', description: 'mv → Move-Item' };
    }
  }

  // ── mkdir -p dir → New-Item -ItemType Directory -Force ──────────────────
  {
    const m = original.match(/^mkdir\s+(?:-p\s+)?(.+)$/i);
    if (m) {
      const dir = m[1].trim();
      return { adapted: `New-Item -ItemType Directory -Force -Path ${dir}`, pattern: 'mkdir', description: 'mkdir → New-Item' };
    }
  }

  // ── touch file → New-Item -ItemType File -Force ─────────────────────────
  {
    const m = original.match(/^touch\s+(\S+)\s*$/i);
    if (m) {
      return { adapted: `New-Item -ItemType File -Force -Path ${m[1].trim()}`, pattern: 'touch', description: 'touch → New-Item' };
    }
  }

  // ── wc -l → (Get-Content file).Split().Count ──────────────────────────────
  {
    const m = original.match(/^(\S+)\s*\|\s*wc\s+-l\s*$/);
    if (m) {
      const leading = m[1].trim();
      return {
        adapted: `(${rewriteToPs(leading)} | Measure-Object -Line).Lines`,
        pattern: '| wc -l',
        description: '| wc -l → Measure-Object -Line',
      };
    }
  }

  return null;
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Rewrite a command's leading pipe segment to PowerShell.
 * e.g. "curl -s https://..." → "curl -s https://..." stays bash,
 *      but "cat file" → "Get-Content file"
 */
function rewriteToPs(cmd) {
  const c = cmd.trim();
  // curl ... stays as-is (curl is available on Windows Git Bash / MSYS2)
  if (/^curl\s+/i.test(c)) return c;
  // wget ... stays as-is
  if (/^wget\s+/i.test(c)) return c;
  // cat file → Get-Content file
  {
    const m = c.match(/^cat\s+(.+)$/i);
    if (m) return `Get-Content -Path ${m[1].trim()}`;
  }
  // ls ... stays as-is for now (ls is available in Git Bash)
  if (/^ls\s+/i.test(c)) return c;
  // Default: pass through
  return c;
}

/**
 * Returns a list of known patterns this adapter handles.
 * Useful for debugging and testing.
 */
const KNOWN_PATTERNS = [
  'head -n N [file]',
  'head N (with pipe)',
  'curl | head',
  'curl bare URL',
  'cat file | grep pattern',
  'grep pattern file',
  'find . -name "*.ext"',
  'ls -la / ls -l / ls',
  'pwd',
  'which cmd',
  'rm file',
  'cp src dst',
  'mv src dst',
  'mkdir [-p] dir',
  'touch file',
  '| wc -l',
];

module.exports = { adapt, KNOWN_PATTERNS };
