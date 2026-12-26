'use strict';
/**
 * lib/hivemind.js — COMPATIBILITY WRAPPER
 *
 * The 2026-06-28 orchestrator requires './lib/hivemind' (the file).
 * During the filesystem migration the single-file hivemind was split into
 * lib/hivemind/ (directory) with lib/hivemind/index.js as the entrypoint.
 *
 * This wrapper re-exports the directory index so the orchestrator's require
 * resolves correctly without needing to update the orchestrator source.
 */
module.exports = require('./hivemind/index.js');
