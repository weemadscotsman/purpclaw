'use strict';
/**
 * lib/tools/windows-fs-adapter.js
 * Windows path fallback: E:\ in bash MSYS fails.
 * Provides resolveWindowsPath and windowsLs for native Windows path handling.
 */

const { spawn } = require('child_process');
const path = require('path');

/**
 * Resolve a Windows path that may contain MSYS-style mounts.
 * Tries MSYS path conversion first, then Win32 conversion.
 * @param {string} p - The path to resolve
 * @returns {string} - The resolved path string
 */
function resolveWindowsPath(p) {
  if (!p || typeof p !== 'string') return p || '';

  // Strip surrounding quotes (defensive — caller may pass quoted path)
  let s = p.replace(/^(['"])(.*)\1$/, '$2');

  // If already a proper Windows path, normalize mixed slashes and return
  if (/^[A-Za-z]:[/\\]/.test(s)) {
    return path.normalize(s.replace(/\//g, '\\'));
  }

  // If already an absolute Unix-style path, return as-is
  if (s.startsWith('/')) return path.normalize(s);

  // Handle MSYS mount paths like /e/ or /c/
  const msysMatch = s.match(/^\/([a-z])\/(.*)$/i);
  if (msysMatch) {
    return path.normalize(`${msysMatch[1].toUpperCase()}:\\${msysMatch[2].replace(/\//g, '\\')}`);
  }

  return path.normalize(s);
}

/**
 * List a directory using native Windows commands when on Windows.
 * @param {string} dirPath - The directory path to list
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, cwd: string}>}
 */
function windowsLs(dirPath) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const resolvedPath = resolveWindowsPath(dirPath || '.');

    const TIMEOUT_MS = 10_000;
    const timer = setTimeout(() => {
      resolve({ ok: false, stdout: '', stderr: 'timeout after 10s', cwd: resolvedPath });
    }, TIMEOUT_MS);

    if (isWin) {
      // Fallback chain: cmd dir → PowerShell Get-ChildItem → node native fs
      const attempt = (cmd, args, onFail) => {
        const child = spawn(cmd, args, {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '', stderr = '';
        child.stdout.on('data', d => { stdout += d.toString(); });
        child.stderr.on('data', d => { stderr += d.toString(); });
        child.on('close', (code) => {
          if (code === 0) {
            clearTimeout(timer);
            resolve({ ok: true, stdout: stdout.substring(0, 100_000), stderr: '', cwd: resolvedPath, adapter: cmd });
          } else {
            onFail && onFail(stdout, stderr, code);
          }
        });
        child.on('error', (e) => onFail && onFail('', e.message, -1));
      };

      // Attempt 1: cmd.exe dir /b
      attempt('cmd.exe', ['/c', 'dir', '/b', resolvedPath], () => {
        // Attempt 2: PowerShell Get-ChildItem
        attempt('powershell.exe',
          ['-NoProfile', '-Command', `Get-ChildItem -Name "${resolvedPath.replace(/"/g, '`"')}"`],
          () => {
            // Attempt 3: node native fs
            try {
              const fs = require('fs');
              const items = fs.readdirSync(resolvedPath);
              clearTimeout(timer);
              resolve({ ok: true, stdout: items.join('\r\n') + '\r\n', stderr: '', cwd: resolvedPath, adapter: 'node-fs' });
            } catch (e) {
              clearTimeout(timer);
              resolve({ ok: false, stdout: '', stderr: `All adapters failed: ${e.message}`, cwd: resolvedPath });
            }
          });
      });
    } else {
      // Unix: use ls
      const child = spawn('ls', [resolvedPath], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d.toString(); });
      child.stderr.on('data', d => { stderr += d.toString(); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout: stdout.substring(0, 100_000), stderr: stderr.substring(0, 50_000), cwd: resolvedPath });
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, stdout: '', stderr: e.message, cwd: resolvedPath });
      });
    }
  });
}

module.exports = { resolveWindowsPath, windowsLs };
