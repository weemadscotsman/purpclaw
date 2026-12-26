'use strict';

/**
 * Kanban module public API.
 */

const db = require('./db-schema');
const dispatcher = require('./dispatcher');
const dispatcherLock = require('./dispatcher-lock');

module.exports = {
  db,
  dispatcher,
  dispatcherLock,
  // Convenience re-exports
  startDispatcher: dispatcher.startDispatcher,
  stopDispatcher: dispatcher.stopDispatcher,
  acquireDispatcher: dispatcherLock.acquireDispatcher,
  releaseDispatcher: dispatcherLock.releaseDispatcher,
  isDispatcherOwner: dispatcherLock.isDispatcherOwner,
  cleanupStaleLocks: dispatcherLock.cleanupStaleLocks,
};
