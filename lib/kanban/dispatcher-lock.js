'use strict';

const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config');

/**
 * Dispatcher ownership system.
 * Exactly ONE process can own the dispatcher at any time.
 * Uses a PID file lock at PURP_DIR/kanban/dispatcher.lock
 */

const LOCK_FILE = 'kanban/dispatcher.lock';

/**
 * Get the lock file path.
 * @returns {string} Absolute path to dispatcher.lock
 */
function getLockPath() {
  const config = getConfig();
  const purpDir = config.purp_dir || process.env.PURP_DIR || path.join(process.env.HOME || process.env.USERPROFILE || '/tmp', '.purpclaw');
  return path.join(purpDir, LOCK_FILE);
}

/**
 * Get the PID currently stored in the lock file, or null if no lock exists.
 * @returns {number|null}
 */
function getLockPID() {
  const lockPath = getLockPath();
  if (!fs.existsSync(lockPath)) return null;
  try {
    const pid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

/**
 * Check if a process with the given PID is alive.
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  try {
    // On Windows, process.kill doesn't throw for non-existent PIDs the same way Unix does.
    // We use a workaround: if kill returns 0 on Unix-like shells, or we check via tasklist on Windows.
    const { execSync } = require('child_process');
    // Try Windows `tasklist` first
    execSync(`tasklist /FI "PID eq ${pid}" /NH`, { stdio: 'ignore', windowsHide: true });
    return true; // If no error, process exists
  } catch {
    return false;
  }
}

/**
 * Check if the current process owns the dispatcher lock.
 * @returns {boolean}
 */
function isDispatcherOwner() {
  const lockPID = getLockPID();
  if (lockPID === null) return false;
  if (lockPID !== process.pid) return false;
  return isProcessAlive(process.pid);
}

/**
 * Attempt to acquire the dispatcher lock.
 * - If no lock exists: acquire it (write current PID).
 * - If lock exists but PID is dead: steal it (overwrite).
 * - If lock exists and PID is alive but not ours: fail.
 *
 * @returns {boolean} true if lock acquired, false otherwise.
 */
function acquireDispatcher() {
  const lockPath = getLockPath();
  const lockDir = path.dirname(lockPath);

  // Ensure the kanban directory exists
  if (!fs.existsSync(lockDir)) {
    fs.mkdirSync(lockDir, { recursive: true });
  }

  const existingPID = getLockPID();

  if (existingPID !== null) {
    if (existingPID === process.pid) {
      // We already own it — idempotent
      return true;
    }
    if (isProcessAlive(existingPID)) {
      // Another live process owns it — we cannot acquire
      return false;
    }
    // Stale lock — dead PID, we can steal it
  }

  try {
    fs.writeFileSync(lockPath, String(process.pid), { mode: 0o644 });
    return true;
  } catch (err) {
    console.error(`[dispatcher-lock] Failed to write lock file: ${err.message}`);
    return false;
  }
}

/**
 * Release the dispatcher lock.
 * Only releases if current PID owns the lock.
 * @returns {boolean} true if released, false if not owned.
 */
function releaseDispatcher() {
  const existingPID = getLockPID();
  if (existingPID !== process.pid) return false;

  const lockPath = getLockPath();
  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
    return true;
  } catch (err) {
    console.error(`[dispatcher-lock] Failed to remove lock file: ${err.message}`);
    return false;
  }
}

/**
 * Clean up any stale locks on startup.
 * Called automatically during kanban init.
 * @returns {void}
 */
function cleanupStaleLocks() {
  const existingPID = getLockPID();
  if (existingPID === null) return;
  if (existingPID === process.pid) return;
  if (!isProcessAlive(existingPID)) {
    const lockPath = getLockPath();
    try {
      fs.unlinkSync(lockPath);
      console.log(`[dispatcher-lock] Cleaned up stale lock (PID ${existingPID})`);
    } catch {
      // Ignore — will be handled on next acquire
    }
  }
}

module.exports = {
  acquireDispatcher,
  releaseDispatcher,
  isDispatcherOwner,
  cleanupStaleLocks,
  getLockPath,
};
