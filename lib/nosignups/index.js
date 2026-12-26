'use strict';
/**
 * lib/nosignups/index.js — façade for the NoSignups lane.
 *
 * One import for callers; three thin surfaces underneath:
 *
 *   catalogue  — data adapter (load, search, classify, health, decisions)
 *   router     — agent-loop hook (tryRoutedDispatch, resolveEntry, recordDriven)
 *   drive      — browser driver (driveTool, observePage)
 *
 * Per spec `docs/PURPTOOLS_NOSIGNUPS_ROUTER_SPEC.md`.
 */

const catalogue = require('./catalogue');
const router    = require('./router');
const drive     = require('./drive');

const RECEIPT_KIND = 'nosignups.routing-decision/v1';
const LANE_VERSION = '1.0.0';

module.exports = {
  catalogue,
  router,
  drive,
  RECEIPT_KIND,
  LANE_VERSION,
};
