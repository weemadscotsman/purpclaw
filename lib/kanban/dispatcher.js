'use strict';

const { getConfig } = require('./config');
const { isDispatcherOwner } = require('./dispatcher-lock');
const db = require('./db-schema');

/**
 * Kanban dispatcher — polls boards, assigns cards, runs on a timer.
 * Guarded by isDispatcherOwner(): runs ONLY when the current process
 * holds the dispatcher lock.
 */

const DISPATCH_INTERVAL_MS = 30_000; // 30 seconds

let _timer = null;

/**
 * Should the dispatcher run?
 * Checks config flag + env var + lock ownership.
 * @returns {boolean}
 */
function shouldRunDispatcher() {
  const config = getConfig() || {};
  const kanbanCfg = config.kanban || {};

  // Config: kanban.dispatch_in_gateway (default true)
  // Env: PURPCLAW_KANBAN_DISPATCH (overrides config)
  const envOverride = process.env.PURPCLAW_KANBAN_DISPATCH;
  if (envOverride !== undefined) {
    return envOverride === 'true' || envOverride === '1';
  }

  return kanbanCfg.dispatch_in_gateway !== false;
}

/**
 * Run one dispatch cycle: poll boards, assign unassigned cards.
 * @param {string} [profile='default']
 * @returns {void}
 */
function runDispatchCycle(profile = 'default') {
  if (!isDispatcherOwner()) {
    console.warn('[dispatcher] Not dispatcher owner — skipping cycle.');
    return;
  }

  console.log(`[dispatcher] Running dispatch cycle for profile: ${profile}`);

  try {
    const boards = db.getBoards(profile);

    for (const board of boards) {
      // Check if another process owns this board's dispatcher
      if (board.dispatch_owner_pid !== null && board.dispatch_owner_pid !== process.pid) {
        // Another dispatcher owns this board — skip
        continue;
      }

      // Claim ownership of this board if not already set
      if (board.dispatch_owner_pid === null) {
        db.setBoardDispatchOwner(board.id, process.pid);
      }

      // Auto-assign unassigned cards (simple round-robin across assignees)
      const unassigned = db.getUnassignedCards(board.id);
      if (unassigned.length === 0) continue;

      // Pick next card to work on (highest priority + oldest)
      const card = unassigned[0];
      // TODO: integrate with agent registry to get online assignees
      // For now, leave unassigned for manual assignment
      console.log(`[dispatcher] Board "${board.name}": ${unassigned.length} unassigned card(s), skipping auto-assign (no agent registry).`);
    }
  } catch (err) {
    console.error(`[dispatcher] Dispatch cycle error: ${err.message}`);
  }
}

/**
 * Start the dispatcher timer.
 * Idempotent — safe to call multiple times.
 * @param {string} [profile='default']
 */
function startDispatcher(profile = 'default') {
  if (!shouldRunDispatcher()) {
    console.log('[dispatcher] dispatch_in_gateway=false — dispatcher disabled.');
    return;
  }

  if (_timer !== null) {
    console.log('[dispatcher] Already running.');
    return;
  }

  // Run immediately on start, then on interval
  runDispatchCycle(profile);
  _timer = setInterval(() => runDispatchCycle(profile), DISPATCH_INTERVAL_MS);

  console.log(`[dispatcher] Started (interval=${DISPATCH_INTERVAL_MS}ms, profile=${profile})`);
}

/**
 * Stop the dispatcher timer.
 */
function stopDispatcher() {
  if (_timer !== null) {
    clearInterval(_timer);
    _timer = null;
    console.log('[dispatcher] Stopped.');
  }
}

module.exports = {
  startDispatcher,
  stopDispatcher,
  runDispatchCycle,
  shouldRunDispatcher,
};
